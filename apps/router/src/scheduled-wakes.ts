import type { KVNamespace } from "@cloudflare/workers-types";
import { routeKeyForHandle, type TenantRouteRecord } from "@turbostart/core";
import {
  instances,
  onboardingSessions,
  organizations,
  scheduledWakes,
} from "@turbostart/core/schema";
import { and, asc, between, eq, exists, inArray, lt, lte, notExists, sql } from "drizzle-orm";
import { excluded, type Database } from "./database.ts";
import { recordAuditEvent } from "./operator-activity.ts";
import { isPublicDemoHandle } from "./routing.ts";
import type { Sprites2Client } from "./sprites2-worker.ts";

export const WAKE_PATH = "/api/hosting/next-wake";
const grace = 9 * 60;
const lead = 90;

interface WakeContext {
  db: Database;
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
    .insert(scheduledWakes)
    .select(
      context.db
        .select({
          instanceId: instances.id,
          spriteName: instances.spriteName,
          reportedAt: sql`${Number(at)}`.as("reported_at"),
          dueAt: sql`${Number(due) || null}`.as("due_at"),
          claimedUntil: sql`null`.as("claimed_until"),
        })
        .from(instances)
        .innerJoin(organizations, eq(organizations.id, instances.orgId))
        .where(
          and(
            eq(instances.handle, handle),
            eq(instances.spriteName, route.spriteName),
            eq(organizations.slug, route.orgSlug),
            eq(instances.provider, "fly-sprite-v2"),
            inArray(instances.status, ["running", "sleeping"]),
          ),
        ),
    )
    .onConflictDoUpdate({
      target: scheduledWakes.instanceId,
      set: {
        reportedAt: excluded(scheduledWakes.reportedAt),
        spriteName: excluded(scheduledWakes.spriteName),
        dueAt: excluded(scheduledWakes.dueAt),
        claimedUntil: null,
      },
      setWhere: lt(scheduledWakes.reportedAt, excluded(scheduledWakes.reportedAt)),
    })
    .run();
  return new Response(null, { status: saved.meta.changes ? 204 : 409 });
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
  const pending = await db
    .select({
      id: instances.id,
      handle: instances.handle,
      org: organizations.slug,
      sprite: scheduledWakes.spriteName,
      reported: scheduledWakes.reportedAt,
      due: scheduledWakes.dueAt,
    })
    .from(scheduledWakes)
    // CROSS JOIN pins SQLite's join order so it drives from scheduled_wakes_due instead of idx_instances_status.
    .crossJoin(instances)
    .innerJoin(organizations, eq(organizations.id, instances.orgId))
    .where(
      and(
        eq(instances.id, scheduledWakes.instanceId),
        eq(instances.spriteName, scheduledWakes.spriteName),
        between(scheduledWakes.dueAt, now - grace, now + lead),
        lte(sql`COALESCE(${scheduledWakes.claimedUntil}, 0)`, now),
        inArray(instances.status, ["running", "sleeping"]),
        eq(instances.provider, "fly-sprite-v2"),
        notExists(
          db
            .select({ one: sql`1` })
            .from(onboardingSessions)
            .where(
              and(
                eq(onboardingSessions.spriteName, scheduledWakes.spriteName),
                eq(onboardingSessions.status, "deleting"),
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(scheduledWakes.dueAt))
    .limit(100)
    .all();
  let failed = false;
  async function run() {
    for (let row = pending.shift(); row; row = pending.shift()) {
      const { id, handle, org, sprite, reported, due } = row;
      if (due === null) continue;
      try {
        const route = await privateRoute(context, handle);
        if (route?.orgSlug !== org || route.spriteName !== sprite) continue;
        const claim = await db
          .update(scheduledWakes)
          .set({ claimedUntil: now + 55 })
          .where(
            and(
              eq(scheduledWakes.instanceId, id),
              eq(scheduledWakes.reportedAt, reported),
              eq(scheduledWakes.dueAt, due),
              eq(scheduledWakes.spriteName, sprite),
              lte(sql`COALESCE(${scheduledWakes.claimedUntil}, 0)`, now),
              exists(
                db
                  .select({ one: sql`1` })
                  .from(instances)
                  .where(
                    and(
                      eq(instances.id, id),
                      eq(instances.spriteName, sprite),
                      inArray(instances.status, ["running", "sleeping"]),
                    ),
                  ),
              ),
            ),
          )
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
          .update(scheduledWakes)
          .set({ dueAt: null })
          .where(
            and(
              eq(scheduledWakes.instanceId, id),
              eq(scheduledWakes.reportedAt, reported),
              eq(scheduledWakes.dueAt, due),
            ),
          )
          .run();
      } catch {
        failed = true;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, pending.length) }, run));
  if (failed) throw Error("A scheduled server wake failed");
}
