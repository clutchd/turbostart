import type { D1Database } from "@cloudflare/workers-types";
import { compareServerVersion, T3_RELEASE } from "@turbostart/core";
import * as Schema from "effect/Schema";
import { sha256Hex } from "./auth.ts";
import { PINNED_PROVIDERS, T3_HEALTH_PATH, T3_SERVICE_NAME, T3_SERVICE_PORT } from "./blueprint.ts";
import type { ActiveSpritesClient } from "./onboarding.ts";

const environment = `set -euo pipefail
export HOME=/home/sprite
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/share/mise/shims:/usr/local/bin:$PATH"
cd "$HOME"
test "$(id -un)" = sprite
`;

// The operator selects a name. Neither requests nor database rows supply executable code.
export const serverUpdate = {
  id: "t3-" + T3_RELEASE,
  kind: "server",
  script:
    environment +
    `t3 update ${T3_RELEASE} --yes
test "$(t3 --version)" = "t3 v${T3_RELEASE}"`,
} as const;
export const providerUpdate = {
  id: "provider-updates-v1",
  kind: "providers",
  script: environment + PINNED_PROVIDERS,
} as const;
export const releases = [serverUpdate, providerUpdate];
export type Release = (typeof releases)[number];

const inspect = `import json, os, shutil, sqlite3, subprocess, sys, time, urllib.request
from pathlib import Path
home=Path("/home/sprite")
os.environ["HOME"]=str(home)
os.environ["PATH"]=str(home/".local/bin")+":"+os.environ["PATH"]
kind=sys.argv[1]
expected=sys.argv[2] if len(sys.argv)>2 else None
def busy():
    db=sqlite3.connect("file:/home/sprite/.t3/userdata/statev2.sqlite?mode=ro",uri=True,timeout=1)
    return any(db.execute(query).fetchone() is not None for query in [
        "SELECT 1 FROM projection_thread_sessions WHERE active_turn_id IS NOT NULL OR status IN ('running','starting','busy') LIMIT 1",
        "SELECT 1 FROM projection_thread_messages WHERE is_streaming=1 LIMIT 1",
        "SELECT 1 FROM workflow_runs WHERE ended_at IS NULL AND status IN ('running','starting','queued') LIMIT 1"])
def provider(cli,name):
    path=home/".local/bin"/cli
    if path.is_symlink() and not path.exists(): return "custom"
    resolved=Path(shutil.which(cli) or "/").resolve()
    if resolved.is_relative_to("/opt/s2-default/share/s2-agents"): return "bundled"
    if not resolved.is_file() or not os.access(resolved,os.X_OK): return "custom"
    cache=home/".t3/caches"/(name+".json")
    if not cache.exists(): return "custom"
    entry=json.loads(cache.read_text())
    if entry.get("instanceId")==name and (entry.get("versionAdvisory") or {}).get("canUpdate") is True:
        return "ready"
    return "custom"
deadline=time.monotonic()+(45 if expected else 12)
while True:
    try:
        with urllib.request.urlopen("http://127.0.0.1:${T3_SERVICE_PORT}${T3_HEALTH_PATH}",timeout=2) as r:
            version=json.load(r)["serverVersion"]
        providers=[provider("codex","codex"),provider("claude","claudeAgent")] if kind=="providers" else []
        if not expected or (expected==version and all(p=="ready" for p in providers)): break
    except (OSError,ValueError,KeyError): pass
    if time.monotonic()>=deadline: raise SystemExit(1)
    time.sleep(1)
launcher=subprocess.check_output(["t3","--version"],timeout=8,text=True).strip()
print(json.dumps(dict(version=version,launcher=launcher,busy=busy(),providers=providers)))`;

const snapshot = Schema.Struct({
  version: Schema.String,
  launcher: Schema.String,
  busy: Schema.Boolean,
  providers: Schema.Array(Schema.Literals(["ready", "bundled", "custom"])),
});
const decode = Schema.decodeUnknownSync(snapshot);

// Sprite exec streams can end before a full release downloads. The VM owns
// the bounded install. Reconnecting only reads its exit status.
const launch = `set -eu
umask 077
mkdir "$1"
nohup setsid bash -c '
  flock -n /home/sprite/.turbostart/update.lock timeout -k 10 360 bash -c "$2"
  echo "$?" > "$1/status"
  mv "$1/status" "$1/done"
' install "$1" "$2" </dev/null >/dev/null 2>&1 &
echo started`;

const waitForExit = `set -eu
test -d "$1"
for _ in {1..15}; do
  if test -f "$1/done"; then
    cat "$1/done"
    rm "$1/done"
    rmdir "$1"
    exit
  fi
  sleep 1
done
echo pending`;

async function install(sprites: Host, name: string, release: Release) {
  const job = "/tmp/turbostart-update-" + crypto.randomUUID();
  const started = await sprites.exec({
    name,
    cmd: ["bash", "-c", launch, "update", job, release.script],
  });
  if (started.exitCode !== 0 || started.stdout.trim() !== "started") return false;
  for (let i = 0; i < 26; i++) {
    const check = await sprites.exec({ name, cmd: ["bash", "-c", waitForExit, "update", job] });
    if (check.exitCode !== 0 && check.stderr.includes("exec_stream_lost")) continue;
    if (check.exitCode !== 0) return false;
    if (check.stdout.trim() !== "pending") return check.stdout.trim() === "0";
  }
  return false;
}

export function releaseDigest(release: Release) {
  return sha256Hex(JSON.stringify([release, inspect, launch, waitForExit]));
}

type Host = Pick<ActiveSpritesClient, "exec" | "restartService" | "createCheckpoint">;
export type UpdateResult =
  | { status: "verified"; version: string }
  | { status: "busy" | "failed"; reason: string };

