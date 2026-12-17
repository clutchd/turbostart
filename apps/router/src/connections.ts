import {
  ConnectionTarget,
  ConnectionSnapshot,
  type ServerConnections,
  type ConnectionOrigin,
} from "@turbostart/core";
import { accounts, connectionOrigins as originTable } from "@turbostart/core/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import type { Database } from "./database.ts";
import type { ActiveSpritesClient } from "./onboarding.ts";
import { T3_LOCAL_RPC } from "./t3-local-rpc.ts";
import { pairingLookup } from "./t3-metadata.ts";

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
${T3_LOCAL_RPC}
const { createHash } = require("node:crypto");
const { isIP } = require("node:net");
const list = kind => JSON.parse(auth(kind, "list", "--json"));
const hash = id => createHash("sha256").update(id).digest("hex");

async function liveAccess() {
  const {result, sessionId} = await localRpc("subscribeAuthAccess", {}, "access:read", "30s", "Turbostart access check", 3500);
  return {
    live: true, sessions: result.clientSessions.filter(s => s.sessionId !== sessionId),
    links: result.pairingLinks, devices: result.connectDevices
  };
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
    const query = db.prepare(${JSON.stringify(pairingLookup)});
    for (const s of tagged) {
      const matches = query.all(s.client.label, 2);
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
  db: Database,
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
  const results = await db
    .select({
      fingerprint: originTable.fingerprint,
      source: originTable.source,
      role: originTable.role,
      email: accounts.email,
      id: accounts.id,
    })
    .from(originTable)
    .innerJoin(accounts, eq(accounts.id, originTable.accountId))
    .where(
      and(
        eq(originTable.instanceId, instance.id),
        eq(originTable.orgId, instance.org_id),
        inArray(
          originTable.fingerprint,
          db.select({ value: sql<string>`value` }).from(sql`json_each(${JSON.stringify(ids)})`),
        ),
      ),
    )
    .all();
  for (const row of results) {
    const id = row.source === "link" ? links.get(row.fingerprint) : row.fingerprint;
    if (!id || (row.source === "confirmed" && !sessions.has(id))) continue;
    const self = row.id === viewer.id;
    const origin = {
      source: row.source,
      role: row.role,
      self,
    };
    origins[id] = self || viewer.canSeeAll ? { ...origin, email: row.email } : origin;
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
    const rows = Match.value(revoke.kind).pipe(
      Match.when("session", () => snapshot.sessions),
      Match.when("pairing", () => snapshot.pairings),
      Match.when("device", () => snapshot.devices),
      Match.exhaustive,
    );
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
