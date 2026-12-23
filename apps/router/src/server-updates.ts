import {
  DEFAULT_SPRITE_IDLE_TIMEOUT_MS,
  compareServerVersion,
  T3_RELEASE,
  type TenantRouteRecord,
} from "@turbostart/core";
import {
  fleetRollouts,
  fleetTargets,
  healthEvents,
  instances,
  onboardingSessions,
  organizations,
  serverUpdateLocks,
} from "@turbostart/core/schema";
import { and, eq, exists, inArray, lt, ne, notExists, sql } from "drizzle-orm";
import * as Schema from "effect/Schema";
import { sha256Hex } from "./auth.ts";
import {
  PINNED_PROVIDERS,
  TURBOSTART_KEEPALIVE_SCRIPT,
  T3_HEALTH_PATH,
  T3_SERVICE_NAME,
  T3_SERVICE_PORT,
  T3_UPSTREAM_PORT,
  T3_SERVICE_COMMAND_GO,
} from "./blueprint.ts";
import { excluded, type Database } from "./database.ts";
import type { ActiveSpritesClient } from "./onboarding.ts";
import { readSmallResponse } from "./response-text.ts";
import { STANDBY_INSTALL_SPEC } from "./sprites2-worker.ts";
import { STANDBY_RELAY_GO } from "./standby-relay-source.ts";
import { T3_LOCAL_RPC } from "./t3-local-rpc.ts";
import { T3_BUSY_SQL } from "./work-status.ts";

const environment = `set -euo pipefail
export HOME=/home/sprite
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/share/mise/shims:/usr/local/bin:$PATH"
cd "$HOME"
test "$(id -un)" = sprite
`;

// On a managed server, the service owns the active runtime. Updating only the
// shell launcher would leave the old server selected after a restart.
function serviceUpdate(stageOnly: boolean) {
  return (
    environment +
    `node - <<'T3_RPC'
${T3_LOCAL_RPC}
const payload = {targetVersion:"${T3_RELEASE}",stageOnly:${stageOnly}};
localRpc("server.updateServer", payload, "environment:maintain", "6m", "Turbostart update", 320000)
  .then(({result}) => {
    if (result?.targetVersion !== payload.targetVersion || result.method !== "boot-service") throw Error();
  }).catch(() => { process.exitCode = 1; });
T3_RPC`
  );
}

