import type { EdgeConnectionEvent, EdgeConnectionEventType } from "@turbostart/core";
import { connectionEvents } from "@turbostart/core/schema";
import { and, desc, eq, lt, notInArray, or } from "drizzle-orm";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Database } from "./database.ts";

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
  db: Database,
  handle: string,
  request: Request,
  eventType: EdgeConnectionEventType,
  now = new Date(),
): Promise<void> {
  const meta = extractEdgeMetadata(request);
  const createdAt = now.toISOString();
  const cutoff = new Date(now.getTime() - RETENTION_MS).toISOString();

  await db.batch([
    db.insert(connectionEvents).values({
      id: crypto.randomUUID(),
      instanceHandle: handle,
      eventType,
      clientIp: meta.clientIp,
      country: meta.country,
      city: meta.city,
      asn: meta.asn,
      asOrganization: meta.asOrganization,
      clientSummary: meta.clientSummary,
      createdAt,
    }),
    db
      .delete(connectionEvents)
      .where(
        and(
          eq(connectionEvents.instanceHandle, handle),
          or(
            lt(connectionEvents.createdAt, cutoff),
            notInArray(
              connectionEvents.id,
              db
                .select({ id: connectionEvents.id })
                .from(connectionEvents)
                .where(eq(connectionEvents.instanceHandle, handle))
                .orderBy(desc(connectionEvents.createdAt))
                .limit(MAX_EVENTS_PER_HANDLE),
            ),
          ),
        ),
      ),
  ]);
}

export async function listRecentEdgeConnections(
  db: Database,
  handle: string,
  limit = 20,
): Promise<EdgeConnectionEvent[]> {
  try {
    const results = await db
      .select({
        id: connectionEvents.id,
        event_type: connectionEvents.eventType,
        client_ip: connectionEvents.clientIp,
        country: connectionEvents.country,
        city: connectionEvents.city,
        asn: connectionEvents.asn,
        as_organization: connectionEvents.asOrganization,
        client_summary: connectionEvents.clientSummary,
        created_at: connectionEvents.createdAt,
      })
      .from(connectionEvents)
      .where(eq(connectionEvents.instanceHandle, handle))
      .orderBy(desc(connectionEvents.createdAt))
      .limit(limit)
      .all();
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

export async function clearEdgeConnectionEvents(db: Database, handle: string): Promise<void> {
  try {
    await db.delete(connectionEvents).where(eq(connectionEvents.instanceHandle, handle)).run();
  } catch {
    // Ignore if the migration has not been applied yet.
  }
}
