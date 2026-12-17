import type { D1Database, KVNamespace } from "@cloudflare/workers-types";
import { routeKeyForHandle, type TenantRouteRecord } from "@turbostart/core";
import { recordAuditEvent } from "./operator-activity.ts";
import { isPublicDemoHandle } from "./routing.ts";
import type { Sprites2Client } from "./sprites2-worker.ts";

export const WAKE_PATH = "/api/hosting/next-wake";
const grace = 9 * 60;
const lead = 90;

interface WakeContext {
  db: D1Database;
  kv: Pick<KVNamespace, "get">;
  production: boolean;
}

async function privateRoute({ kv, production }: WakeContext, handle: string) {
  if (isPublicDemoHandle(handle)) return;
  const route = await kv.get<TenantRouteRecord>(routeKeyForHandle(handle), "json");
  if (
    !route?.originSecret ||
    route.handle !== handle ||
    route.publicDemo ||
    route.status !== "active"
  )
    return;
  const name = route.spriteName;
  if (
    !name.startsWith("ts-") ||
    name === "ts-studio" ||
    name.startsWith("ts-golden-") ||
    name.startsWith("ts-canary-") === production
  )
    return;
  return route;
}

// Only the machine possessing this route's secret can replace its own deadline.
// Authenticate the operation too, so this signature cannot serve as an origin credential.
export async function registerWake(
  request: Request,
  context: WakeContext,
  now = Math.floor(Date.now() / 1000),
) {
  const deny = () => new Response(null, { status: 404 });
  const fields = request.headers
    .get("x-turbostart-wake")
    ?.match(/^([a-z0-9-]{1,63}) (\d{10}) (0|\d{10,11}) ([a-f0-9]{64})$/);
  if (request.method !== "POST" || !fields) return deny();
  const [, handle, at, due, signature] = fields;
  if (!handle || !signature || Math.abs(Number(at) - now) > 120) return deny();
  const route = await privateRoute(context, handle);
  if (!route?.originSecret) return deny();
  const bytes = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    bytes.encode(route.originSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const mac = Uint8Array.from(signature.match(/../g) ?? [], (hex) => parseInt(hex, 16));
  if (
    !(await crypto.subtle.verify("HMAC", key, mac, bytes.encode(`wake-v1 ${handle} ${at} ${due}`)))
  )
    return deny();
  const saved = await context.db
    .prepare(`INSERT INTO scheduled_wakes(instance_id,sprite_name,reported_at,due_at)
    SELECT i.id,i.sprite_name,?,? FROM instances i JOIN organizations o ON o.id=i.org_id
    WHERE i.handle=? AND i.sprite_name=? AND o.slug=? AND i.provider='fly-sprite-v2'
    AND i.status IN ('running','sleeping')
    ON CONFLICT(instance_id) DO UPDATE SET reported_at=excluded.reported_at,
      sprite_name=excluded.sprite_name, due_at=excluded.due_at, claimed_until=NULL
    WHERE scheduled_wakes.reported_at < excluded.reported_at`)
    .bind(Number(at), Number(due) || null, handle, route.spriteName, route.orgSlug)
    .run();
  return new Response(null, { status: saved.meta.changes ? 204 : 409 });
}

interface Wake {
  id: string;
  handle: string;
  org: string;
  sprite: string;
  reported: number;
  due: number;
}

// A delayed tick may wake T3 within its own grace period. T3 alone runs the task,
// handles missed occurrences and advances the schedule.
export async function wakeScheduledServers(
  context: WakeContext & {
    sprites: Pick<Sprites2Client, "startSprite">;
    onWake?: (route: TenantRouteRecord) => Promise<void>;
  },
  now = Math.floor(Date.now() / 1000),
) {
  const { db, sprites } = context;
  const { results } = await db
    .prepare(`SELECT i.id, i.handle, o.slug AS org, w.sprite_name AS sprite,
        w.reported_at AS reported, w.due_at AS due FROM scheduled_wakes w
      JOIN instances i ON i.id=w.instance_id AND i.sprite_name=w.sprite_name
      JOIN organizations o ON o.id=i.org_id
      WHERE w.due_at BETWEEN ? AND ? AND IFNULL(w.claimed_until,0)<=?
        AND i.status IN ('running','sleeping') AND i.provider='fly-sprite-v2'
        AND NOT EXISTS(SELECT 1 FROM onboarding_sessions s WHERE s.sprite_name=w.sprite_name AND s.status='deleting')
      ORDER BY w.due_at LIMIT 100`)
    .bind(now - grace, now + lead, now)
    .all<Wake>();
  let failed = false;
  const pending = [...results];
  async function run() {
    for (let row = pending.shift(); row; row = pending.shift()) {
      const { id, handle, org, sprite, reported, due } = row;
      try {
        const route = await privateRoute(context, handle);
        if (route?.orgSlug !== org || route.spriteName !== sprite) continue;
        const claim = await db
          .prepare(`UPDATE scheduled_wakes SET claimed_until=?
          WHERE instance_id=? AND reported_at=? AND due_at=? AND sprite_name=? AND IFNULL(claimed_until,0)<=?
          AND EXISTS(SELECT 1 FROM instances WHERE id=? AND sprite_name=? AND status IN ('running','sleeping'))`)
          .bind(now + 55, id, reported, due, sprite, now, id, sprite)
          .run();
        if (!claim.meta.changes) continue;
        const started = Date.now();
        try {
          await sprites.startSprite(sprite);
        } catch {
          await recordAuditEvent(
            db,
            handle,
            "wake",
            503,
            Date.now() - started,
            "Scheduled wake failed. Retrying while the task is due.",
          );
          failed = true;
          continue;
        }
        await context.onWake?.(route);
        await recordAuditEvent(
          db,
          handle,
          "wake",
          200,
          Date.now() - started,
          "Confirmed server running for scheduled work.",
        );
        await db
          .prepare(
            "UPDATE scheduled_wakes SET due_at=NULL WHERE instance_id=? AND reported_at=? AND due_at=?",
          )
          .bind(id, reported, due)
          .run();
      } catch {
        failed = true;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, pending.length) }, run));
  if (failed) throw Error("A scheduled server wake failed");
}