// The operator selects a name. Neither requests nor database rows supply executable code.
export const serverUpdate = {
  id: "t3-" + T3_RELEASE,
  kind: "server",
  prepare: serviceUpdate(true),
  activate: serviceUpdate(false),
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
// Only replace our original proxy. Keep the runner (including shared credentials)
// and the installed T3 version. Without service state T3 selects the newest runtime.
export const nativeUpdates = {
  id: "native-updates-v1",
  kind: "launcher",
  script:
    environment +
    `
version=$(t3 --version)
version=\${version#t3 v}
[[ "$version" == "0.1.15" || "$version" == "0.1.16" ]]
test ! -e .t3/runtime/service-state.json
test -x ".t3/runtime/versions/$version/t3"
test "$(cat ".t3/runtime/versions/$version/.install-complete")" = "$version"
for file in .t3/runtime/versions/*/.install-complete; do
  installed=$(basename "$(dirname "$file")")
  [[ "$installed" =~ ^[0-9]+\\.[0-9]+\\.[0-9]+$ ]]
  test "$(printf '%s\\n' "$version" "$installed" | sort -V | tail -1)" = "$version"
done
test "$(cat .t3/service.env)" = "T3CODE_HOST=127.0.0.1
T3CODE_PORT=${T3_UPSTREAM_PORT}"
cd .turbostart
tmp=$(mktemp -d ./launcher.XXXXXXXX)
trap 'rm -rf "$tmp"' EXIT
python3 -I - "$tmp/host-proxy.go" <<'MIGRATE'
from hashlib import sha256
from pathlib import Path
import sys
old = b'cmd := exec.Command("t3", "serve", "--host", "127.0.0.1", "--port", upstreamPort)'
new = b'${T3_SERVICE_COMMAND_GO}'
# Preserve the proxy generation on this server, including origin verification.
source = Path("host-proxy.go").read_bytes().replace(new, old)
if sha256(source).hexdigest() not in {
    "fd8bb92943714817d129206a9cb335bc836297636e2d0e8b2795e3dcc2cde09a",
    "a36334381bdb89b8f97e6e24c442edb96a7dbdcfab9b81693f7cab984e5b7a31"
} or source.count(old) != 1:
    raise SystemExit(1)
Path(sys.argv[1]).write_bytes(source.replace(old, new))
MIGRATE
GOCACHE="$PWD/$tmp/cache" go build -ldflags="-s -w" -o "$tmp/host-proxy" "$tmp/host-proxy.go"
mv -fT "$tmp/host-proxy.go" host-proxy.go
mv -fT "$tmp/host-proxy" host-proxy`,
} as const;
export const sleepPolicy = {
  id: "scheduled-sleep-v1",
  kind: "sleep",
  script: TURBOSTART_KEEPALIVE_SCRIPT,
  idleTimeout: DEFAULT_SPRITE_IDLE_TIMEOUT_MS,
} as const;
export const standbyRelay = {
  id: "standby-relay-v1",
  kind: "standby",
  source: STANDBY_RELAY_GO,
  installer: STANDBY_INSTALL_SPEC,
  idleTimeout: DEFAULT_SPRITE_IDLE_TIMEOUT_MS,
} as const;
export const releases = [serverUpdate, providerUpdate, nativeUpdates, sleepPolicy, standbyRelay];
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
    return db.execute("""${T3_BUSY_SQL}""").fetchone() is not None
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
env=home/".t3/service.env"
port=${T3_UPSTREAM_PORT} if env.exists() and "T3CODE_PORT=${T3_UPSTREAM_PORT}" in env.read_text().splitlines() else ${T3_SERVICE_PORT}
deadline=time.monotonic()+(45 if expected else 12)
while True:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}${T3_HEALTH_PATH}",timeout=2) as r:
            descriptor=json.load(r)
            version=descriptor["serverVersion"]
            managed=descriptor.get("capabilities",{}).get("serverSelfUpdate")=="boot-service"
        providers=[provider("codex","codex"),provider("claude","claudeAgent")] if kind=="providers" else []
        if not expected or (expected==version and (kind!="launcher" or managed) and all(p=="ready" for p in providers)): break
    except (OSError,ValueError,KeyError): pass
    if time.monotonic()>=deadline: raise SystemExit(1)
    time.sleep(1)
