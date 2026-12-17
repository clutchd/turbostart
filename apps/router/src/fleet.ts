import type { D1Database, KVNamespace } from "@cloudflare/workers-types";
import { routeKeyForHandle, type TenantRouteRecord } from "@turbostart/core";
import { isPublicDemoHandle } from "./routing.ts";
import { releaseDigest, releases, updateInstance, type UpdateResult } from "./server-updates.ts";
import type { Sprites2Client } from "./sprites2-worker.ts";

interface Rollout {
  id: string;
  release: string;
  digest: string;
  pilot: string;
  wake: number;
}
interface Target {
  instance: string;
  org: string;
  handle: string;
  sprite: string;
}
interface Fleet {
  db: D1Database;
  kv: Pick<KVNamespace, "get">;
  sprites: Pick<
    Sprites2Client,
    "listSprites" | "exec" | "restartService" | "createCheckpoint" | "configureSleep"
  >;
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
      .prepare(`SELECT o.slug FROM instances i JOIN organizations o ON o.id=i.org_id
        WHERE i.id=? AND i.org_id=? AND i.handle=? AND i.sprite_name=?
        AND i.status IN ('running','sleeping') AND i.provider='fly-sprite-v2'`)
      .bind(instance, org, handle, sprite)
      .first<{ slug: string }>(),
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

async function pause(db: D1Database, id: string, reason: string) {
  await db
    .prepare(`UPDATE fleet_rollouts SET state='paused',reason=?,updated_at=unixepoch()
    WHERE id=? AND state='running'`)
    .bind(reason, id)
    .run();
}

// The scheduler claims one server at a time. An expired claim needs operator review,
// since a lost response can mean the VM updated successfully.
export async function runFleetBatch(fleet: Fleet) {
  const { db, sprites } = fleet;
  const started = Date.now();
  const run = await db
    .prepare(`UPDATE fleet_rollouts SET next_batch_at=unixepoch()+90
    WHERE state='running' AND next_batch_at<=unixepoch() RETURNING id,release,digest,pilot,wake`)
    .first<Rollout>();
  if (!run) return;
  const release = releases.find((r) => r.id === run.release);
  if (!release || (await releaseDigest(release)) !== run.digest) {
    await pause(db, run.id, "The deployed patch differs from the approved patch.");
    return;
  }
  const stale = await db
    .prepare(`UPDATE fleet_targets SET state='failed',reason='Interrupted. Check the server before retrying.'
    WHERE rollout=? AND state='working' AND updated_at<unixepoch()-1200`)
    .bind(run.id)
    .run();
  if (
    stale.meta.changes ||
    (await db
      .prepare("SELECT 1 FROM fleet_targets WHERE rollout=? AND state='failed'")
      .bind(run.id)
      .first())
  ) {
    await pause(db, run.id, "Review the failed server before resuming.");
    return;
  }
  const pilot = await db
    .prepare("SELECT state FROM fleet_targets WHERE rollout=? AND handle=?")
    .bind(run.id, run.pilot)
    .first<{ state: string }>();
  if (!pilot) return pause(db, run.id, "Missing pilot server.");
  const targets = await db
    .prepare(`SELECT instance,org,handle,sprite FROM fleet_targets WHERE rollout=?
      AND (state='queued' OR (state IN ('busy','sleeping') AND updated_at<=unixepoch()-90))
      AND (?=1 OR handle=?) ORDER BY updated_at,handle LIMIT 5`)
    .bind(run.id, pilot.state === "verified" ? 1 : 0, run.pilot)
    .all<Target>();
  const inventory = targets.results.length
    ? new Map((await sprites.listSprites()).map((vm) => [vm.name, vm.status]))
    : new Map<string, string>();
  for (const target of targets.results) {
    if (Date.now() - started > 120_000) break;
    const { instance, sprite, org } = target;
    const claimed = await db
      .prepare(`UPDATE fleet_targets SET state='working',updated_at=unixepoch(),attempts=attempts+1
      WHERE rollout=?1 AND instance=?2 AND state IN ('queued','sleeping','busy')
        AND EXISTS (SELECT 1 FROM fleet_rollouts WHERE id=?1 AND state='running')
        AND NOT EXISTS (SELECT 1 FROM fleet_targets WHERE rollout=?1 AND state IN ('working','failed'))`)
      .bind(run.id, instance)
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
          { handle: target.handle, domain: fleet.tenantDomain },
        );
      }
    } catch {
      outcome = { status: "failed", reason: "Server check failed." };
    }
    await db
      .prepare(`UPDATE fleet_targets SET state=?,reason=?,version=?,updated_at=unixepoch()
      WHERE rollout=? AND instance=? AND state='working'`)
      .bind(
        outcome.status,
        outcome.status === "verified" ? null : outcome.reason,
        outcome.status === "verified" ? outcome.version : null,
        run.id,
        instance,
      )
      .run();
    if (outcome.status === "failed") return pause(db, run.id, outcome.reason);
  }
  await db
    .prepare(`UPDATE fleet_rollouts SET state='complete',updated_at=unixepoch()
    WHERE id=?1 AND state='running' AND NOT EXISTS (SELECT 1 FROM fleet_targets WHERE rollout=?1 AND state!='verified')`)
    .bind(run.id)
    .run();
}
