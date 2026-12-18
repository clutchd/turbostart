import type * as CF from "@cloudflare/workers-types";
import type { TenantRouteRecord } from "@turbostart/core";
import { drizzle } from "drizzle-orm/d1";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { recordAuditEvent } from "./operator-activity.ts";
import {
  type CacheDomain,
  RpcResponseFrame,
  backgroundReport,
  cacheableReadDomain,
  graceMs,
  interactionWindow,
  invalidatedCacheDomain,
  isClientActivityReport,
  pendingRequest,
  ping,
  pong,
  resolveLocationHint,
  rpc,
  standbyEligible,
  subscriptionDomain,
} from "./standby.ts";

interface Env {
  MACHINES: CF.DurableObjectNamespace;
  ROUTES: CF.KVNamespace;
  HEALTH: CF.D1Database;
  RELAY_TOKEN: string;
  RELAY_HOST: string;
  TENANT_HOST: string;
  RELAY_LOCATION_HINT?: string;
}

type StoredRelayValue = CachedRoute | CachedReadEntry;

interface StorageSubset {
  setAlarm(scheduledTime: number | Date): Promise<void>;
  get?(key: string): Promise<StoredRelayValue | undefined>;
  put?(key: string, value: StoredRelayValue): Promise<void>;
  delete?(key: string): Promise<boolean>;
}

type RelayState = Pick<
  DurableObjectState,
  "getWebSockets" | "setWebSocketAutoResponse" | "acceptWebSocket" | "waitUntil"
> & {
  storage: StorageSubset;
};

type Socket = WebSocket;

interface Attachment {
  id: string;
  sprite: string;
}

interface CachedRoute {
  sprite: string;
  origin: string;
  checkedAt: number;
}

interface CachedReadEntry {
  exitJson: string;
  storedAt: number;
}

type MuxControlOut =
  | {
      readonly t: "open";
      readonly id: string;
      readonly q: string;
      readonly h: Record<string, string>;
    }
  | { readonly t: "close"; readonly id: string }
  | { readonly t: "park" };

interface Peer {
  key: Attachment;
  attached: boolean;
  hiddenSince?: number;
  recentUntil?: number;
  pending: Set<string>;
  pendingCacheable: Map<string, CacheDomain>;
  pendingMutations: Set<string>;
  subDomains: Map<string, CacheDomain>;
  cache: Map<CacheDomain, CachedReadEntry>;
  first?: { id: string; start: number; reused: boolean };
  queued: number;
  tail?: Promise<void>;
}

const ROUTE_CACHE_TTL_MS = 30_000;
const EDGE_READ_CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRY_BYTES = 256 * 1024;
// Safely below Cloudflare Durable Object storage's 128 KiB value limit; fits T3 server.getConfig (~57 KB).
const MAX_PERSISTED_CACHE_BYTES = 120 * 1024;
const FORWARDED_OPEN_HEADERS = [
  "origin",
  "user-agent",
  "dpop",
  "x-turbostart-client-ip",
  "x-turbostart-origin-same",
  "x-turbostart-cf-ray",
] as const;

function end(socket: Socket | undefined, code = 1012) {
  if (socket && socket.readyState < 2) socket.close(code);
}

const RpcSuccessExit = Schema.TaggedStruct("Success", {
  value: Schema.Null,
});

const RpcExitFrame = Schema.TaggedStruct("Exit", {
  requestId: Schema.optional(Schema.String),
  exit: RpcSuccessExit,
});

const RpcCacheableExit = Schema.TaggedStruct("Exit", {
  requestId: Schema.NonEmptyString,
  exit: Schema.TaggedStruct("Success", {
    value: Schema.Unknown,
  }),
});