export async function applyUpdate(
  sprites: Host,
  name: string,
  release: Release,
  recordCheckpoint: (id: string) => Promise<void>,
): Promise<UpdateResult> {
  const probe = async (expected = "") => {
    const result = await sprites.exec({
      name,
      cmd: ["python3", "-I", "-B", "-c", inspect, release.kind, ...(expected ? [expected] : [])],
    });
    if (result.exitCode !== 0) throw new Error("inspection");
    return decode(JSON.parse(result.stdout));
  };
  let step = "preflight";
  try {
    const before = await probe();
    const version = "t3 v" + before.version;
    const relative = compareServerVersion(before.version);
    const target = release.kind === "server" ? T3_RELEASE : before.version;
    // A previous attempt may have finished the download just before a user started work.
    const staged =
      release.kind === "server" && relative === -1 && before.launcher === "t3 v" + target;
    if (relative === undefined || (before.launcher !== version && !staged))
      return { status: "failed", reason: "Check the installed and running versions." };
    if (release.kind === "providers") {
      if (before.providers.length !== 2 || before.providers.includes("custom"))
        return { status: "failed", reason: "Review custom provider installation." };
      if (!before.providers.includes("bundled")) return { status: "verified", version };
    } else if (relative >= 0) return { status: "verified", version };
    if (before.busy) return { status: "busy", reason: "An agent is working." };
    step = "checkpoint";
    const checkpoint = await sprites.createCheckpoint(
      name,
      "Before " + release.id + " " + crypto.randomUUID(),
    );
    if (!checkpoint.id) throw new Error(step);
    await recordCheckpoint(checkpoint.id);
    step = "idle check";
    const fresh = await probe();
    if (fresh.busy) return { status: "busy", reason: "An agent started working." };
    if (JSON.stringify(fresh) !== JSON.stringify(before)) throw new Error(step);
    step = "installation";
    if (!staged) {
      if (!(await install(sprites, name, release))) throw new Error(step);
    }
    // A download can outlast the gap between turns. Do not interrupt a newly started one.
    step = "pre-restart check";
    const installedState = await probe();
    if (installedState.busy)
      return { status: "busy", reason: "Work started during installation. Retry when idle." };
    if (installedState.launcher !== "t3 v" + target) throw new Error(step);
    step = "restart";
    await sprites.restartService(name, T3_SERVICE_NAME);
    step = "health check";
    const after = await probe(target);
    if (
      after.version !== target ||
      after.launcher !== "t3 v" + target ||
      (release.kind === "providers" &&
        (after.providers.length !== 2 || after.providers.some((p) => p !== "ready")))
    )
      throw new Error(step);
    return { status: "verified", version: after.launcher };
  } catch {
    return { status: "failed", reason: "Could not verify " + step + "." };
  }
}

// Resolve names through the caller's tenant check, then lock the actual VM across all update paths.
export async function updateInstance(
  db: D1Database,
  sprites: Host,
  instance: { id: string; org_id: string; sprite_name: string },
  release: Release,
  rollout?: string,
): Promise<UpdateResult> {
  const name = instance.sprite_name;
  const token = crypto.randomUUID();
  const claim = await db
    .prepare(`INSERT INTO server_update_locks(sprite,token,expires)
    VALUES (?,?,unixepoch()+1200) ON CONFLICT(sprite) DO UPDATE SET
    token=excluded.token,expires=excluded.expires WHERE server_update_locks.expires<unixepoch()`)
    .bind(name, token)
    .run();
  if (!claim.meta.changes) return { status: "busy", reason: "Another update is in progress." };
  try {
    const eligible = await db
      .prepare(`SELECT id FROM instances WHERE id=? AND org_id=? AND sprite_name=?
      AND status IN ('running','sleeping') AND NOT EXISTS
      (SELECT 1 FROM onboarding_sessions WHERE sprite_name=? AND status='deleting')`)
      .bind(instance.id, instance.org_id, name, name)
      .first();
    if (!eligible) return { status: "failed", reason: "Server assignment changed." };
    const result = await applyUpdate(sprites, name, release, async (checkpoint) => {
      if (rollout) {
        const saved = await db
          .prepare(`UPDATE fleet_targets SET checkpoint=coalesce(checkpoint,?) WHERE rollout=? AND instance=? AND state='working'
          AND EXISTS (SELECT 1 FROM fleet_rollouts WHERE id=? AND state='running')`)
          .bind(checkpoint, rollout, instance.id, rollout)
          .run();
        if (!saved.meta.changes) throw new Error("Rollout stopped");
      }
      await db
        .prepare(`INSERT INTO health_events(id,instance_handle,event_type,detail,created_at)
        SELECT ?,handle,'checkpoint',?,? FROM instances WHERE id=? AND sprite_name=?`)
        .bind(
          crypto.randomUUID(),
          release.id + " " + checkpoint,
          new Date().toISOString(),
          instance.id,
          name,
        )
        .run();
    });
    if (result.status === "verified") {
      const now = new Date().toISOString();
      const [updated] = await db.batch([
        db
          .prepare(
            "UPDATE instances SET t3_version=?,updated_at=? WHERE id=? AND org_id=? AND sprite_name=? AND status!='deleted'",
          )
          .bind(result.version, now, instance.id, instance.org_id, name),
        db
          .prepare(
            "UPDATE onboarding_sessions SET t3_version=?,updated_at=? WHERE sprite_name=? AND status='ready'",
          )
          .bind(result.version, now, name),
      ]);
      if (!updated?.meta.changes)
        return { status: "failed", reason: "Server changed during verification." };
    }
    return result;
  } finally {
    await db
      .prepare("DELETE FROM server_update_locks WHERE sprite=? AND token=?")
      .bind(name, token)
      .run();
  }
}
