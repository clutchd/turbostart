import { parseArgs } from "node:util";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { sha256Hex } from "../apps/router/src/auth.ts";
import { releaseDigest, releases } from "../apps/router/src/server-updates.ts";
import { queryD1, resolveCfEnv } from "../packages/provisioner/src/ops.ts";

const FleetTargetRow = Schema.Struct({
  instance: Schema.String,
  org: Schema.String,
  handle: Schema.String,
  sprite: Schema.String,
  version: Schema.NullOr(Schema.String),
});

const RolloutStatusRow = Schema.StructWithRest(
  Schema.Struct({ id: Schema.String, state: Schema.String }),
  [Schema.Record(Schema.String, Schema.Json)],
);

const TargetStatusRow = Schema.StructWithRest(Schema.Struct({ state: Schema.String }), [
  Schema.Record(Schema.String, Schema.Json),
]);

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
const cf = resolveCfEnv(stage);
function query(
  sql: string,
  args?: readonly (string | number)[],
): Promise<ReadonlyArray<Schema.JsonObject>>;
function query<A>(
  sql: string,
  args: readonly (string | number)[],
  rowSchema: Schema.Decoder<A>,
): Promise<ReadonlyArray<A>>;
function query<A>(
  sql: string,
  args: readonly (string | number)[] = [],
  rowSchema?: Schema.Decoder<A>,
) {
  return rowSchema ? queryD1(cf, sql, args, rowSchema) : queryD1(cf, sql, args);
}

async function schedule() {
  const { pilot, release: id } = values;
  const release = releases.find((r) => r.id === id);
  if (!release || !pilot) throw new Error(usage);
  const digest = await releaseDigest(release);
  const targets = await query(
    `
    SELECT id AS instance,org_id AS org,handle,sprite_name AS sprite,t3_version AS version
    FROM instances WHERE provider='fly-sprite-v2' AND status IN ('running','sleeping')
      AND handle!='studio' AND sprite_name!='ts-studio' AND sprite_name NOT LIKE 'ts-golden-%' ORDER BY handle`,
    [],
    FleetTargetRow,
  );
  if (!targets.some((t) => t.handle === pilot))
    throw new Error("Choose a registered private pilot server.");
  const excluded =
    await query(`SELECT handle,provider,status FROM instances WHERE status!='deleted' AND
      (provider!='fly-sprite-v2' OR status NOT IN ('running','sleeping') OR handle='studio'
       OR sprite_name='ts-studio' OR sprite_name LIKE 'ts-golden-%') ORDER BY handle`);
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
    const [passed] = await queryD1(
      resolveCfEnv("canary"),
      `SELECT id FROM fleet_rollouts r
      WHERE state='complete' AND digest=? AND EXISTS
        (SELECT 1 FROM fleet_targets WHERE rollout=r.id AND state='verified')
        AND NOT EXISTS (SELECT 1 FROM fleet_targets WHERE rollout=r.id AND state!='verified') LIMIT 1`,
      [digest],
    );
    if (!passed) throw new Error("Verify this exact release in Canary before promoting it.");
  }
  const run = crypto.randomUUID();
  // Staging keeps partial or interrupted writes invisible to the worker.
  await query(
    "INSERT INTO fleet_rollouts(id,release,digest,pilot,wake,state) VALUES(?,?,?,?,?,'staging')",
    [run, release.id, digest, pilot, Number(wake)],
  );
  try {
    await query(
      `INSERT INTO fleet_targets(rollout,instance,org,handle,sprite)
      SELECT ?,json_extract(value,'$.instance'),json_extract(value,'$.org'),json_extract(value,'$.handle'),json_extract(value,'$.sprite')
      FROM json_each(?)`,
      [run, JSON.stringify(targets)],
    );
    const [started] = await query(
      `UPDATE fleet_rollouts SET state='running',updated_at=unixepoch()
      WHERE id=?1 AND state='staging' AND (SELECT count(*) FROM fleet_targets WHERE rollout=?1)=?2 RETURNING id`,
      [run, targets.length],
    );
    if (!started) throw new Error("Could not verify the target count.");
  } catch (error) {
    await query("UPDATE fleet_rollouts SET state='cancelled' WHERE id=? AND state='staging'", [
      run,
    ]);
    throw error;
  }
  return { id: run, ...plan };
}

async function manage() {
  const id = values.id;
  if (command === "status") {
    const [run] = await query(
      id
        ? "SELECT * FROM fleet_rollouts WHERE id=?"
        : "SELECT * FROM fleet_rollouts ORDER BY created_at DESC,rowid DESC LIMIT 1",
      id ? [id] : [],
      RolloutStatusRow,
    );
    if (!run) return { stage, message: "No matching rollout." };
    const targets = await query(
      `SELECT handle,state,version,checkpoint,attempts,reason,datetime(updated_at,'unixepoch') AS checkedUtc
        FROM fleet_targets WHERE rollout=? ORDER BY handle`,
      [run.id],
      TargetStatusRow,
    );
    const counts: Record<string, number> = {};
    for (const t of targets) counts[t.state] = (counts[t.state] ?? 0) + 1;
    const uncovered = await query(
      `SELECT handle FROM instances i WHERE status IN ('running','sleeping') AND
        NOT EXISTS (SELECT 1 FROM fleet_targets t WHERE t.rollout=? AND t.instance=i.id AND t.sprite=i.sprite_name AND t.org=i.org_id)`,
      [run.id],
    );
    return { stage, run, counts, targets, uncovered };
  }
  if (!id) throw new Error(usage);
  if (command === "resume") {
    await query(
      `UPDATE fleet_targets SET state='queued' WHERE rollout=?1 AND state='failed'
      AND EXISTS (SELECT 1 FROM fleet_rollouts WHERE id=?1 AND state='paused')`,
      [id],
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
  const [changed] = await query(
    `UPDATE fleet_rollouts SET state=?,reason=NULL,updated_at=unixepoch()
    WHERE id=? AND state IN (SELECT value FROM json_each(?)) RETURNING id,state`,
    [state, id, JSON.stringify(from)],
  );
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
