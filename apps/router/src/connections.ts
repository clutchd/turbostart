import type { D1Database } from "@cloudflare/workers-types";
import {
  ConnectionTarget,
  ConnectionSnapshot,
  type ServerConnections,
  type ConnectionOrigin,
} from "@turbostart/core";
import * as Schema from "effect/Schema";
import { T3_SERVICE_PORT } from "./blueprint.ts";
import type { ActiveSpritesClient } from "./onboarding.ts";

export const ConnectionsRequest = Schema.Struct({
  serverId: Schema.String,
  wake: Schema.Boolean,
  revoke: Schema.optionalKey(ConnectionTarget),
  revokeAll: Schema.optionalKey(
    Schema.Struct({
      expireSetup: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});

// Run on the Sprite. The CLI alone cannot see open sockets in the server process.
// Only metadata and opaque handles leave the machine, including on error.
const inspector = String.raw`
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { isIP } = require("node:net");
const auth = (...args) => execFileSync("t3", ["auth", ...args], {
  encoding: "utf8", timeout: 6000, stdio: ["ignore","pipe","pipe"]
});
const list = kind => JSON.parse(auth(kind, "list", "--json"));
const hash = id => createHash("sha256").update(id).digest("hex");
const host = "127.0.0.1:${T3_SERVICE_PORT}";

async function liveAccess() {
  if (typeof WebSocket === "undefined") throw Error();
  const reader = JSON.parse(auth("session", "issue", "--scope", "access:read",
    "--ttl", "30s", "--label", "Turbostart access check", "--json"));
  let ws, timer;
  try {
    const res = await fetch("http://" + host + "/api/auth/websocket-ticket/rpc", {
      method: "POST", headers: {authorization: "Bearer " + reader.token},
      signal: AbortSignal.timeout(3500), redirect: "error"
    });
    if (!res.ok) throw Error();
    const {ticket} = await res.json();
    const payload = await new Promise((resolve, reject) => {
      timer = setTimeout(reject, 3500);
      ws = new WebSocket("ws://" + host + "/ws?orchestrationProtocol=2&wsTicket=" + encodeURIComponent(ticket));
      ws.onerror = ws.onclose = reject;
      ws.onopen = () => ws.send(JSON.stringify({
        _tag:"Request",id:"1",tag:"subscribeAuthAccess",payload:{},headers:[]
      }));
      ws.onmessage = event => {
        try {
          const data = JSON.parse(event.data);
          if (data.requestId !== "1") return;
          const first = data.values?.[0];
          if (first?.type !== "snapshot") return reject();
          resolve(first.payload);
        } catch { reject(); }
      };
    });
    return {
      live: true, sessions: payload.clientSessions.filter(s => s.sessionId !== reader.sessionId),
      links: payload.pairingLinks, devices: payload.connectDevices
    };
  } finally {
    clearTimeout(timer);
    ws?.close();
    auth("session", "revoke", reader.sessionId);
  }
}

function revokeId(kind, value) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]+$/.test(value)) throw Error();
  const result = auth(kind === "device" ? "connect-device" : kind, "revoke", value);
  if (!result.includes("Revoked ")) throw Error();
}

function revoke(kind, target) {
  if (kind === "all") {
    let count = 0;
    for (const s of list("session")) {
      revokeId("session", s.sessionId);
      count++;
    }
    for (const p of list("pairing")) {
      revokeId("pairing", p.id);
      count++;
    }
    for (const d of list("connect-device").trusted) {
      revokeId("device", d.verificationCode);
      count++;
    }
    return count > 0 ? "revoked_all" : "gone";
  }
  let value;
  if (kind === "session") value = list("session").find(s => hash(s.sessionId) === target)?.sessionId;
  if (kind === "pairing") value = list("pairing").find(p => hash(p.id) === target)?.id;
  if (kind === "device") value = list("connect-device").trusted.find(d => hash(d.proofKeyThumbprint) === target)?.verificationCode;
  if (!value) return "gone";
  revokeId(kind, value);
  return "revoked";
}

const clean = s => s?.replace(/[\p{Cc}\p{Cf}]/gu,"").slice(0,120) || undefined;
const client = (c = {}) => ({
  label: clean(c.label), deviceType: clean(c.deviceType), os: clean(c.os), browser: clean(c.browser),
  ipAddress: isIP(c.ipAddress) ? c.ipAddress : undefined
});
const grant = g => ({createdAt: g.issuedAt ?? g.createdAt, expiresAt: g.expiresAt, permissions: g.permissions ?? g.scopes});

// T3 copies the link label to the session but omits the grant ID. Look up only
// consumed grant metadata, never credentials. Unknown schemas leave sessions unattributed.
function originatingGrants(sessions) {
  const grants = new Map();
  const tagged = sessions.filter(s => /^Turbostart dashboard · [a-f0-9]{16}$/.test(s.client?.label));
  if (!tagged.length) return grants;
  let db;
  try {
    const file = "/home/sprite/.t3/userdata/statev2.sqlite";
    db = typeof Bun === "undefined"
      ? new (require("node:sqlite").DatabaseSync)(file, {readOnly:true})
      : new (require("bun:sqlite").Database)(file, {readonly:true});
    const query = db.prepare("SELECT id, consumed_at FROM auth_pairing_links WHERE label=? LIMIT 2");
    for (const s of tagged) {
      const matches = query.all(s.client.label);
      if (matches.length !== 1 || !matches[0].consumed_at) continue;
      const delay = Date.parse(s.issuedAt ?? s.createdAt) - Date.parse(matches[0].consumed_at);
      if (delay >= 0 && delay <= 5000) grants.set(s.sessionId, hash(matches[0].id));
    }
  } catch {
    grants.clear();
  } finally {
    db?.close();
  }
  return grants;
}

async function run() {
  const [kind, target] = process.argv.slice(1);
  const revocation = kind === "all" ? revoke("all") : target ? revoke(kind, target) : null;
  const data = await liveAccess().catch(() => ({
    live: false, sessions: list("session"), links: list("pairing"), devices: list("connect-device").trusted
  }));
  const origins = originatingGrants(data.sessions);
  const sessions = data.sessions.map(s => ({
    ...grant(s), ...client(s.client), id: hash(s.sessionId), method: s.method,
    pairingFingerprint: origins.get(s.sessionId),
    connected: data.live ? s.connected : null, lastConnectedAt: s.lastConnectedAt
  }));
  const pairings = data.links.map(p => ({
    ...grant(p), id: hash(p.id), label: clean(p.label), approvalPending: !!p.connectDeviceRequest
  }));
  const devices = data.devices.map(d => ({
    ...client(d.client), id: hash(d.proofKeyThumbprint), approvedAt: d.approvedAt
  }));
  console.log(JSON.stringify({live:data.live, revocation, sessions, pairings, devices}));
}
run().catch(() => { process.exitCode = 1; });
`;

const launch = `export HOME=/home/sprite
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/share/mise/shims:/usr/local/bin:$PATH"
if command -v bun >/dev/null; then exec bun -e "$@"; else exec node -e "$@"; fi`;

const decode = Schema.decodeUnknownSync(ConnectionSnapshot);

export async function connectionOrigins(
  db: D1Database,
  instance: { id: string; org_id: string },
  snapshot: ServerConnections,
  viewer: { id: string; canSeeAll: boolean },
) {
  const links = new Map<string, string | null>();
  for (const p of snapshot.pairings) links.set(p.id, p.id);
  for (const s of snapshot.sessions) {
    const key = s.pairingFingerprint;
    if (key) links.set(key, links.has(key) ? null : s.id);
  }
  const sessions = new Set(snapshot.sessions.map((s) => s.id));
  const ids = [...links.keys(), ...sessions];
  const origins: Record<string, ConnectionOrigin> = {};
  if (!ids.length) return origins;
  const { results } = await db
    .prepare(
      `SELECT c.fingerprint,c.source,c.role,a.email,a.id
     FROM connection_origins c JOIN accounts a ON a.id=c.account_id
     WHERE c.instance_id=? AND c.org_id=? AND c.fingerprint IN (SELECT value FROM json_each(?))`,
    )
    .bind(instance.id, instance.org_id, JSON.stringify(ids))
    .all<{
      fingerprint: string;
      source: ConnectionOrigin["source"];
      role: ConnectionOrigin["role"];
      email: string;
      id: string;
    }>();
  for (const row of results) {
    const id = row.source === "link" ? links.get(row.fingerprint) : row.fingerprint;
    if (!id || (row.source === "confirmed" && !sessions.has(id))) continue;
    const self = row.id === viewer.id;
    origins[id] = {
      source: row.source,
      role: row.role,
      self,
      ...(self || viewer.canSeeAll ? { email: row.email } : {}),
    };
  }
  return origins;
}

export async function checkConnections(
  sprites: Pick<ActiveSpritesClient, "exec" | "getSprite">,
  name: string,
  { wake, revoke, revokeAll }: typeof ConnectionsRequest.Type,
): Promise<ServerConnections | null> {
  if (!wake && !revokeAll) {
    const sprite = await sprites.getSprite(name);
    if (!sprite) throw new Error("Server unavailable");
    if (sprite.status !== "running") return null;
  }
  const args = revokeAll ? ["all"] : revoke ? [revoke.kind, revoke.id] : [];
  const result = await sprites.exec({
    name,
    cmd: ["bash", "-c", launch, "connections", inspector, ...args],
  });
  if (result.exitCode !== 0) throw new Error("Access check failed");
  const snapshot = decode(JSON.parse(result.stdout));
  if (revokeAll) {
    if (
      !snapshot.revocation ||
      snapshot.sessions.length > 0 ||
      snapshot.pairings.length > 0 ||
      snapshot.devices.length > 0
    ) {
      throw new Error("Unconfirmed revocation");
    }
  } else if (revoke) {
    const rows =
      revoke.kind === "session"
        ? snapshot.sessions
        : revoke.kind === "pairing"
          ? snapshot.pairings
          : snapshot.devices;
    if (!snapshot.revocation || rows.some((row) => row.id === revoke.id))
      throw new Error("Unconfirmed revocation");
  }
  return { ...snapshot, checkedAt: new Date().toISOString() };
}

export async function revokeAllConnections(
  sprites: Pick<ActiveSpritesClient, "exec" | "getSprite">,
  name: string,
): Promise<ServerConnections | null> {
  return checkConnections(sprites, name, {
    serverId: name,
    wake: true,
    revokeAll: {},
  });
}
