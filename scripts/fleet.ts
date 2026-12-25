import { parseArgs } from "node:util";
import { MAX_STANDBY_SPRITE_NAME_LENGTH } from "@turbostart/core";
import { databaseFields } from "@turbostart/core/fields";
import { fleetRollouts, fleetTargets, instances } from "@turbostart/core/schema";
import { and, desc, eq, exists, inArray, ne, not, notExists, sql, like } from "drizzle-orm";
import * as Match from "effect/Match";
import { sha256Hex } from "../apps/router/src/auth.ts";
import { releaseDigest, releases } from "../apps/router/src/server-updates.ts";
import { remoteDatabase, resolveCfEnv } from "../packages/provisioner/src/ops.ts";

const usage = `bun run fleet plan   --stage canary|prod --release <patch> --pilot <handle> [--wake]
bun run fleet start  <same options> --approve <plan hash>
bun run fleet status --stage canary|prod [--id <rollout>]
bun run fleet pause|resume|cancel --stage canary|prod --id <rollout>

Available patches: ${releases.map((r) => r.id).join(", ")}
Only --wake permits maintenance to wake idle machines. Production requires a completed Canary run of the same patch.`;

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    release: { type: "string" },
    pilot: { type: "string" },
    stage: { type: "string" },
    approve: { type: "string" },
    id: { type: "string" },
    wake: { type: "boolean" },
    help: { type: "boolean" },
  },
});
const [command] = positionals;
if (!command || values.help) {
  console.log(usage);
  process.exit(0);
}
if (positionals.length !== 1 || (values.stage !== "prod" && values.stage !== "canary"))
  throw new Error(usage);
const stage = values.stage;
const db = await remoteDatabase(resolveCfEnv(stage));

async function schedule() {
  const { pilot, release: id } = values;
  const release = releases.find((r) => r.id === id);
  if (!release || !pilot) throw new Error(usage);
  const digest = await releaseDigest(release);
  const eligible = and(
    eq(instances.provider, "fly-sprite-v2"),
    inArray(instances.status, ["running", "sleeping"]),
    ne(instances.handle, "studio"),
    ne(instances.spriteName, "ts-studio"),
    not(like(instances.spriteName, "ts-golden-%")),
    ...(release.kind === "standby"
      ? [sql`length(${instances.spriteName}) <= ${MAX_STANDBY_SPRITE_NAME_LENGTH}`]
      : []),
  );
  const [targets, excluded] = await Promise.all([
    db
      .select({
        instance: instances.id,
        org: instances.orgId,
        handle: instances.handle,
        sprite: instances.spriteName,
        version: instances.t3Version,
      })
      .from(instances)
      .where(eligible)
      .orderBy(instances.handle),
    db
      .select({
        handle: instances.handle,
        sprite: instances.spriteName,
        provider: instances.provider,
        status: instances.status,
      })
      .from(instances)
      .where(and(ne(instances.status, "deleted"), not(eligible!)))
      .orderBy(instances.handle),
  ]);
  if (!targets.some((t) => t.handle === pilot))
    throw new Error("Choose a registered private pilot server.");
  const wake = Boolean(values.wake);
  const hash = (
    await sha256Hex(JSON.stringify([stage, digest, pilot, wake, targets, excluded]))
  ).slice(0, 20);
  const plan = {
    stage,
    release: id,
    digest,
    pilot,
    wake,
    targets: targets.map(({ handle, version }) => ({ handle, version })),
    excluded,
  };
  if (command === "plan") return { ...plan, approve: hash };
  if (values.approve !== hash)
    throw new Error("Plan changed or approval missing. Run fleet plan again.");
  if (stage === "prod") {
    const canary = await remoteDatabase(resolveCfEnv("canary"));
    const verified = canary.select({ id: fleetTargets.instance }).from(fleetTargets);
    const passed = await canary
      .select({ id: fleetRollouts.id })
      .from(fleetRollouts)
      .where(
        and(
          eq(fleetRollouts.state, "complete"),
          eq(fleetRollouts.digest, digest),
          exists(
            verified.where(
              and(eq(fleetTargets.rollout, fleetRollouts.id), eq(fleetTargets.state, "verified")),
            ),
          ),
          notExists(
            canary
              .select({ id: fleetTargets.instance })
              .from(fleetTargets)
              .where(
                and(eq(fleetTargets.rollout, fleetRollouts.id), ne(fleetTargets.state, "verified")),
              ),
          ),
        ),
      )
      .limit(1)
      .get();
    if (!passed) throw new Error("Verify this exact release in Canary before promoting it.");
  }
  const run = crypto.randomUUID();
  // Staging keeps partial or interrupted writes invisible to the worker.
  await db
    .insert(fleetRollouts)
    .values({ id: run, release: release.id, digest, pilot, wake: Number(wake), state: "staging" });
  const staging = and(eq(fleetRollouts.id, run), eq(fleetRollouts.state, "staging"));
  try {
    // Keep one bounded parameter count even for hundreds of machines.
    await db.insert(fleetTargets).select(
      db
        .select({
          rollout: sql`${run}`.as("rollout"),
          instance: sql`json_extract(value,'$.instance')`.as("instance"),
          org: sql`json_extract(value,'$.org')`.as("org"),
          handle: sql`json_extract(value,'$.handle')`.as("handle"),
          sprite: sql`json_extract(value,'$.sprite')`.as("sprite"),
          state: sql`'queued'`.as("state"),
          attempts: sql`0`.as("attempts"),
          checkpoint: sql`null`.as("checkpoint"),
          version: sql`null`.as("version"),
          reason: sql`null`.as("reason"),
          updatedAt: sql`unixepoch()`.as("updated_at"),
        })
        .from(sql`json_each(${JSON.stringify(targets)})`),
    );
    const started = await db
      .update(fleetRollouts)
      .set({ state: "running", updatedAt: sql`unixepoch()` })
      .where(
        and(staging, eq(db.$count(fleetTargets, eq(fleetTargets.rollout, run)), targets.length)),
      )
      .returning({ id: fleetRollouts.id })
      .get();
    if (!started) throw new Error("Could not verify the target count.");
  } catch (error) {
    await db.update(fleetRollouts).set({ state: "cancelled" }).where(staging);
    throw error;
  }
  return { id: run, ...plan };
}

