import type * as cf from "@cloudflare/workers-types";
import { routeKeyForHandle, type TenantRouteRecord } from "@turbostart/core";
import { instances } from "@turbostart/core/schema";
import { and, desc, eq, ne } from "drizzle-orm";
import { randomHex, resolveAppHost } from "./auth.ts";
import {
  REMOTE_HOST_PROXY_BIN,
  REMOTE_HOST_PROXY_SRC,
  REMOTE_ORIGIN_SECRET_PATH,
  REMOTE_RUN_T3_PATH,
  T3_HEALTH_PATH,
  T3_SERVICE_NAME,
  T3_SERVICE_PORT,
  TURBOSTART_HOST_PROXY_GO,
  TURBOSTART_RUN_T3_SCRIPT,
} from "./blueprint.ts";
import type { Database } from "./database.ts";
import { WorkerSpritesClient } from "./sprites-worker.ts";
import { Sprites2Client } from "./sprites2-worker.ts";

export interface HardenOriginDeps {
  readonly db: Database;
  readonly kv: cf.KVNamespace;
  readonly baseDomain: string;
  readonly stage?: string;
  readonly flyApiToken?: string;
  readonly flyOrg?: string;
  readonly sprites2ApiToken?: string;
}

export type HardenOriginResult =
  | {
      readonly ok: true;
      readonly handle: string;
      readonly spriteName: string;
      readonly hardened: true;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
      readonly detail?: string;
    };

export async function writeOriginSecretFile(
  sprites: Pick<Sprites2Client, "writeFile" | "exec">,
  spriteName: string,
  originSecret: string,
): Promise<void> {
  const tempPath = `${REMOTE_ORIGIN_SECRET_PATH}.${crypto.randomUUID()}`;
  // Fly Sprites 2 `/fs/write` creates files owned by root:root, which the `sprite` user
  // running host-proxy cannot read if mode 0600. Stage inside 0750 /home/sprite/.turbostart
  // then copy + chmod 0600 + atomic swap as `sprite` so host-proxy owns and reads it cleanly.
  await sprites.writeFile({
    name: spriteName,
    path: tempPath,
    content: `${originSecret}\n`,
    mode: "0644",
  });
  const install = await sprites.exec({
    name: spriteName,
    cmd: [
      "bash",
      "-c",
      `set -euo pipefail; umask 077; tmp='${tempPath}'; dest='${REMOTE_ORIGIN_SECRET_PATH}'; trap 'rm -f -- "$tmp" "$dest.new"' EXIT; cat "$tmp" > "$dest.new"; chmod 600 "$dest.new"; mv -fT "$dest.new" "$dest"; rm -f -- "$tmp"`,
    ],
  });
  if (install.exitCode !== 0) {
    throw new Error(
      `Failed to install origin-secret on ${spriteName}: ${(install.stderr || install.stdout).slice(-200)}`,
    );
  }
}

