import type { KVNamespace } from "@cloudflare/workers-types";
import {
  routeKeyForHandle,
  standbyKeyForSprite,
  type StandbyRelayRecord,
  type TenantRouteRecord,
} from "@turbostart/core";
import { fleetRollouts, fleetTargets, instances, organizations } from "@turbostart/core/schema";
import { and, asc, eq, exists, inArray, lt, lte, ne, notExists, or, sql } from "drizzle-orm";
import type { Database } from "./database.ts";
import { isPublicDemoHandle } from "./routing.ts";
import { releaseDigest, releases, updateInstance, type UpdateResult } from "./server-updates.ts";
import type { Sprites2Client } from "./sprites2-worker.ts";
import { isValidRelayHost } from "./standby.ts";

interface Target {
  instance: string;
  org: string;
  handle: string;
  sprite: string;
}
interface Fleet {
  db: Database;
  kv: Pick<KVNamespace, "get" | "put">;
  sprites: Pick<
    Sprites2Client,
    "listSprites" | "exec" | "restartService" | "createCheckpoint" | "configureSleep"
  > &
    Partial<Pick<Sprites2Client, "configureStandby">>;
  production: boolean;
  tenantDomain: string;
}

async function checkTarget({ db, kv, production }: Fleet, target: Target) {
  const { handle, sprite, instance, org } = target;
  if (
    isPublicDemoHandle(handle) ||
    sprite === "ts-studio" ||
    sprite.startsWith("ts-golden-") ||
    !sprite.startsWith("ts-") ||
    sprite.startsWith("ts-canary-") === production
  )
    return false;
  const [route, row] = await Promise.all([
    kv.get<TenantRouteRecord>(routeKeyForHandle(handle), "json"),
    db
      .select({ slug: organizations.slug })
      .from(instances)
      .innerJoin(organizations, eq(organizations.id, instances.orgId))
      .where(
        and(
          eq(instances.id, instance),
          eq(instances.orgId, org),
          eq(instances.handle, handle),
          eq(instances.spriteName, sprite),
          inArray(instances.status, ["running", "sleeping"]),
          eq(instances.provider, "fly-sprite-v2"),
        ),
      )
      .limit(1)
      .get(),
  ]);
  return (
    !!row &&
    route?.handle === handle &&
    route.spriteName === sprite &&
    route.orgSlug === row.slug &&
    !route.publicDemo &&
    route.status === "active"
  );
}

async function pause(db: Database, id: string, reason: string) {
  await db
    .update(fleetRollouts)
    .set({ state: "paused", reason, updatedAt: sql`UNIXEPOCH()` })
    .where(and(eq(fleetRollouts.id, id), eq(fleetRollouts.state, "running")))
    .run();
}

