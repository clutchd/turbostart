import type * as CF from "@cloudflare/workers-types";
import { routeKeyForHandle, type TenantRouteRecord } from "@turbostart/core";
import { drizzle } from "drizzle-orm/d1";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { recordAuditEvent } from "./operator-activity.ts";
import {
  RpcResponseFrame,
  backgroundReport,
  graceMs,
  interactionWindow,
  invalidatesConfigCache,
  isCacheableConfigRead,
  isClientActivityReport,
  isConfigSubscription,
  isValidRelayHost,
  parseStandbyHost,
  pendingRequest,
  ping,
  pong,
  readStandbyRelayHost,
  rpc,
} from "./standby.ts";

interface MachinesNamespace {
  idFromName(name: string): CF.DurableObjectId;
  get(
    id: CF.DurableObjectId,
    options?: { locationHint?: DurableObjectLocationHint },
  ): { fetch(request: Request): Promise<Response> };
}

interface Env {
  MACHINES: MachinesNamespace;
  ROUTES: CF.KVNamespace;
  HEALTH: CF.D1Database;
  RELAY_TOKEN: string;
  TENANT_DOMAIN: string;
  PRODUCTION: string;
}

interface RelayMeta {
  handle: string;
  host: string;
  relayHost: string;
}

interface CachedRoute {
  sprite: string;
  origin: string;
  relayHost: string;
  checkedAt: number;
}

type StorageValue = CachedRoute | RelayMeta;

interface StorageSubset {
  setAlarm(scheduledTime: number | Date): Promise<void>;
  get?(key: string): Promise<StorageValue | undefined>;
  put?(key: string, value: StorageValue): Promise<void>;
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
  handle: string;
  host: string;
  relayHost: string;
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
  | { readonly t: "resident"; readonly id: string; readonly until: number }
  | { readonly t: "park" };

interface Peer {
  key: Attachment;
  attached: boolean;
  hibernated: boolean;
  hiddenSince?: number;
  recentUntil?: number;
  interaction?: { id: string; at: number };
  residentUntil?: number;
  pending: Set<string>;
  pendingConfigReads: Map<string, number>;
  pendingMutations: Set<string>;
  configSubIds: Set<string>;
  configCache?: CachedReadEntry;
  first?: { id: string; start: number; reused: boolean };
  queued: number;
  tail?: Promise<void>;
}

const RELAY_LOCATION_HINT: DurableObjectLocationHint = "enam";
const RESIDENT_WINDOW_MS = 5 * 60_000;
const ROUTE_CACHE_TTL_MS = 30_000;
const EDGE_READ_CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRY_BYTES = 256 * 1024;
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
    resident: Schema.optionalKey(Schema.Boolean),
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

const RelayMetaSchema = Schema.Struct({
  handle: Schema.NonEmptyString,
  host: Schema.NonEmptyString,
  relayHost: Schema.NonEmptyString,
});

const AttachmentSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  sprite: Schema.NonEmptyString,
  handle: Schema.NonEmptyString,
  host: Schema.NonEmptyString,
  relayHost: Schema.NonEmptyString,
});

const CachedRouteSchema = Schema.Struct({
  sprite: Schema.NonEmptyString,
  origin: Schema.NonEmptyString,
  relayHost: Schema.NonEmptyString,
  checkedAt: Schema.Number,
});

const decline = () => new Response(null, { status: 503, headers: { "x-standby": "unavailable" } });

// This Worker has no public routes. Only the stage Router can supply a request.
// Pin each server's Durable Object next to Fly Sprites (Virginia iad) with a region-qualified name.
export default {
  async fetch(
    request: Request,
    env: Pick<Env, "MACHINES" | "ROUTES" | "TENANT_DOMAIN" | "PRODUCTION">,
  ) {
    const parsed = parseStandbyHost(request.headers.get("x-turbostart-host"), env.TENANT_DOMAIN);
    if (!parsed) return decline();
    const production = env.PRODUCTION === "true";
    const route = await env.ROUTES.get<TenantRouteRecord>(routeKeyForHandle(parsed.handle), "json");
    if (!route || route.handle !== parsed.handle) return decline();
    const relayHost = await readStandbyRelayHost(env.ROUTES, route, production);
    if (!relayHost) return decline();
    const id = env.MACHINES.idFromName(
      `${route.handle}:${relayHost}:${RELAY_LOCATION_HINT}:mux-v2`,
    );
    const headers = new Headers(request.headers);
    headers.set("x-turbostart-relay-host", relayHost);
    return env.MACHINES.get(id, { locationHint: RELAY_LOCATION_HINT }).fetch(
      new Request(request.url, { method: request.method, headers }),
    );
  },
};