export async function hardenSpriteOrigin(
  deps: HardenOriginDeps,
  handle: string,
): Promise<HardenOriginResult> {
  const route = await deps.kv.get<TenantRouteRecord>(routeKeyForHandle(handle), "json");
  if (!route) return { ok: false, status: 404, error: "Route not found." };

  const instance = await deps.db
    .select({ provider: instances.provider, sprite_name: instances.spriteName })
    .from(instances)
    .where(and(eq(instances.handle, handle), ne(instances.status, "deleted")))
    .orderBy(desc(instances.createdAt))
    .limit(1)
    .get();
  const spriteName = instance?.sprite_name ?? route.spriteName;
  const provider = instance?.provider ?? (deps.sprites2ApiToken ? "fly-sprite-v2" : "fly-sprite");
  const sprites =
    provider === "fly-sprite-v2" && deps.sprites2ApiToken
      ? new Sprites2Client(deps.sprites2ApiToken)
      : provider === "fly-sprite" && deps.flyApiToken
        ? new WorkerSpritesClient(deps.flyApiToken, deps.flyOrg ?? "turbostart")
        : deps.sprites2ApiToken
          ? new Sprites2Client(deps.sprites2ApiToken)
          : deps.flyApiToken
            ? new WorkerSpritesClient(deps.flyApiToken, deps.flyOrg ?? "turbostart")
            : undefined;
  if (!sprites) {
    return { ok: false, status: 503, error: "Sprites API is not configured on this worker." };
  }

  // Reinstalling the old launcher would start a second listener on the Blood proxy port.
  if (sprites instanceof Sprites2Client && (await sprites.hasBloodGuest(spriteName))) {
    return {
      ok: false,
      status: 409,
      error:
        "Blood already enforces origin authentication. The legacy proxy installer is unavailable.",
    };
  }

  // 1. Upload and compile the updated host-proxy before enforcing an origin secret.
  // Preserve an existing run-t3.sh so shared provider-keys loaders stay intact.
  const runnerMissing = await sprites.exec({
    name: spriteName,
    cmd: ["bash", "-c", `test -x ${REMOTE_RUN_T3_PATH}`],
  });
  await Promise.all([
    sprites.writeFile({
      name: spriteName,
      path: REMOTE_HOST_PROXY_SRC,
      content: TURBOSTART_HOST_PROXY_GO,
      mode: "0644",
    }),
    ...(runnerMissing.exitCode !== 0
      ? [
          sprites.writeFile({
            name: spriteName,
            path: REMOTE_RUN_T3_PATH,
            content: TURBOSTART_RUN_T3_SCRIPT,
            mode: "0755",
          }),
        ]
      : []),
  ]);
  const build = await sprites.exec({
    name: spriteName,
    cmd: [
      "bash",
      "-c",
      `set -euo pipefail; export HOME=/home/sprite PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/share/mise/shims:/usr/local/go/bin:/usr/local/bin:$PATH"; command -v go >/dev/null 2>&1; GOCACHE="\${TMPDIR:-/tmp}/turbostart-go-build" go build -ldflags="-s -w" -o ${REMOTE_HOST_PROXY_BIN}.next ${REMOTE_HOST_PROXY_SRC}; mv -f ${REMOTE_HOST_PROXY_BIN}.next ${REMOTE_HOST_PROXY_BIN}; rm -rf "\${TMPDIR:-/tmp}/turbostart-go-build"`,
    ],
  });
  if (build.exitCode !== 0) {
    return {
      ok: false,
      status: 502,
      error: "Failed to build host-proxy on Sprite.",
      detail: (build.stderr || build.stdout).slice(-300),
    };
  }

  // 2. Write the new origin secret to KV first so the edge router sends it before the Sprite enforces it.
  const originSecret = randomHex(32);
  const updatedRoute: TenantRouteRecord = {
    ...route,
    originSecret,
    updatedAt: new Date().toISOString(),
  };
  await deps.kv.put(routeKeyForHandle(handle), JSON.stringify(updatedRoute));

  // 3. Write the secret to disk owned by `sprite` (0600), ensure the service runs host-proxy, restart, and verify local health.
  await writeOriginSecretFile(sprites, spriteName, originSecret);
  const appHost = resolveAppHost(deps.baseDomain, deps.stage);
  const canary = appHost !== deps.baseDomain;
  await sprites.putService({
    name: spriteName,
    serviceName: T3_SERVICE_NAME,
    cmd: canary ? "env" : "bash",
    args: canary
      ? [`TURBOSTART_BASE_DOMAIN=${appHost}`, "bash", REMOTE_RUN_T3_PATH]
      : [REMOTE_RUN_T3_PATH],
    dir: "/home/sprite/workspace",
    httpPort: T3_SERVICE_PORT,
  });
  await sprites.restartService(spriteName, T3_SERVICE_NAME);

  const health = await sprites.exec({
    name: spriteName,
    cmd: [
      "bash",
      "-c",
      `for _ in $(seq 1 20); do curl -fsS --max-time 2 http://127.0.0.1:${T3_SERVICE_PORT}${T3_HEALTH_PATH} >/dev/null && exit 0; sleep 0.5; done; exit 1`,
    ],
  });
  if (health.exitCode !== 0) {
    return {
      ok: false,
      status: 502,
      error: "T3 Code did not answer health check after hardening restart.",
    };
  }
  return { ok: true, handle, spriteName, hardened: true };
}