// The scheduler claims one server at a time. An expired claim needs operator review,
// since a lost response can mean the VM updated successfully.
export async function runFleetBatch(fleet: Fleet) {
  const { db, sprites } = fleet;
  const started = Date.now();
  const run = await db
    .update(fleetRollouts)
    .set({ nextBatchAt: sql<number>`UNIXEPOCH() + 90` })
    .where(
      and(
        // Match the fleet_one_open partial index predicate so idle ticks never scan historical rollouts.
        inArray(fleetRollouts.state, ["staging", "running", "paused"]).inlineParams(),
        eq(fleetRollouts.state, "running"),
        lte(fleetRollouts.nextBatchAt, sql`UNIXEPOCH()`),
      ),
    )
    .returning({
      id: fleetRollouts.id,
      release: fleetRollouts.release,
      digest: fleetRollouts.digest,
      pilot: fleetRollouts.pilot,
      wake: fleetRollouts.wake,
    })
    .get();
  if (!run) return;
  const release = releases.find((r) => r.id === run.release);
  if (!release || (await releaseDigest(release)) !== run.digest) {
    await pause(db, run.id, "The deployed patch differs from the approved patch.");
    return;
  }
  const stale = await db
    .update(fleetTargets)
    .set({ state: "failed", reason: "Interrupted. Check the server before retrying." })
    .where(
      and(
        eq(fleetTargets.rollout, run.id),
        eq(fleetTargets.state, "working"),
        lt(fleetTargets.updatedAt, sql<number>`UNIXEPOCH() - 1200`),
      ),
    )
    .run();
  if (
    stale.meta.changes ||
    (await db
      .select({ one: sql`1` })
      .from(fleetTargets)
      .where(and(eq(fleetTargets.rollout, run.id), eq(fleetTargets.state, "failed")))
      .limit(1)
      .get())
  ) {
    await pause(db, run.id, "Review the failed server before resuming.");
    return;
  }
  const pilot = await db
    .select({ state: fleetTargets.state })
    .from(fleetTargets)
    .where(and(eq(fleetTargets.rollout, run.id), eq(fleetTargets.handle, run.pilot)))
    .limit(1)
    .get();
  if (!pilot) return pause(db, run.id, "Missing pilot server.");
  const targets = await db
    .select({
      instance: fleetTargets.instance,
      org: fleetTargets.org,
      handle: fleetTargets.handle,
      sprite: fleetTargets.sprite,
    })
    .from(fleetTargets)
    .where(
      and(
        eq(fleetTargets.rollout, run.id),
        or(
          eq(fleetTargets.state, "queued"),
          and(
            inArray(fleetTargets.state, ["busy", "sleeping"]),
            lte(fleetTargets.updatedAt, sql<number>`UNIXEPOCH() - 90`),
          ),
        ),
        or(sql`${pilot.state === "verified" ? 1 : 0} = 1`, eq(fleetTargets.handle, run.pilot)),
      ),
    )
    .orderBy(asc(fleetTargets.updatedAt), asc(fleetTargets.handle))
    .limit(5)
    .all();
  const inventory = targets.length
    ? new Map((await sprites.listSprites()).map((vm) => [vm.name, vm.status]))
    : new Map<string, string>();
  for (const target of targets) {
    if (Date.now() - started > 120_000) break;
    const { instance, sprite, org } = target;
    const claimed = await db
      .update(fleetTargets)
      .set({
        state: "working",
        updatedAt: sql`UNIXEPOCH()`,
        attempts: sql<number>`${fleetTargets.attempts} + 1`,
      })
      .where(
        and(
          eq(fleetTargets.rollout, run.id),
          eq(fleetTargets.instance, instance),
          inArray(fleetTargets.state, ["queued", "sleeping", "busy"]),
          exists(
            db
              .select({ one: sql`1` })
              .from(fleetRollouts)
              .where(and(eq(fleetRollouts.id, run.id), eq(fleetRollouts.state, "running"))),
          ),
          notExists(
            db
              .select({ one: sql`1` })
              .from(fleetTargets)
              .where(
                and(
                  eq(fleetTargets.rollout, run.id),
                  inArray(fleetTargets.state, ["working", "failed"]),
                ),
              ),
          ),
        ),
      )
      .run();
    if (!claimed.meta.changes) return;
    let outcome: UpdateResult | { status: "sleeping"; reason: string };
    try {
      if (!inventory.has(sprite) || !(await checkTarget(fleet, target))) {
        outcome = {
          status: "failed",
          reason: "Check server ownership, route and machine identity.",
        };
      } else if (!run.wake && inventory.get(sprite) !== "running") {
        outcome = { status: "sleeping", reason: "Waiting for the next wake." };
      } else {
        outcome = await updateInstance(
          db,
          sprites,
          { id: instance, org_id: org, sprite_name: sprite },
          release,
          run.id,
          {
            handle: target.handle,
            domain: fleet.tenantDomain,
            verifyRegistration: release.kind === "standby" ? fleet.production : true,
          },
        );
        if (outcome.status === "verified" && outcome.relayHost) {
          if (!isValidRelayHost(outcome.relayHost, sprite)) {
            outcome = { status: "failed", reason: "Could not save standby route." };
          } else {
            // Store standby metadata under its own sprite-scoped key so rollouts never race billing updates on route:<handle>.
            const standbyRecord: StandbyRelayRecord = {
              spriteName: sprite,
              relayHost: outcome.relayHost,
              updatedAt: new Date().toISOString(),
            };
            await fleet.kv.put(standbyKeyForSprite(sprite), JSON.stringify(standbyRecord));
          }
        }
      }
    } catch {
      outcome = { status: "failed", reason: "Server check failed." };
    }
    await db
      .update(fleetTargets)
      .set({
        state: outcome.status,
        reason: outcome.status === "verified" ? null : outcome.reason,
        version: outcome.status === "verified" ? outcome.version : null,
        updatedAt: sql`UNIXEPOCH()`,
      })
      .where(
        and(
          eq(fleetTargets.rollout, run.id),
          eq(fleetTargets.instance, instance),
          eq(fleetTargets.state, "working"),
        ),
      )
      .run();
    if (outcome.status === "failed") return pause(db, run.id, outcome.reason);
  }
  await db
    .update(fleetRollouts)
    .set({ state: "complete", updatedAt: sql`UNIXEPOCH()` })
    .where(
      and(
        eq(fleetRollouts.id, run.id),
        eq(fleetRollouts.state, "running"),
        notExists(
          db
            .select({ one: sql`1` })
            .from(fleetTargets)
            .where(and(eq(fleetTargets.rollout, run.id), ne(fleetTargets.state, "verified"))),
        ),
      ),
    )
    .run();
}
