import type * as CF from "@cloudflare/workers-types";
import type { TenantRouteRecord } from "@turbostart/core";
import { drizzle } from "drizzle-orm/d1";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { recordAuditEvent } from "./operator-activity.ts";
import {
  RpcResponseFrame,
  interactionWindow,
  backgroundReport,
  graceMs,
  isClientActivityReport,
  pendingRequest,
  ping,
  pong,
  rpc,
  standbyEligible,
} from "./standby.ts";

interface Env {
  MACHINES: CF.DurableObjectNamespace;
  ROUTES: CF.KVNamespace;
  HEALTH: CF.D1Database;
  RELAY_TOKEN: string;
  RELAY_HOST: string;
  TENANT_HOST: string;
}

type RelayState = Pick<
  DurableObjectState,
  "getWebSockets" | "setWebSocketAutoResponse" | "acceptWebSocket" | "waitUntil"
> & {
  storage: Pick<DurableObjectStorage, "setAlarm">;
};
type Socket = WebSocket;
interface Attachment {
  id: string;
  sprite: string;
}
interface Peer {
  key: Attachment;
  link?: Socket;
  hiddenSince?: number;
  recentUntil?: number;
  opening?: Promise<void>;
  pending: Set<string>;
  first?: { id: string; start: number; reused: boolean };
  park?: (ok: boolean) => void;
  queued: number;
  tail?: Promise<void>;
}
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

const decline = () => new Response(null, { status: 503, headers: { "x-standby": "unavailable" } });

// This Worker has no public routes. Only the Canary router can supply a request.
export default {
  async fetch(request: CF.Request, env: Env) {
    if (request.headers.get("x-turbostart-host") !== env.TENANT_HOST) return decline();
    return env.MACHINES.get(env.MACHINES.idFromName(env.RELAY_HOST)).fetch(request);
  },
};

export class MachineRelay {
  private peers = new Map<Socket, Peer>();
  private parking?: Promise<void>;
  private lastUse = Date.now();
  private alarmSet = false;