export class MachineRelay {
  private peers = new Map<Socket, Peer>();
  private peersById = new Map<string, { ws: Socket; peer: Peer }>();
  private tunnel?: Socket;
  private tunnelReady = false;
  private supportsResidence = false;
  private openingTunnel?: Promise<boolean>;
  private parking?: Promise<void>;
  private parkResolve?: (ok: boolean) => void;
  private openingPeers = new Map<string, (ok: boolean) => void>();
  private meta?: RelayMeta;
  private cachedRoute?: CachedRoute;
  private activeMutations = 0;
  private configGen = 0;
  private lastUse = Date.now();
  private alarmAt = 0;

  constructor(
    private ctx: RelayState,
    private env: Env,
  ) {
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(ping, pong));
    for (const ws of ctx.getWebSockets()) {
      // Hibernation is possible only after the single outbound mux tunnel has closed.
      const decoded = Schema.decodeUnknownOption(AttachmentSchema)(ws.deserializeAttachment());
      if (Option.isNone(decoded)) {
        end(ws, 1012);
        continue;
      }
      const key = decoded.value;
      if (
        this.meta &&
        (this.meta.handle !== key.handle ||
          this.meta.host !== key.host ||
          this.meta.relayHost !== key.relayHost)
      ) {
        end(ws, 1012);
        continue;
      }
      this.meta ??= { handle: key.handle, host: key.host, relayHost: key.relayHost };
      const peer: Peer = {
        key,
        attached: false,
        hibernated: true,
        hiddenSince: Date.now(),
        pending: new Set(),
        pendingConfigReads: new Map(),
        pendingMutations: new Set(),
        configSubIds: new Set(),
        queued: 0,
      };
      this.peers.set(ws, peer);
      this.peersById.set(key.id, { ws, peer });
    }
  }

  private async readMeta(): Promise<RelayMeta | undefined> {
    if (this.meta) return this.meta;
    if (!this.ctx.storage.get) return undefined;
    const stored = await this.ctx.storage.get("meta").catch(() => undefined);
    const decoded = Schema.decodeUnknownOption(RelayMetaSchema)(stored);
    if (Option.isSome(decoded)) {
      this.meta = decoded.value;
      return decoded.value;
    }
    return undefined;
  }

  private async fetchFreshRoute(meta: RelayMeta): Promise<CachedRoute | undefined> {
    const route = await this.env.ROUTES.get<TenantRouteRecord>(
      routeKeyForHandle(meta.handle),
      "json",
    );
    const production = this.env.PRODUCTION === "true";
    const relayHost =
      route && route.handle === meta.handle
        ? await readStandbyRelayHost(this.env.ROUTES, route, production)
        : undefined;
    if (route && route.originSecret && relayHost === meta.relayHost) {
      const fresh: CachedRoute = {
        sprite: route.spriteName,
        origin: route.originSecret,
        relayHost,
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

  private async readCachedRoute(meta: RelayMeta): Promise<CachedRoute | undefined> {
    if (this.cachedRoute && this.cachedRoute.relayHost === meta.relayHost) {
      return this.cachedRoute;
    }
    if (!this.ctx.storage.get) return undefined;
    const stored = await this.ctx.storage.get("route").catch(() => undefined);
    const decoded = Schema.decodeUnknownOption(CachedRouteSchema)(stored);
    if (Option.isSome(decoded) && decoded.value.relayHost === meta.relayHost) {
      this.cachedRoute = decoded.value;
      return decoded.value;
    }
    return undefined;
  }

  private async resolveRequestRoute(
    handle: string,
    host: string,
    expectedRelayHost: string,
  ): Promise<{ readonly meta: RelayMeta; readonly route: CachedRoute } | undefined> {
    if (!expectedRelayHost) return undefined;
    const existing = await this.readMeta();
    if (existing) {
      if (
        existing.handle !== handle ||
        existing.host !== host ||
        existing.relayHost !== expectedRelayHost
      ) {
        return undefined;
      }
      const cached = await this.readCachedRoute(existing);
      if (cached && Date.now() - cached.checkedAt < ROUTE_CACHE_TTL_MS) {
        return { meta: existing, route: cached };
      }
      const fresh = await this.fetchFreshRoute(existing);
      return fresh ? { meta: existing, route: fresh } : undefined;
    }

    const raw = await this.env.ROUTES.get<TenantRouteRecord>(routeKeyForHandle(handle), "json");
    const production = this.env.PRODUCTION === "true";
    const relayHost =
      raw && raw.handle === handle
        ? await readStandbyRelayHost(this.env.ROUTES, raw, production)
        : undefined;
    if (
      !raw ||
      !raw.originSecret ||
      !relayHost ||
      relayHost !== expectedRelayHost ||
      !isValidRelayHost(relayHost, raw.spriteName)
    ) {
      return undefined;
    }
    const candidate: RelayMeta = { handle, host, relayHost };
    if (this.meta) {
      if (
        this.meta.handle !== candidate.handle ||
        this.meta.host !== candidate.host ||
        this.meta.relayHost !== candidate.relayHost
      ) {
        return undefined;
      }
    } else {
      this.meta = candidate;
      if (this.ctx.storage.put) {
        await this.ctx.storage.put("meta", candidate);
      }
    }
    const fresh: CachedRoute = {
      sprite: raw.spriteName,
      origin: raw.originSecret,
      relayHost,
      checkedAt: Date.now(),
    };
    this.cachedRoute = fresh;
    if (this.ctx.storage.put) {
      this.ctx.waitUntil(this.ctx.storage.put("route", fresh).catch(() => undefined));
    }
    return { meta: this.meta, route: fresh };
  }

  private invalidateConfigCache() {
    this.configGen++;
    for (const peer of this.peers.values()) {
      peer.configCache = undefined;
    }
  }

  private storeCachedConfig(peer: Peer, rawPayload: string) {
    if (this.activeMutations > 0 || rawPayload.length > MAX_CACHE_ENTRY_BYTES) return;
    const decoded = Schema.decodeUnknownOption(RpcCacheableExit)(rpc(rawPayload));
    if (Option.isNone(decoded)) return;
    const exitJson = JSON.stringify(decoded.value.exit);
    if (new TextEncoder().encode(exitJson).byteLength > MAX_CACHE_ENTRY_BYTES) return;
    peer.configCache = { exitJson, storedAt: Date.now() };
  }

  private async dialMux(route: CachedRoute, meta: RelayMeta): Promise<Socket | undefined> {
    const liveIds = [...this.peers.values()].map((p) => p.key.id).join(",");
    const headers = new Headers({
      authorization: "Bearer " + this.env.RELAY_TOKEN,
      "x-turbostart-origin-secret": route.origin,
      "x-turbostart-host": meta.host,
      "x-turbostart-live": liveIds,
      upgrade: "websocket",
    });
    // Aborting an upgraded fetch also closes its socket.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 16_000);
    try {
      const result = await fetch("https://" + route.relayHost + "/mux", {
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
          // A hibernated peer lost its pre-hibernation subscription IDs, so treat any Chunk as invalidating.
          if (peer.configSubIds.has(reqId) || peer.hibernated) {
            this.invalidateConfigCache();
          }
        }
        if (Predicate.isTagged(response.value, "Exit")) {
          const sentGen = peer.pendingConfigReads.get(reqId);
          if (sentGen !== undefined) {
            peer.pendingConfigReads.delete(reqId);
            if (sentGen === this.configGen) {
              this.storeCachedConfig(peer, data);
            }
          }
          if (peer.pendingMutations.delete(reqId)) {
            this.activeMutations = Math.max(0, this.activeMutations - 1);
          }
        }
        if (peer.pending.delete(reqId)) {
          if (peer.first?.id === reqId) this.measured(peer, true);
          if (peer.interaction?.id === reqId) {
            // Only T3 can confirm a foreground interaction. Never extend it for a delayed reply.
            const deadline = peer.interaction.at + RESIDENT_WINDOW_MS;
            peer.interaction = undefined;
            if (deadline > Date.now() && Schema.is(RpcCacheableExit)(parsed)) {
              peer.residentUntil = deadline;
              // Legacy guests disconnect on unknown controls. Negotiate on every attach.
              if (this.supportsResidence && peer.attached) {
                this.sendMuxControl({
                  t: "resident",
                  id: peer.key.id,
                  until: Math.floor(deadline / 1000),
                });
              }
            }
          }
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
          this.supportsResidence = ctrl.resident === true;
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
          for (const peer of this.peers.values()) {
            peer.attached = false;
            peer.configCache = undefined;
          }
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
    // Compatibility dates >= 2026-03-17 default outbound WebSocket binary messages to Blob.
    socket.binaryType = "arraybuffer";
    socket.accept();
  }

  private ensureTunnel(): Promise<boolean> {
    if (this.tunnel && this.tunnelReady) return Promise.resolve(true);
    if (this.openingTunnel) return this.openingTunnel;

    const task = (async () => {
      const meta = await this.readMeta();
      if (!meta) return false;
      const cached = await this.readCachedRoute(meta);
      // Always confirm live route + standby KV before opening a new /mux tunnel so removed
      // standby records or suspended routes never re-open a tunnel from a warm cache.
      const freshPromise = this.fetchFreshRoute(meta).catch(() => undefined);

      // Start dialing immediately with cached credentials when available, verifying live KV in parallel.
      const dialRoute = cached ?? (await freshPromise);
      if (!dialRoute) return false;

      this.lastUse = Date.now();
      const [liveRoute, socket] = await Promise.all([
        freshPromise,
        this.dialMux(dialRoute, meta).catch(() => undefined),
      ]);

      if (
        !liveRoute ||
        liveRoute.sprite !== dialRoute.sprite ||
        liveRoute.origin !== dialRoute.origin ||
        liveRoute.relayHost !== dialRoute.relayHost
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

  private openPeerOnTunnel(key: Attachment, request: Request): Promise<boolean> {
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

  async fetch(request: Request) {
    const parsed = parseStandbyHost(
      request.headers.get("x-turbostart-host"),
      this.env.TENANT_DOMAIN,
    );
    const expectedRelayHost = request.headers.get("x-turbostart-relay-host")?.trim() ?? "";
    if (!parsed || !expectedRelayHost) return decline();
    const resolved = await this.resolveRequestRoute(parsed.handle, parsed.host, expectedRelayHost);
    if (!resolved) return decline();
    if (request.method === "POST" && new URL(request.url).pathname === "/wake") {
      const ok = await this.resume();
      return ok ? new Response(null, { status: 204 }) : decline();
    }
    const { meta, route } = resolved;
    if (request.headers.get("x-turbostart-origin-secret") !== route.origin) {
      return decline();
    }
    const key: Attachment = {
      id: crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", ""),
      sprite: route.sprite,
      handle: meta.handle,
      host: meta.host,
      relayHost: meta.relayHost,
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
      hibernated: false,
      pending: new Set(),
      pendingConfigReads: new Map(),
      pendingMutations: new Set(),
      configSubIds: new Set(),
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
        peer.key.handle,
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
    peer.configCache = undefined;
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
    let deadline = this.lastUse + graceMs;
    for (const peer of this.peers.values()) {
      deadline = Math.max(deadline, (peer.recentUntil ?? 0) + graceMs, peer.residentUntil ?? 0);
    }
    return deadline;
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
        if (windowMs && msg.id && !peer.pending.has(msg.id)) {
          peer.recentUntil = now + windowMs;
          peer.interaction = { id: msg.id, at: now };
        }
      }

      if (isConfigSubscription(msg) && msg.id) {
        peer.configSubIds.add(msg.id);
      }

      if (invalidatesConfigCache(msg) && msg.id) {
        this.invalidateConfigCache();
        if (!peer.pendingMutations.has(msg.id)) {
          peer.pendingMutations.add(msg.id);
          this.activeMutations++;
        }
      }

      // Warm per-peer push-invalidated shadow cache for server.getConfig while attached.
      // Never serves across park/hibernation so revoked sessions and buffered pushes are verified first.
      if (isCacheableConfigRead(msg) && msg.id && this.activeMutations === 0) {
        const isTunnelOpen = Boolean(
          this.tunnel && this.tunnelReady && !this.parking && peer.attached,
        );
        if (
          isTunnelOpen &&
          peer.configCache &&
          now - peer.configCache.storedAt < EDGE_READ_CACHE_TTL_MS
        ) {
          ws.send(
            `{"_tag":"Exit","requestId":${JSON.stringify(msg.id)},"exit":${peer.configCache.exitJson}}`,
          );
          return;
        }
        peer.pendingConfigReads.set(msg.id, this.configGen);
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
