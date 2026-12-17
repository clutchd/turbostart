import type * as CF from "@cloudflare/workers-types";
import type { TenantRouteRecord } from "@turbostart/core";
import { drizzle } from "drizzle-orm/d1";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { recordAuditEvent } from "./operator-activity.ts";
import {
  RpcResponseFrame,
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

type Socket = WebSocket;
interface Attachment {
  id: string;
  sprite: string;
}
interface Peer {
  key: Attachment;
  link?: Socket;
  hidden: boolean;
  pending: Set<string>;
  first?: { id: string; start: number };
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
  private transition?: Promise<void>;
  private lastUse = Date.now();
  private alarmSet = false;

  constructor(
    private ctx: DurableObjectState,
    private env: Env,
  ) {
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(ping, pong));
    for (const ws of ctx.getWebSockets()) {
      // Hibernation is possible only after every outbound link has closed.
      this.peers.set(ws, {
        key: ws.deserializeAttachment(),
        hidden: true,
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
    const peer: Peer = { key, hidden: false, pending: new Set(), queued: 0 };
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
    const elapsed = Date.now() - peer.first.start;
    peer.first = undefined;
    this.ctx.waitUntil(
      recordAuditEvent(
        drizzle(this.env.HEALTH),
        "clutchd",
        "wake",
        answered ? 200 : 503,
        elapsed,
        answered
          ? "Standby ended. Time from the edge receiving a request to the first T3 reply."
          : "The standby session ended before T3 replied.",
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
  private schedule() {
    if (
      this.alarmSet ||
      !this.peers.size ||
      [...this.peers.values()].some((p) => !p.hidden || !p.link)
    )
      return;
    this.alarmSet = true;
    this.ctx.waitUntil(
      this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, this.lastUse + graceMs)),
    );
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
    if (!clients.length || clients.some(([, p]) => !p.link || !p.hidden)) return;
    if (
      this.transition ||
      this.lastUse + graceMs > Date.now() ||
      clients.some(([, p]) => p.queued || p.pending.size)
    ) {
      this.lastUse = Math.max(this.lastUse, Date.now() - graceMs + 5000);
      this.schedule();
      return;
    }
    // The guest checks actual work as the last step before detaching.
    this.transition = Promise.all(clients.map(([ws, p]) => this.park(ws, p)))
      .then(async (results) => {
        if (results.includes(false)) {
          this.lastUse = Date.now();
          await this.reattach();
          this.schedule();
        }
      })
      .finally(() => {
        this.transition = undefined;
      });
    await this.transition;
  }
  private async reattach() {
    const parked = [...this.peers].filter(([, p]) => !p.link);
    if (!parked.length) return;
    const route = await this.route().catch(() => undefined);
    await Promise.all(
      parked.map(async ([ws, p]) => {
        if (!route || p.key.sprite !== route.sprite) return this.drop(ws, p);
        const link = await this.connect(p.key, route.origin).catch(() => undefined);
        // Never replay a request on a new T3 session after a restart or revocation.
        if (!link) return this.drop(ws, p);
        if (!this.peers.has(ws)) return end(link);
        this.bridge(ws, p, link);
      }),
    );
    this.schedule();
  }
  private async resume() {
    if (this.transition) await this.transition;
    if (!this.transition && [...this.peers.values()].some((p) => !p.link)) {
      this.lastUse = Date.now();
      this.transition = this.reattach().finally(() => {
        this.transition = undefined;
      });
    }
    await this.transition;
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
      if (hidden && peer.hidden && !peer.link && !this.transition) {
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
      if (!hidden || !peer.hidden || !peer.link) this.lastUse = Date.now();
      if (isClientActivityReport(msg)) peer.hidden = hidden;
      if (pendingRequest(msg) && msg.id) {
        peer.pending.add(msg.id);
        if (!peer.link && !peer.first) peer.first = { id: msg.id, start: Date.now() };
      }
      if (this.transition || !peer.link) await this.resume();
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