  constructor(
    private ctx: RelayState,
    private env: Env,
  ) {
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(ping, pong));
    for (const ws of ctx.getWebSockets()) {
      // Hibernation is possible only after every outbound link has closed.
      this.peers.set(ws, {
        key: ws.deserializeAttachment(),
        hiddenSince: Date.now(),
        pending: new Set(),
        queued: 0,
      });
    }
  }
  private async route() {
    const route = await this.env.ROUTES.get<TenantRouteRecord>("route:clutchd", "json");
    if (
      route &&
      standbyEligible(route, true) &&
      route.originSecret &&
      this.env.RELAY_HOST.startsWith("idle--" + route.spriteName + "--default--") &&
      /^idle--[a-z0-9-]+\.sprites\.app$/.test(this.env.RELAY_HOST)
    )
      return { sprite: route.spriteName, origin: route.originSecret };
  }
  private async connect(key: Attachment, origin: string, request?: CF.Request) {
    const headers = new Headers({
      authorization: "Bearer " + this.env.RELAY_TOKEN,
      "x-turbostart-origin-secret": origin,
      "x-turbostart-host": this.env.TENANT_HOST,
      "x-turbostart-link": key.id,
      "x-turbostart-live": [...this.peers.values()].map((p) => p.key.id).join(","),
      upgrade: "websocket",
    });
    if (request) {
      const cookies = request.headers
        .get("cookie")
        ?.split(";")
        .map((c) => c.trim())
        .filter((c) => /^t3_session(?:_[a-zA-Z0-9_-]+)?=/.test(c))
        .join("; ");
      if (cookies) headers.set("cookie", cookies);
      for (const k of [
        "origin",
        "user-agent",
        "dpop",
        "x-turbostart-client-ip",
        "x-turbostart-origin-same",
        "x-turbostart-cf-ray",
      ]) {
        const value = request.headers.get(k);
        if (value) headers.set(k, value);
      }
    }
    const path = request ? "/ws" + new URL(request.url).search : "/link";
    // Aborting an upgraded fetch also closes its socket.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 16_000);
    try {
      const result = await fetch("https://" + this.env.RELAY_HOST + path, {
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
      return result.webSocket;
    } finally {
      clearTimeout(timer);
    }
  }
  async fetch(request: CF.Request) {
    if (request.method === "POST" && new URL(request.url).pathname === "/wake") {
      await this.resume();
      return new Response(null, { status: 204 });
    }
    const route = await this.route();
    if (!route || request.headers.get("x-turbostart-origin-secret") !== route.origin)
      return decline();
    const key = {
      id: crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", ""),
      sprite: route.sprite,
    };
    this.lastUse = Date.now();
    await this.resume();
    const link = await this.connect(key, route.origin, request);
    if (!link) return decline();
    const pair = new WebSocketPair();
    const client = pair[0],
      ws = pair[1];
    this.ctx.acceptWebSocket(ws);
    ws.serializeAttachment(key);
    const peer: Peer = { key, pending: new Set(), queued: 0 };
    this.peers.set(ws, peer);
    this.bridge(ws, peer, link);
    return new Response(null, { status: 101, webSocket: client });
  }
  private bridge(ws: Socket, peer: Peer, link: Socket) {
    peer.link = link;
    const fail = () => {
      if (peer.link === link) this.drop(ws, peer);
    };
    link.addEventListener("close", fail);
    link.addEventListener("error", fail);
    link.addEventListener("message", (e) => {
      if (peer.link !== link) return;
      const frame = e.data;
      if (frame === "parked" || frame === "busy") {
        if (!peer.park) return fail();
        if (frame === "parked") {
          peer.link = undefined;
          end(link, 1000);
        }
        peer.park(frame === "parked");
        return;
      }
      if (Predicate.isString(frame) && !frame.startsWith("0")) return fail();
      const data = Predicate.isString(frame) ? frame.slice(1) : frame;
      if (peer.pending.size) {
        const response = Schema.decodeUnknownOption(RpcResponseFrame)(rpc(data));
        if (Option.isSome(response)) {
          peer.pending.delete(response.value.requestId);
          if (peer.first?.id === response.value.requestId) this.measured(peer, true);
        }
      }
      try {
        ws.send(data);
      } catch {
        fail();
      }
    });
    link.accept();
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
  private drop(ws: Socket, peer: Peer) {
    this.measured(peer, false);
    this.peers.delete(ws);
    peer.park?.(false);
    end(peer.link);
    end(ws);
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
    if (
      this.alarmSet ||
      !this.peers.size ||
      [...this.peers.values()].some((p) => p.hiddenSince === undefined || !p.link)
    )
      return;
    this.alarmSet = true;
    this.ctx.waitUntil(this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, this.parkAt())));
  }
  private park(ws: Socket, peer: Peer) {
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => this.drop(ws, peer), 5000);
      peer.park = (ok) => {
        clearTimeout(timer);
        peer.park = undefined;
        resolve(ok);
      };
      try {
        peer.link!.send("park");
      } catch {
        this.drop(ws, peer);
      }
    });
  }
  async alarm() {
    this.alarmSet = false;
    const clients = [...this.peers];
    if (!clients.length || clients.some(([, p]) => !p.link || p.hiddenSince === undefined)) return;
    if (
      this.parking ||
      this.parkAt() > Date.now() ||
      clients.some(([, p]) => p.queued || p.pending.size)
    ) {
      this.lastUse = Math.max(this.lastUse, Date.now() - graceMs + 5000);
      this.schedule();
      return;
    }
    // The guest checks actual work as the last step before detaching.
    this.parking = Promise.all(clients.map(([ws, p]) => this.park(ws, p)))
      .then((results) => {
        if (results.includes(false)) {
          this.lastUse = Date.now();
          this.reattach();
          this.schedule();
        }
      })
      .finally(() => {
        this.parking = undefined;
      });
    await this.parking;
  }
  // Reconnect all subscriptions, but let the requesting client run as soon
  // as its own socket is ready. A stalled second device must not block input.
  private reattach() {
    const parked = [...this.peers].filter(([, p]) => !p.link && !p.opening);
    if (!parked.length) return;
    const route = this.route().catch(() => undefined);
    this.lastUse = Date.now();
    for (const [ws, peer] of parked) {
      peer.opening = route
        .then(async (current) => {
          if (!this.peers.has(ws)) return;
          if (!current || peer.key.sprite !== current.sprite) return this.drop(ws, peer);
          const link = await this.connect(peer.key, current.origin);
          // A revoked or lost T3 session must authenticate again. Never replay.
          if (!link) return this.drop(ws, peer);
          if (!this.peers.has(ws)) return end(link);
          this.bridge(ws, peer, link);
        })
        .catch(() => this.drop(ws, peer))
        .finally(() => {
          peer.opening = undefined;
          this.schedule();
        });
      this.ctx.waitUntil(peer.opening);
    }
  }
  private async resume(peer?: Peer) {
    if (this.parking) await this.parking;
    this.reattach();
    if (peer) await peer.opening;
  }
  async webSocketMessage(ws: Socket, data: string | ArrayBuffer) {
    const peer = this.peers.get(ws);
    if (!peer) return;
    if (data === ping) return ws.send(pong);
    const bytes = Predicate.isString(data) ? data.length * 2 : data.byteLength;
    if (peer.queued + bytes > 32 * 1024 * 1024 || peer.pending.size > 1024)
      return this.drop(ws, peer);
    peer.queued += bytes;
    const prev = peer.tail;
    const work = async () => {
      if (prev) await prev;
      if (!this.peers.has(ws)) return;
      const msg = rpc(data);
      const hidden = backgroundReport(msg);
      if (hidden && peer.hiddenSince !== undefined && !peer.link && !this.parking) {
        // Only renew a hidden client's disposable visibility hint locally.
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
      if (pendingRequest(msg) && msg.id) {
        peer.pending.add(msg.id);
        const returning =
          msg.tag === "server.reportClientActivity" &&
          msg.payload?.visible === true &&
          away !== undefined &&
          now - away >= graceMs;
        if (!peer.first && (!peer.link || returning)) {
          peer.first = { id: msg.id, start: now, reused: !!peer.link && !this.parking };
        }
      }
      if (this.parking || !peer.link) await this.resume(peer);
      if (!peer.link || !this.peers.has(ws)) return;
      peer.link.send(Predicate.isString(data) ? "0" + data : data);
      this.schedule();
    };
    const task = work().catch(() => this.drop(ws, peer));
    peer.tail = task;
    await task;
    if (peer.tail === task) peer.tail = undefined;
    peer.queued -= bytes;
  }
}