async function manage() {
  const id = values.id;
  if (command === "status") {
    const run = await db
      .select(databaseFields(fleetRollouts))
      .from(fleetRollouts)
      .where(id ? eq(fleetRollouts.id, id) : undefined)
      .orderBy(desc(fleetRollouts.createdAt), desc(sql`rowid`))
      .limit(1)
      .get();
    if (!run) return { stage, message: "No matching rollout." };
    const [targets, uncovered] = await Promise.all([
      db
        .select({
          handle: fleetTargets.handle,
          state: fleetTargets.state,
          version: fleetTargets.version,
          checkpoint: fleetTargets.checkpoint,
          attempts: fleetTargets.attempts,
          reason: fleetTargets.reason,
          checkedUtc: sql<string>`datetime(${fleetTargets.updatedAt},'unixepoch')`,
        })
        .from(fleetTargets)
        .where(eq(fleetTargets.rollout, run.id))
        .orderBy(fleetTargets.handle),
      db
        .select({ handle: instances.handle })
        .from(instances)
        .where(
          and(
            inArray(instances.status, ["running", "sleeping"]),
            notExists(
              db
                .select({ id: fleetTargets.instance })
                .from(fleetTargets)
                .where(
                  and(
                    eq(fleetTargets.rollout, run.id),
                    eq(fleetTargets.instance, instances.id),
                    eq(fleetTargets.sprite, instances.spriteName),
                    eq(fleetTargets.org, instances.orgId),
                  ),
                ),
            ),
          ),
        ),
    ]);
    const counts: Record<string, number> = {};
    for (const t of targets) counts[t.state] = (counts[t.state] ?? 0) + 1;
    return { stage, run, counts, targets, uncovered };
  }
  if (!id) throw new Error(usage);
  if (command === "resume") {
    await db
      .update(fleetTargets)
      .set({ state: "queued" })
      .where(
        and(
          eq(fleetTargets.rollout, id),
          eq(fleetTargets.state, "failed"),
          exists(
            db
              .select({ id: fleetRollouts.id })
              .from(fleetRollouts)
              .where(and(eq(fleetRollouts.id, id), eq(fleetRollouts.state, "paused"))),
          ),
        ),
      );
  }
  const transition = Match.value(command).pipe(
    Match.when("resume", () => ["running", "paused"] as const),
    Match.when("pause", () => ["paused", "running"] as const),
    Match.when("cancel", () => ["cancelled", "staging", "paused", "running"] as const),
    Match.orElse(() => null),
  );
  if (!transition) throw new Error(usage);
  const [state, ...from] = transition;
  const changed = await db
    .update(fleetRollouts)
    .set({ state, reason: null, updatedAt: sql`unixepoch()` })
    .where(and(eq(fleetRollouts.id, id), inArray(fleetRollouts.state, from)))
    .returning({ id: fleetRollouts.id, state: fleetRollouts.state })
    .get();
  if (!changed) throw new Error("That rollout cannot make this transition.");
  return { stage, ...changed };
}

console.log(
  JSON.stringify(
    await (command === "plan" || command === "start" ? schedule() : manage()),
    null,
    2,
  ),
);
