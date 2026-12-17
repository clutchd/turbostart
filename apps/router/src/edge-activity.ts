import type * as cf from "@cloudflare/workers-types";
import type { EdgeConnectionEvent, EdgeConnectionEventType } from "@turbostart/core";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const MAX_EVENTS_PER_HANDLE = 50;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const CfRequestMetadata = Schema.Struct({
  country: Schema.optional(Schema.NullOr(Schema.String)),
  city: Schema.optional(Schema.NullOr(Schema.String)),
  asn: Schema.optional(Schema.NullOr(Schema.Number)),
  asOrganization: Schema.optional(Schema.NullOr(Schema.String)),
});

function cleanText(value: string | null | undefined, maxLength: number): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = value
    .replaceAll(/[\p{Cc}\p{Cf}]/gu, "")
    .trim()
    .slice(0, maxLength);
  return cleaned || null;
}

export function classifyEdgeConnectionEvent(
  pathname: string,
  method: string,
  status: number,
): EdgeConnectionEventType | null {
  if (status === 101 && pathname === "/ws") return "ws_connect";
  if (method.toUpperCase() !== "POST" || status < 200 || status >= 300) return null;
  if (pathname === "/api/auth/browser-session") return "browser_pair";
  if (pathname === "/oauth/token") return "token_exchange";
  return null;
}

export function summarizeUserAgent(raw: string | null): string | null {
  const ua = cleanText(raw, 256);
  if (!ua) return null;
  const lower = ua.toLowerCase();

  let os: string | null = null;
  if (/iphone|ipad|ipod/.test(lower)) os = "iOS";
  else if (/android/.test(lower)) os = "Android";
  else if (/mac os x|macintosh/.test(lower)) os = "macOS";
  else if (/windows nt/.test(lower)) os = "Windows";
  else if (/linux/.test(lower)) os = "Linux";

  let client: string | null = null;
  if (/electron\/|t3code(?:beta)?\//.test(lower) && /mozilla/.test(lower)) client = "T3 desktop";
  else if (/t3code|t3 code|cfnetwork|darwin/.test(lower) && !/mozilla/.test(lower))
    client = "T3 Code";
  else if (/edg\//.test(lower)) client = "Edge";
  else if (/firefox\//.test(lower)) client = "Firefox";
  else if (/chrome\/|crios\//.test(lower)) client = "Chrome";
  else if (/safari\//.test(lower)) client = "Safari";
  else if (/curl\//.test(lower)) client = "curl";

  if (client && os) return `${client} on ${os}`;
  return client ?? os ?? null;
}

export function extractEdgeMetadata(request: Request) {
  const rawIp = request.headers.get("cf-connecting-ip")?.trim() ?? "";
  const clientIp = /^[\da-fA-F.:]{2,45}$/.test(rawIp) ? rawIp : null;
  const cfOption =
    "cf" in request ? Schema.decodeUnknownOption(CfRequestMetadata)(request.cf) : Option.none();
  const cfMeta = Option.isSome(cfOption) ? cfOption.value : undefined;
  const country = cleanText(cfMeta?.country, 8);
  const city = cleanText(cfMeta?.city, 64);
  const asn =
    cfMeta?.asn !== undefined &&
    cfMeta.asn !== null &&
    Number.isInteger(cfMeta.asn) &&
    cfMeta.asn > 0
      ? cfMeta.asn
      : null;
  const asOrganization = cleanText(cfMeta?.asOrganization, 80);
  const clientSummary = summarizeUserAgent(request.headers.get("user-agent"));
  return { clientIp, country, city, asn, asOrganization, clientSummary };
}

export async function recordEdgeConnectionEvent(
  db: cf.D1Database,
  handle: string,
  request: Request,
  eventType: EdgeConnectionEventType,
  now = new Date(),
): Promise<void> {
  const meta = extractEdgeMetadata(request);
  const createdAt = now.toISOString();
  const cutoff = new Date(now.getTime() - RETENTION_MS).toISOString();

  await db.batch([
    db
      .prepare(
        `INSERT INTO connection_events
          (id, instance_handle, event_type, client_ip, country, city, asn, as_organization, client_summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        crypto.randomUUID(),
        handle,
        eventType,
        meta.clientIp,
        meta.country,
        meta.city,
        meta.asn,
        meta.asOrganization,
        meta.clientSummary,
        createdAt,
      ),
    db
      .prepare(
        `DELETE FROM connection_events
         WHERE instance_handle = ?
           AND (created_at < ? OR id NOT IN (
             SELECT id FROM connection_events
             WHERE instance_handle = ?
             ORDER BY created_at DESC
             LIMIT ?
           ))`,
      )
      .bind(handle, cutoff, handle, MAX_EVENTS_PER_HANDLE),
  ]);
}

interface ConnectionEventRow {
  readonly id: string;
  readonly event_type: EdgeConnectionEventType;
  readonly client_ip: string | null;
  readonly country: string | null;
  readonly city: string | null;
  readonly asn: number | null;
  readonly as_organization: string | null;
  readonly client_summary: string | null;
  readonly created_at: string;
}

export async function listRecentEdgeConnections(
  db: cf.D1Database,
  handle: string,
  limit = 20,
): Promise<EdgeConnectionEvent[]> {
  try {
    const { results } = await db
      .prepare(
        `SELECT id, event_type, client_ip, country, city, asn, as_organization, client_summary, created_at
         FROM connection_events
         WHERE instance_handle = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .bind(handle, limit)
      .all<ConnectionEventRow>();
    return (results ?? []).map((row) => ({
      id: row.id,
      eventType: row.event_type,
      clientIp: row.client_ip,
      country: row.country,
      city: row.city,
      asn: row.asn,
      asOrganization: row.as_organization,
      clientSummary: row.client_summary,
      createdAt: row.created_at,
    }));
  } catch {
    // Gracefully return empty if the migration has not been applied yet.
    return [];
  }
}

export async function clearEdgeConnectionEvents(db: cf.D1Database, handle: string): Promise<void> {
  try {
    await db.prepare("DELETE FROM connection_events WHERE instance_handle = ?").bind(handle).run();
  } catch {
    // Ignore if the migration has not been applied yet.
  }
}