const GuestControlFrame = Schema.Union([
  Schema.Struct({
    t: Schema.Literal("attached"),
    ids: Schema.optionalKey(Schema.Array(Schema.String)),
    gone: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  Schema.Struct({ t: Schema.Literal("opened"), id: Schema.String }),
  Schema.Struct({
    t: Schema.Literal("closed"),
    id: Schema.String,
    code: Schema.optionalKey(Schema.Number),
  }),
  Schema.Struct({ t: Schema.Literal("parked") }),
  Schema.Struct({ t: Schema.Literal("busy") }),
]);

const CachedRouteSchema = Schema.Struct({
  sprite: Schema.NonEmptyString,
  origin: Schema.NonEmptyString,
  checkedAt: Schema.Number,
});

const CachedReadSchema = Schema.Struct({
  exitJson: Schema.NonEmptyString,
  storedAt: Schema.Number,
});

const decline = () => new Response(null, { status: 503, headers: { "x-standby": "unavailable" } });

// This Worker has no public routes. Only the Canary router can supply a request.
// Pin the Durable Object next to the VM region (default `enam` for Fly Sprites `iad`)
// using a region-qualified name so existing WNAM objects migrate cleanly on rollout.
export default {
  async fetch(request: CF.Request, env: Env) {
    if (request.headers.get("x-turbostart-host") !== env.TENANT_HOST) return decline();
    const locationHint = resolveLocationHint(env.RELAY_LOCATION_HINT);
    const id = env.MACHINES.idFromName(`${env.RELAY_HOST}:${locationHint}:mux-v2`);
    return env.MACHINES.get(id, { locationHint }).fetch(request);
  },
};

export class MachineRelay {
  private peers = new Map<Socket, Peer>();
  private peersById = new Map<string, { ws: Socket; peer: Peer }>();
  private tunnel?: Socket;
  private tunnelReady = false;
  private openingTunnel?: Promise<boolean>;
  private parking?: Promise<void>;
  private parkResolve?: (ok: boolean) => void;
  private openingPeers = new Map<string, (ok: boolean) => void>();
  private cachedRoute?: CachedRoute;
  private activeMutations = 0;
  private lastUse = Date.now();
  private alarmAt = 0;

  constructor(
    private ctx: RelayState,
    private env: Env,
  ) {
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(ping, pong));
    for (const ws of ctx.getWebSockets()) {
      // Hibernation is possible only after the single outbound mux tunnel has closed.
      const key: Attachment = ws.deserializeAttachment();
      const peer: Peer = {
        key,
        attached: false,
        hiddenSince: Date.now(),
        pending: new Set(),
        pendingCacheable: new Map(),
        pendingMutations: new Set(),
        subDomains: new Map(),
        cache: new Map(),
        queued: 0,
      };
      this.peers.set(ws, peer);
      this.peersById.set(key.id, { ws, peer });
    }
  }

  private async fetchFreshRoute(): Promise<CachedRoute | undefined> {
    const route = await this.env.ROUTES.get<TenantRouteRecord>("route:clutchd", "json");
    if (
      route &&
      standbyEligible(route, true) &&
      route.originSecret &&
      this.env.RELAY_HOST.startsWith("idle--" + route.spriteName + "--default--") &&
      /^idle--[a-z0-9-]+\.sprites\.app$/.test(this.env.RELAY_HOST)
    ) {
      const fresh: CachedRoute = {
        sprite: route.spriteName,
        origin: route.originSecret,
        checkedAt: Date.now(),
      };
      this.cachedRoute = fresh;
      if (this.ctx.storage.put) {
        this.ctx.waitUntil(this.ctx.storage.put("route", fresh).catch(() => undefined));
      }
      return fresh;
    }
    this.cachedRoute = undefined;
    if (this.ctx.storage.delete) {
      this.ctx.waitUntil(this.ctx.storage.delete("route").catch(() => undefined));
    }
    return undefined;
  }

  private async readCachedRoute(): Promise<CachedRoute | undefined> {
    if (this.cachedRoute) return this.cachedRoute;
    if (!this.ctx.storage.get) return undefined;
    const stored = await this.ctx.storage.get("route").catch(() => undefined);
    const decoded = Schema.decodeUnknownOption(CachedRouteSchema)(stored);
    if (Option.isSome(decoded)) {
      this.cachedRoute = decoded.value;
      return decoded.value;
    }
    return undefined;
  }

  private async route(): Promise<CachedRoute | undefined> {
    const cached = await this.readCachedRoute();
    if (cached && Date.now() - cached.checkedAt < ROUTE_CACHE_TTL_MS) {
      return cached;
    }
    return this.fetchFreshRoute();
  }

  private invalidateCache(domain: CacheDomain | "all") {
    for (const peer of this.peers.values()) {
      if (domain === "all" || domain === "config") {
        peer.cache.delete("config");
        if (this.ctx.storage.delete) {
          this.ctx.waitUntil(
            this.ctx.storage.delete("cache:config:" + peer.key.id).catch(() => undefined),
          );
        }
      }
      if (domain === "all" || domain === "shell") {
        peer.cache.delete("shell");
      }
    }
  }

  private async readCachedResponse(
    peer: Peer,
    domain: CacheDomain,
  ): Promise<CachedReadEntry | undefined> {
    const inMem = peer.cache.get(domain);
    if (inMem) return inMem;
    if (domain !== "config" || !this.ctx.storage.get) return undefined;
    const stored = await this.ctx.storage.get("cache:config:" + peer.key.id).catch(() => undefined);
    const decoded = Schema.decodeUnknownOption(CachedReadSchema)(stored);
    if (Option.isSome(decoded)) {
      peer.cache.set("config", decoded.value);
      return decoded.value;
    }
    return undefined;
  }

  private storeCachedResponse(peer: Peer, domain: CacheDomain, rawPayload: string) {
    if (this.activeMutations > 0 || rawPayload.length > MAX_CACHE_ENTRY_BYTES) return;
    const decoded = Schema.decodeUnknownOption(RpcCacheableExit)(rpc(rawPayload));
    if (Option.isNone(decoded)) return;
    const exitJson = JSON.stringify(decoded.value.exit);
    if (exitJson.length > MAX_CACHE_ENTRY_BYTES) return;
    const entry: CachedReadEntry = { exitJson, storedAt: Date.now() };
    peer.cache.set(domain, entry);
    if (
      domain === "config" &&
      exitJson.length <= MAX_PERSISTED_CACHE_BYTES &&
      this.ctx.storage.put
    ) {
      this.ctx.waitUntil(
        this.ctx.storage.put("cache:config:" + peer.key.id, entry).catch(() => undefined),
      );
    }
  }

  private async dialMux(origin: string): Promise<Socket | undefined> {
    const liveIds = [...this.peers.values()].map((p) => p.key.id).join(",");
    const headers = new Headers({
      authorization: "Bearer " + this.env.RELAY_TOKEN,
      "x-turbostart-origin-secret": origin,
      "x-turbostart-host": this.env.TENANT_HOST,
      "x-turbostart-live": liveIds,
      upgrade: "websocket",
    });
    // Aborting an upgraded fetch also closes its socket.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 16_000);
    try {
      const result = await fetch("https://" + this.env.RELAY_HOST + "/mux", {
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
      return result.webSocket ?? undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  private tearDownTunnel(socket: Socket | undefined) {
    if (!socket || this.tunnel !== socket) return;
    this.tunnel = undefined;
    this.tunnelReady = false;
    const park = this.parkResolve;
    this.parkResolve = undefined;
    park?.(false);
    for (const [, resolve] of this.openingPeers) resolve(false);
    this.openingPeers.clear();
    end(socket);
    for (const [ws, peer] of Array.from(this.peers)) {
      this.drop(ws, peer, false);
    }
  }

  private sendMuxControl(payload: MuxControlOut): boolean {
    if (!this.tunnel || !this.tunnelReady) return false;
    try {
      this.tunnel.send("C" + JSON.stringify(payload));
      return true;
    } catch {
      this.tearDownTunnel(this.tunnel);
      return false;
    }
  }

  private sendMuxData(peer: Peer, data: string | ArrayBuffer): boolean {
    if (!this.tunnel || !this.tunnelReady || !peer.attached) return false;
    try {
      if (Predicate.isString(data)) {
        this.tunnel.send("D" + peer.key.id + ":" + data);
      } else {
        const idBytes = new TextEncoder().encode(peer.key.id);
        const body = new Uint8Array(data);
        const out = new Uint8Array(64 + body.byteLength);
        out.set(idBytes, 0);
        out.set(body, 64);
        this.tunnel.send(out.buffer);
      }
      return true;
    } catch {
      this.tearDownTunnel(this.tunnel);
      return false;
    }
  }

  private handlePeerUpstreamData(ws: Socket, peer: Peer, data: string | ArrayBuffer) {
    if (Predicate.isString(data)) {
      const parsed = rpc(data);
      const response = Schema.decodeUnknownOption(RpcResponseFrame)(parsed);
      if (Option.isSome(response)) {
        const reqId = response.value.requestId;
        if (Predicate.isTagged(response.value, "Chunk")) {
          const subDomain = peer.subDomains.get(reqId);
          if (subDomain) {
            this.invalidateCache(subDomain);
          } else if (peer.subDomains.size === 0) {
            this.invalidateCache("all");
          }
        }
        if (Predicate.isTagged(response.value, "Exit")) {
          const readDomain = peer.pendingCacheable.get(reqId);
          if (readDomain) {
            peer.pendingCacheable.delete(reqId);
            this.storeCachedResponse(peer, readDomain, data);
          }
          if (peer.pendingMutations.delete(reqId)) {
            this.activeMutations = Math.max(0, this.activeMutations - 1);
          }
        }
        if (peer.pending.delete(reqId) && peer.first?.id === reqId) {
          this.measured(peer, true);
        }
      }
    }
    try {
      ws.send(data);
    } catch {
      this.drop(ws, peer);
    }
  }

  private attachTunnel(socket: Socket, onAttached: (ok: boolean) => void) {
    let settled = false;
    const finishAttach = (ok: boolean) => {
      if (settled) return;
      settled = true;
      onAttached(ok);
    };

    const fail = () => {
      finishAttach(false);
      if (this.tunnel === socket) this.tearDownTunnel(socket);
    };

    socket.addEventListener("close", fail);
    socket.addEventListener("error", fail);
    socket.addEventListener("message", (event) => {
      if (this.tunnel !== socket) return;
      const frame = event.data;
      if (!Predicate.isString(frame)) {
        if (frame instanceof ArrayBuffer && frame.byteLength >= 64) {
          const id = new TextDecoder().decode(new Uint8Array(frame, 0, 64));
          const entry = this.peersById.get(id);
          if (entry) {
            this.handlePeerUpstreamData(entry.ws, entry.peer, frame.slice(64));
          }
        }
        return;
      }

      if (frame.startsWith("D")) {
        if (frame.length < 66 || frame[65] !== ":") return fail();
        const id = frame.slice(1, 65);
        const entry = this.peersById.get(id);
        if (entry) {
          this.handlePeerUpstreamData(entry.ws, entry.peer, frame.slice(66));
        }
        return;
      }

      if (!frame.startsWith("C")) return fail();
      let raw: unknown;
      try {
        raw = JSON.parse(frame.slice(1));
      } catch {
        return fail();
      }
      const decoded = Schema.decodeUnknownOption(GuestControlFrame)(raw);
      if (Option.isNone(decoded)) return fail();
      const ctrl = decoded.value;

      switch (ctrl.t) {
        case "attached": {
          this.tunnelReady = true;
          for (const id of ctrl.ids ?? []) {
            const entry = this.peersById.get(id);
            if (entry) entry.peer.attached = true;
          }
          for (const id of ctrl.gone ?? []) {
            const entry = this.peersById.get(id);
            if (entry) this.drop(entry.ws, entry.peer, false);
          }
          finishAttach(true);
          return;
        }
        case "opened": {
          const resolve = this.openingPeers.get(ctrl.id);
          if (resolve) {
            this.openingPeers.delete(ctrl.id);
            resolve(true);
          }
          return;
        }
        case "closed": {
          const resolve = this.openingPeers.get(ctrl.id);
          if (resolve) {
            this.openingPeers.delete(ctrl.id);
            resolve(false);
            return;
          }
          const entry = this.peersById.get(ctrl.id);
          if (entry) this.drop(entry.ws, entry.peer, false);
          return;
        }
        case "parked": {
          this.tunnel = undefined;
          this.tunnelReady = false;
          this.alarmAt = 0;
          for (const peer of this.peers.values()) peer.attached = false;
          end(socket, 1000);
          const park = this.parkResolve;
          this.parkResolve = undefined;
          park?.(true);
          return;
        }
        case "busy": {
          const park = this.parkResolve;
          this.parkResolve = undefined;
          park?.(false);
          return;
        }
      }
    });

    this.tunnel = socket;
    this.tunnelReady = false;
    socket.accept();
  }

  private ensureTunnel(): Promise<boolean> {
    if (this.tunnel && this.tunnelReady) return Promise.resolve(true);
    if (this.openingTunnel) return this.openingTunnel;

    const task = (async () => {
      const cached = await this.readCachedRoute();
      const needsFresh = !cached || Date.now() - cached.checkedAt >= ROUTE_CACHE_TTL_MS;
      const freshPromise = needsFresh
        ? this.fetchFreshRoute().catch(() => undefined)
        : Promise.resolve(cached);

      // Start dialing immediately with cached credentials when available, verifying live KV in parallel.
      const dialRoute = cached ?? (await freshPromise);
      if (!dialRoute) return false;

      this.lastUse = Date.now();
      const [liveRoute, socket] = await Promise.all([
        freshPromise,
        this.dialMux(dialRoute.origin).catch(() => undefined),
      ]);

      if (
        !liveRoute ||
        liveRoute.sprite !== dialRoute.sprite ||
        liveRoute.origin !== dialRoute.origin
      ) {
        end(socket);
        for (const [ws, peer] of Array.from(this.peers)) this.drop(ws, peer, false);
        return false;
      }
      if (!socket) return false;

      // Drop any peers belonging to an older sprite generation before attaching.
      for (const [ws, peer] of Array.from(this.peers)) {
        if (peer.key.sprite !== liveRoute.sprite) this.drop(ws, peer, false);
      }

      const attached = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          this.tearDownTunnel(socket);
          resolve(false);
        }, 16_000);
        this.attachTunnel(socket, (ok) => {
          clearTimeout(timer);
          resolve(ok);
        });
      });
      return attached;
    })().finally(() => {
      if (this.openingTunnel === task) this.openingTunnel = undefined;
      this.schedule();
    });

    this.openingTunnel = task;
    this.ctx.waitUntil(task);
    return task;
  }

  private openPeerOnTunnel(key: Attachment, request: CF.Request): Promise<boolean> {
    if (!this.tunnel || !this.tunnelReady) return Promise.resolve(false);
    const headers: Record<string, string> = {};
    const cookies = request.headers
      .get("cookie")
      ?.split(";")
      .map((c) => c.trim())
      .filter((c) => /^t3_session(?:_[a-zA-Z0-9_-]+)?=/.test(c))
      .join("; ");
    if (cookies) headers.cookie = cookies;
    for (const k of FORWARDED_OPEN_HEADERS) {
      const val = request.headers.get(k);
      if (val) headers[k] = val;
    }
    const query = new URL(request.url).search;

    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (this.openingPeers.delete(key.id)) resolve(false);
      }, 10_000);
      this.openingPeers.set(key.id, (ok) => {
        clearTimeout(timer);
        resolve(ok);
      });
      const sent = this.sendMuxControl({ t: "open", id: key.id, q: query, h: headers });
      if (!sent) {
        clearTimeout(timer);
        this.openingPeers.delete(key.id);
        resolve(false);
      }
    });
  }

  async fetch(request: CF.Request) {
    if (request.method === "POST" && new URL(request.url).pathname === "/wake") {
      await this.resume();
      return new Response(null, { status: 204 });
    }
    const route = await this.route();
    if (!route || request.headers.get("x-turbostart-origin-secret") !== route.origin) {
      return decline();
    }
    const key: Attachment = {
      id: crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", ""),
      sprite: route.sprite,
    };
    this.lastUse = Date.now();
    const okTunnel = await this.resume();
    if (!okTunnel) return decline();

    const opened = await this.openPeerOnTunnel(key, request);
    if (!opened) return decline();

    const pair = new WebSocketPair();
    const client = pair[0];
    const ws = pair[1];
    this.ctx.acceptWebSocket(ws);
    ws.serializeAttachment(key);
    const peer: Peer = {
      key,
      attached: true,
      pending: new Set(),
      pendingCacheable: new Map(),
      pendingMutations: new Set(),
      subDomains: new Map(),
      cache: new Map(),
      queued: 0,
    };
    this.peers.set(ws, peer);
    this.peersById.set(key.id, { ws, peer });
    return new Response(null, { status: 101, webSocket: client });
  }

  private measured(peer: Peer, answered: boolean) {
    if (!peer.first) return;
    const { start, reused } = peer.first;
    const elapsed = Date.now() - start;
    peer.first = undefined;
    this.ctx.waitUntil(
      recordAuditEvent(
        drizzle(this.env.HEALTH),
        "clutchd",
        "wake",
        answered ? 200 : 503,
        elapsed,
        !answered
          ? "The standby session ended before T3 replied."
          : reused
            ? "Returned to an open session. Time to the first T3 reply."
            : "Standby ended. Time from the edge receiving a request to the first T3 reply.",
      ),
    );
  }

  private drop(ws: Socket, peer: Peer, notifyGuest = true) {
    this.measured(peer, false);
    this.peers.delete(ws);
    this.peersById.delete(peer.key.id);
    if (peer.pendingMutations.size > 0) {
      this.activeMutations = Math.max(0, this.activeMutations - peer.pendingMutations.size);
      peer.pendingMutations.clear();
    }
    peer.cache.clear();
    if (this.ctx.storage.delete) {
      this.ctx.waitUntil(
        this.ctx.storage.delete("cache:config:" + peer.key.id).catch(() => undefined),
      );
    }
    if (notifyGuest && peer.attached && this.tunnel && this.tunnelReady) {
      this.sendMuxControl({ t: "close", id: peer.key.id });
    }
    peer.attached = false;
    end(ws);
    if (this.peers.size === 0 && this.tunnel && this.tunnelReady && !this.parking) {
      // Closing the last client releases the Fly tunnel immediately so idle sleep starts right away.
      const sock = this.tunnel;
      this.tunnel = undefined;
      this.tunnelReady = false;
      this.alarmAt = 0;
      end(sock, 1000);
    }
    this.schedule();
  }

  webSocketClose(ws: Socket, code: number) {
    const peer = this.peers.get(ws);
    if (peer) this.drop(ws, peer);
    if (ws.readyState === 2) ws.close(code === 1000 ? 1000 : 1012);
  }

  webSocketError(ws: Socket) {
    const peer = this.peers.get(ws);
    if (peer) this.drop(ws, peer);
  }

  private parkAt() {
    let deadline = this.lastUse;
    for (const peer of this.peers.values()) deadline = Math.max(deadline, peer.recentUntil ?? 0);
    return deadline + graceMs;
  }

  private schedule() {
    if (!this.tunnel || !this.tunnelReady) return;
    if (this.peers.size > 0 && [...this.peers.values()].some((p) => p.hiddenSince === undefined)) {
      return;
    }
    const target = Math.max(Date.now() + 1000, this.parkAt());
    if (this.alarmAt > 0 && this.alarmAt <= target) return;
    this.alarmAt = target;
    this.ctx.waitUntil(this.ctx.storage.setAlarm(target));
  }

  private parkTunnel(): Promise<boolean> {
    if (!this.tunnel || !this.tunnelReady) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (this.parkResolve) {
          this.parkResolve = undefined;
          this.tearDownTunnel(this.tunnel);
          resolve(false);
        }
      }, 5000);
      this.parkResolve = (ok) => {
        clearTimeout(timer);
        resolve(ok);
      };
      if (!this.sendMuxControl({ t: "park" })) {
        clearTimeout(timer);
        this.parkResolve = undefined;
        resolve(false);
      }
    });
  }

  async alarm() {
    this.alarmAt = 0;
    if (!this.tunnel || !this.tunnelReady) return;
    const clients = [...this.peers.values()];
    if (!clients.length) {
      if (Date.now() < this.lastUse + graceMs) {
        this.schedule();
        return;
      }
      const sock = this.tunnel;
      this.tunnel = undefined;
      this.tunnelReady = false;
      end(sock, 1000);
      return;
    }
    if (clients.some((p) => p.hiddenSince === undefined)) return;
    if (
      this.parking ||
      this.parkAt() > Date.now() ||
      clients.some((p) => p.queued || p.pending.size)
    ) {
      this.lastUse = Math.max(this.lastUse, Date.now() - graceMs + 5000);
      this.schedule();
      return;
    }
    // Single atomic park check on the guest before closing the shared /mux tunnel.
    this.parking = this.parkTunnel()
      .then((ok) => {
        if (!ok && this.tunnel && this.tunnelReady) {
          this.lastUse = Date.now();
          this.schedule();
        }
      })
      .finally(() => {
        this.parking = undefined;
      });
    await this.parking;
  }

  private async resume(): Promise<boolean> {
    if (this.parking) await this.parking;
    return this.ensureTunnel();
  }

  async webSocketMessage(ws: Socket, data: string | ArrayBuffer) {
    const peer = this.peers.get(ws);
    if (!peer) return;
    if (data === ping) return ws.send(pong);
    const bytes = Predicate.isString(data) ? data.length * 2 : data.byteLength;
    if (peer.queued + bytes > 32 * 1024 * 1024 || peer.pending.size > 1024) {
      return this.drop(ws, peer);
    }
    peer.queued += bytes;
    const prev = peer.tail;
    const work = async () => {
      if (prev) await prev;
      if (!this.peers.has(ws)) return;
      const msg = rpc(data);
      const hidden = backgroundReport(msg);

      // Answer redundant hidden activity reports locally when parked OR actively parking
      // (fixes the background-report park race that previously re-woke the VM).
      if (
        hidden &&
        peer.hiddenSince !== undefined &&
        (!this.tunnel || !this.tunnelReady || this.parking)
      ) {
        ws.send(
          JSON.stringify(
            RpcExitFrame.make({
              requestId: msg.id,
              exit: RpcSuccessExit.make({ value: null }),
            }),
          ),
        );
        return;
      }

      const now = Date.now();
      const away = peer.hiddenSince;
      if (!hidden || away === undefined) this.lastUse = now;

      if (isClientActivityReport(msg)) {
        peer.hiddenSince = hidden ? (away ?? now) : undefined;
        const windowMs = interactionWindow(msg);
        if (windowMs) peer.recentUntil = now + windowMs;
      }

      const subDomain = subscriptionDomain(msg);
      if (subDomain && msg.id) {
        peer.subDomains.set(msg.id, subDomain);
      }

      const invalidated = invalidatedCacheDomain(msg);
      if (invalidated && msg.id) {
        this.invalidateCache(invalidated);
        if (!peer.pendingMutations.has(msg.id)) {
          peer.pendingMutations.add(msg.id);
          this.activeMutations++;
        }
      }

      // Per-peer push-invalidated edge shadow cache for pure read RPCs (server.getConfig, loadShellSnapshot).
      // Strictly isolated per session; wakes the VM in parallel when parked and never hides real wake metrics.
      const readDomain = cacheableReadDomain(msg);
      if (readDomain && msg.id && this.activeMutations === 0) {
        const cached = await this.readCachedResponse(peer, readDomain);
        const isTunnelOpen = Boolean(this.tunnel && this.tunnelReady && !this.parking);
        if (cached && (!isTunnelOpen || now - cached.storedAt < EDGE_READ_CACHE_TTL_MS)) {
          if (!isTunnelOpen) {
            this.ctx.waitUntil(this.resume());
          }
          ws.send(
            `{"_tag":"Exit","requestId":${JSON.stringify(msg.id)},"exit":${cached.exitJson}}`,
          );
          return;
        }
        peer.pendingCacheable.set(msg.id, readDomain);
      }

      if (pendingRequest(msg) && msg.id) {
        peer.pending.add(msg.id);
        const returning =
          msg.tag === "server.reportClientActivity" &&
          msg.payload?.visible === true &&
          away !== undefined &&
          now - away >= graceMs;
        if (!peer.first && (!this.tunnel || !this.tunnelReady || returning)) {
          peer.first = {
            id: msg.id,
            start: now,
            reused: Boolean(this.tunnel && this.tunnelReady && !this.parking),
          };
        }
      }

      if (this.parking || !this.tunnel || !this.tunnelReady || !peer.attached) {
        const ok = await this.resume();
        if (!ok || !peer.attached || !this.peers.has(ws)) {
          if (this.peers.has(ws)) this.drop(ws, peer, false);
          return;
        }
      }
      if (!this.sendMuxData(peer, data)) return;
      this.schedule();
    };
    const task = work().catch(() => this.drop(ws, peer));
    peer.tail = task;
    await task;
    if (peer.tail === task) peer.tail = undefined;
    peer.queued -= bytes;
  }
}
