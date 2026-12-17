// Private Fly service. Only the hop to Cloudflare is detachable. T3 authenticates
// each real session once, including its tickets, revocations and subscriptions.
import { Database } from "bun:sqlite";
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { and, between, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as Predicate from "effect/Predicate";
import { tasks } from "../src/t3-metadata.ts";
import { T3_BUSY_SQL } from "../src/work-status.ts";

const root = process.env.HOME!;
const originKey = root + "/.turbostart/origin-secret";
const dbPath = process.env.RELAY_DB ?? root + "/.t3/userdata/statev2.sqlite";
const t3Port = Number(process.env.RELAY_T3_PORT ?? 3773);
const maxBytes = 4 * 1024 * 1024;
const maxDetached = 12 * 3600_000;
type Link = Bun.ServerWebSocket<Session>;
interface Session {
  id: string;
  socket: WebSocket;
  link?: Link;
  detached: number;
  pending: (string | Buffer)[];
  bytes: number;
  closed: boolean;
}
const sessions = new Map<string, Session>();
function allowed(headers: Headers) {
  const offered = Buffer.from(headers.get("x-turbostart-origin-secret") ?? "");
  const secret = Buffer.from(readFileSync(originKey, "utf8").trim());
  return (
    secret.length >= 32 && secret.length === offered.length && timingSafeEqual(secret, offered)
  );
}
function busy() {
  const connection = new Database(dbPath, { readonly: true });
  try {
    const db = drizzle(connection);
    // The same fixed work check ships in the pinned Python fleet helpers.
    return (
      !!db.get(sql.raw(T3_BUSY_SQL)) ||
      !!db
        .select({ enabled: tasks.enabled })
        .from(tasks)
        .where(
          and(
            eq(tasks.enabled, 1),
            between(sql`unixepoch(${tasks.nextRunAt})`, sql`unixepoch()-600`, sql`unixepoch()+105`),
          ),
        )
        .limit(1)
        .get()
    );
  } finally {
    connection.close();
  }
}
function dispose(session: Session) {
  if (session.closed) return;
  session.closed = true;
  sessions.delete(session.id);
  session.link?.close(1012, "Session ended");
  session.socket.close();
  session.pending.length = 0;
}
function deliver(session: Session, frame: string | Buffer) {
  const dest = session.link;
  if (!dest) {
    if (frame === '{"_tag":"Pong"}') return;
    session.bytes += Buffer.byteLength(frame);
    if (session.pending.length >= 256 || session.bytes > maxBytes) return dispose(session);
    session.pending.push(frame);
    return;
  }
  if (
    dest.send(Predicate.isString(frame) ? "0" + frame : frame) === 0 ||
    dest.getBufferedAmount() > maxBytes * 2
  )
    dispose(session);
}
async function connect(id: string, request: Request) {
  const headers = new Headers();
  for (const k of [
    "cookie",
    "origin",
    "user-agent",
    "dpop",
    "x-turbostart-origin-secret",
    "x-turbostart-host",
    "x-turbostart-client-ip",
    "x-turbostart-origin-same",
    "x-turbostart-cf-ray",
  ]) {
    const val = request.headers.get(k);
    if (val) headers.set(k, val);
  }
  const url = new URL(request.url);
  const socket = new WebSocket("ws://127.0.0.1:" + t3Port + "/ws" + url.search, {
    headers: Object.fromEntries(headers),
  });
  socket.binaryType = "arraybuffer";
  const session: Session = { id, socket, detached: 0, pending: [], bytes: 0, closed: false };
  sessions.set(id, session);
  return new Promise<Session | undefined>((resolve) => {
    const timeout = setTimeout(() => {
      dispose(session);
      resolve(undefined);
    }, 9000);
    socket.onmessage = (e) =>
      deliver(session, Predicate.isString(e.data) ? e.data : Buffer.from(e.data));
    socket.onclose = socket.onerror = () => {
      clearTimeout(timeout);
      dispose(session);
      resolve(undefined);
    };
    socket.onopen = () => {
      clearTimeout(timeout);
      resolve(session);
    };
  });
}
Bun.serve<Session>({
  hostname: "0.0.0.0",
  port: Number(process.env.RELAY_PORT ?? 3792),
  idleTimeout: 25,
  async fetch(req, server) {
    const deny = (status = 404) => new Response(null, { status });
    if (!allowed(req.headers)) return deny();
    const url = new URL(req.url);
    if (url.pathname === "/ready")
      return Response.json({
        running: true,
        busy: busy(),
        open: sessions.size,
        detached: [...sessions.values()].filter((s) => s.detached).length,
      });
    const id = req.headers.get("x-turbostart-link");
    if (!id || !/^[a-f0-9]{64}$/.test(id)) return deny();
    let session = sessions.get(id);
    // A client closing while suspended must not wake Fly just to disconnect.
    // On the next link, discard detached sessions missing from the edge roster.
    const roster = req.headers.get("x-turbostart-live");
    if (roster !== null) {
      const live = new Set(roster.split(","));
      for (const stale of sessions.values()) {
        if (stale.detached && stale.id !== id && !live.has(stale.id)) dispose(stale);
      }
    }
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return deny();
    if (url.pathname === "/link") {
      if (
        !session ||
        session.closed ||
        !session.detached ||
        session.link ||
        Date.now() - session.detached >= maxDetached
      )
        return deny(410);
      session.detached = 0;
    } else if (
      url.pathname === "/ws" &&
      (url.searchParams.has("wsTicket") ||
        (req.headers.get("x-turbostart-origin-same") === "1" && req.headers.has("cookie"))) &&
      url.searchParams.get("orchestrationProtocol") === "2"
    ) {
      if (session || sessions.size >= 64) return deny(409);
      session = await connect(id, req);
      if (!session || session.closed) return deny(401);
    } else return deny();
    if (!server.upgrade(req, { data: session })) {
      dispose(session);
      return deny(400);
    }
  },
  websocket: {
    idleTimeout: 0,
    maxPayloadLength: 16 * 1024 * 1024,
    backpressureLimit: 8 * 1024 * 1024,
    closeOnBackpressureLimit: true,
    open(ws) {
      const session = ws.data;
      if (session.closed || session.link) return ws.close(1012);
      session.link = ws;
      session.bytes = 0;
      for (const frame of session.pending.splice(0)) deliver(session, frame);
    },
    message(ws, data) {
      const s = ws.data;
      if (s.link !== ws || s.closed) return;
      if (data === "park") {
        try {
          if (busy()) {
            ws.send("busy");
            return;
          }
        } catch {
          ws.send("busy");
          return;
        }
        s.link = undefined;
        s.detached = Date.now();
        ws.send("parked");
        ws.close(1000);
        return;
      }
      if (Predicate.isString(data) && !data.startsWith("0")) return dispose(s);
      if (s.socket.readyState !== 1 || s.socket.bufferedAmount > maxBytes * 2) return dispose(s);
      s.socket.send(Predicate.isString(data) ? data.slice(1) : data);
    },
    close(ws) {
      if (ws.data.link === ws) dispose(ws.data);
    },
  },
});
setInterval(() => {
  for (const s of sessions.values())
    if (s.detached && Date.now() - s.detached >= maxDetached) dispose(s);
}, 60_000);