launcher=subprocess.check_output(["t3","--version"],timeout=8,text=True).strip()
print(json.dumps(dict(version=version,launcher=launcher,managed=managed,busy=busy(),providers=providers)))`;

const snapshot = Schema.Struct({
  version: Schema.String,
  launcher: Schema.String,
  managed: Schema.Boolean,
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

async function install(sprites: Host, name: string, script: string) {
  const job = "/tmp/turbostart-update-" + crypto.randomUUID();
  const started = await sprites.exec({
    name,
    cmd: ["bash", "-c", launch, "update", job, script],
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

type Host = Pick<ActiveSpritesClient, "exec" | "restartService" | "createCheckpoint"> &
  Partial<
    Pick<import("./sprites2-worker.ts").Sprites2Client, "configureSleep" | "configureStandby">
  >;
export type UpdateResult =
  | { status: "verified"; version: string; relayHost?: string }
  | { status: "busy" | "failed"; reason: string };

const managedDescriptor = Schema.is(
  Schema.Struct({
    serverVersion: Schema.String.check(Schema.isPattern(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/)),
    capabilities: Schema.Struct({ serverSelfUpdate: Schema.Literal("boot-service") }),
  }),
);

export async function managedServerVersion(response: Response, preserveBody = false) {
  if (
    response.status !== 200 ||
    !response.headers.get("content-type")?.startsWith("application/json")
  )
    return;
  const text = await readSmallResponse(
    preserveBody ? response.clone().body : response.body,
    16 * 1024,
  );
  if (!text) return;
  const descriptor: unknown = JSON.parse(text);
  return managedDescriptor(descriptor) ? descriptor.serverVersion : undefined;
}

// A paired client reads this public descriptor when it reconnects. Reuse that
// response instead of polling (and waking) every server from the dashboard.
export async function observeServerVersion(
  db: Database,
  route: Pick<TenantRouteRecord, "handle" | "spriteName" | "orgSlug">,
  response: Response,
) {
  const version = await managedServerVersion(response, true);
  if (!version) return;
  const record = "t3 v" + version;
  const now = new Date().toISOString();
  const { handle, spriteName, orgSlug } = route;
  await db.batch([
    db
      .update(instances)
      .set({ t3Version: record, updatedAt: now })
      .where(
        and(
          eq(instances.handle, handle),
          eq(instances.spriteName, spriteName),
          inArray(instances.status, ["running", "sleeping"]),
          eq(
            instances.orgId,
            sql`(${db.select({ id: organizations.id }).from(organizations).where(eq(organizations.slug, orgSlug))})`,
          ),
          sql`${instances.t3Version} is not ${record}`,
        ),
      ),
    db
      .update(onboardingSessions)
      .set({ t3Version: record, updatedAt: now })
      .where(
        and(
          eq(onboardingSessions.handle, handle),
          eq(onboardingSessions.spriteName, spriteName),
          eq(onboardingSessions.orgSlug, orgSlug),
          eq(onboardingSessions.status, "ready"),
          sql`${onboardingSessions.t3Version} is not ${record}`,
        ),
      ),
  ]);
}

export async function applyUpdate(
  sprites: Host,
  name: string,
  release: Release,
  recordCheckpoint: (id: string) => Promise<void>,
  wakeTarget?: { handle: string; domain: string; verifyRegistration?: boolean },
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
    const native = release.kind === "server" && before.managed ? release : undefined;
    const staged =
      release.kind === "server" &&
      !native &&
      relative === -1 &&
      before.launcher === "t3 v" + target;
    if (relative === undefined || (before.launcher !== version && !staged))
      return { status: "failed", reason: "Check the installed and running versions." };
    if (release.kind === "providers") {
      if (before.providers.length !== 2 || before.providers.includes("custom"))
        return { status: "failed", reason: "Review custom provider installation." };
      if (!before.providers.includes("bundled")) return { status: "verified", version };
    } else if (release.kind === "launcher") {
      if (before.managed) return { status: "verified", version };
    } else if (release.kind === "sleep") {
      if (!wakeTarget || !sprites.configureSleep)
        return { status: "failed", reason: "Missing sleep policy target." };
    } else if (release.kind === "standby") {
      if (!wakeTarget || !sprites.configureStandby)
        return { status: "failed", reason: "Missing standby relay target." };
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
    if (release.kind === "sleep") {
      if (!wakeTarget || !sprites.configureSleep) {
        return { status: "failed", reason: "Missing sleep policy target." };
      }
      step = "schedule registration";
      await sprites.configureSleep(name, wakeTarget.handle, wakeTarget.domain, true);
      return { status: "verified", version };
    }
    if (release.kind === "standby") {
      if (!wakeTarget || !sprites.configureStandby) {
        return { status: "failed", reason: "Missing standby relay target." };
      }
      step = "standby relay";
      const { relayHost } = await sprites.configureStandby(
        name,
        wakeTarget.handle,
        wakeTarget.domain,
        wakeTarget.verifyRegistration ?? true,
      );
      return { status: "verified", version, relayHost };
    }
    step = "installation";
    if (!staged && !(await install(sprites, name, native?.prepare ?? release.script)))
      throw new Error(step);
    // A download can outlast the gap between turns. Do not interrupt a newly started one.
    step = "pre-restart check";
    const installedState = await probe();
    if (installedState.busy)
      return { status: "busy", reason: "Work started during installation. Retry when idle." };
    if (
      installedState.version !== before.version ||
      installedState.managed !== before.managed ||
      installedState.launcher !== (native ? version : "t3 v" + target)
    )
      throw new Error(step);
    step = "restart";
    if (native) {
      if (!(await install(sprites, name, native.activate))) throw new Error(step);
    } else {
      await sprites.restartService(name, T3_SERVICE_NAME);
    }
    step = "health check";
    const after = await probe(target);
    if (
      after.version !== target ||
      after.launcher !== "t3 v" + target ||
      ((release.kind === "launcher" || before.managed) && !after.managed) ||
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
  db: Database,
  sprites: Host,
  instance: { id: string; org_id: string; sprite_name: string },
  release: Release,
  rollout?: string,
  wakeTarget?: { handle: string; domain: string; verifyRegistration?: boolean },
): Promise<UpdateResult> {
  const name = instance.sprite_name;
  const token = crypto.randomUUID();
  const claim = await db
    .insert(serverUpdateLocks)
    .values({ sprite: name, token, expires: sql<number>`UNIXEPOCH() + 1200` })
    .onConflictDoUpdate({
      target: serverUpdateLocks.sprite,
      set: {
        token: excluded(serverUpdateLocks.token),
        expires: excluded(serverUpdateLocks.expires),
      },
      setWhere: lt(serverUpdateLocks.expires, sql`UNIXEPOCH()`),
    })
    .run();
  if (!claim.meta.changes) return { status: "busy", reason: "Another update is in progress." };
  try {
    const eligible = await db
      .select({ id: instances.id })
      .from(instances)
      .where(
        and(
          eq(instances.id, instance.id),
          eq(instances.orgId, instance.org_id),
          eq(instances.spriteName, name),
          inArray(instances.status, ["running", "sleeping"]),
          notExists(
            db
              .select({ one: sql`1` })
              .from(onboardingSessions)
              .where(
                and(
                  eq(onboardingSessions.spriteName, name),
                  eq(onboardingSessions.status, "deleting"),
                ),
              ),
          ),
        ),
      )
      .limit(1)
      .get();
    if (!eligible) return { status: "failed", reason: "Server assignment changed." };
    const result = await applyUpdate(
      sprites,
      name,
      release,
      async (checkpoint) => {
        if (rollout) {
          const saved = await db
            .update(fleetTargets)
            .set({ checkpoint: sql`COALESCE(${fleetTargets.checkpoint}, ${checkpoint})` })
            .where(
              and(
                eq(fleetTargets.rollout, rollout),
                eq(fleetTargets.instance, instance.id),
                eq(fleetTargets.state, "working"),
                exists(
                  db
                    .select({ one: sql`1` })
                    .from(fleetRollouts)
                    .where(and(eq(fleetRollouts.id, rollout), eq(fleetRollouts.state, "running"))),
                ),
              ),
            )
            .run();
          if (!saved.meta.changes) throw new Error("Rollout stopped");
        }
        await db
          .insert(healthEvents)
          .select(
            db
              .select({
                id: sql`${crypto.randomUUID()}`.as("id"),
                instanceHandle: instances.handle,
                eventType: sql`'checkpoint'`.as("event_type"),
                statusCode: sql`null`.as("status_code"),
                latencyMs: sql`null`.as("latency_ms"),
                detail: sql`${release.id + " " + checkpoint}`.as("detail"),
                createdAt: sql`${new Date().toISOString()}`.as("created_at"),
              })
              .from(instances)
              .where(and(eq(instances.id, instance.id), eq(instances.spriteName, name))),
          )
          .run();
      },
      wakeTarget,
    );
    if (result.status === "verified") {
      const now = new Date().toISOString();
      const [updated] = await db.batch([
        db
          .update(instances)
          .set({ t3Version: result.version, updatedAt: now })
          .where(
            and(
              eq(instances.id, instance.id),
              eq(instances.orgId, instance.org_id),
              eq(instances.spriteName, name),
              ne(instances.status, "deleted"),
            ),
          ),
        db
          .update(onboardingSessions)
          .set({ t3Version: result.version, updatedAt: now })
          .where(
            and(eq(onboardingSessions.spriteName, name), eq(onboardingSessions.status, "ready")),
          ),
      ]);
      if (!updated?.meta.changes)
        return { status: "failed", reason: "Server changed during verification." };
    }
    return result;
  } finally {
    await db
      .delete(serverUpdateLocks)
      .where(and(eq(serverUpdateLocks.sprite, name), eq(serverUpdateLocks.token, token)))
      .run();
  }
}
