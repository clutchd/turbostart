import type * as cf from "@cloudflare/workers-types";
import {
  DEFAULT_AGENTS_MD,
  REMOTE_HOST_PROXY_SRC,
  REMOTE_LOG_PATH,
  REMOTE_RUN_T3_PATH,
  REMOTE_SETUP_PATH,
  REMOTE_WRAPPER_PATH,
  T3_HEALTH_PATH,
  T3_SERVICE_NAME,
  T3_SERVICE_PORT,
  T3_SETUP_SCRIPT,
  TURBOSTART_HOST_PROXY_GO,
  TURBOSTART_RUN_T3_SCRIPT,
  buildBootstrapWrapper,
} from "./blueprint.ts";
import { WorkerSpritesClient } from "./sprites-worker.ts";

export interface WarmSpriteRow {
  readonly sprite_name: string;
  readonly package: string;
  readonly sprite_url: string;
  readonly t3_version: string;
  readonly baseline_checkpoint_id: string;
  readonly status: "ready" | "claimed";
  readonly claimed_by_handle: string | null;
  readonly created_at: string;
  readonly claimed_at: string | null;
}

export interface WarmPoolDeps {
  readonly db: cf.D1Database;
  readonly flyApiToken: string;
  readonly flyOrg: string;
}

export const TARGET_WARM_POOL_SIZE = 2;

function randomPoolSpriteName(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `ts-pool-${hex}`;
}

/**
 * Provisions one clean, unowned standby Fly Sprite with official `t3` installed,
 * `t3code` service registered, and baseline recovery snapshot taken.
 * Idle Sprites hibernate to $0 compute (~$0.004/mo cold storage).
 */
export async function createWarmStandbySprite(deps: WarmPoolDeps): Promise<WarmSpriteRow> {
  const sprites = new WorkerSpritesClient(deps.flyApiToken, deps.flyOrg);
  const spriteName = randomPoolSpriteName();

  const sprite = await sprites.ensureSprite(spriteName, [
    "managed-by=turbostart",
    "turbostart.pool=standby",
    "turbostart.tier=starter",
  ]);

  const wrapper = buildBootstrapWrapper({
    displayName: "turbostart",
    publicUrl: "",
    ownerEmail: "workspace@turbostart.dev",
  });

  await Promise.all([
    sprites.writeFile({
      name: sprite.name,
      path: REMOTE_SETUP_PATH,
      content: T3_SETUP_SCRIPT,
      mode: "0755",
    }),
    sprites.writeFile({
      name: sprite.name,
      path: REMOTE_WRAPPER_PATH,
      content: wrapper,
      mode: "0755",
    }),
    sprites.writeFile({
      name: sprite.name,
      path: REMOTE_HOST_PROXY_SRC,
      content: TURBOSTART_HOST_PROXY_GO,
      mode: "0644",
    }),
    sprites.writeFile({
      name: sprite.name,
      path: REMOTE_RUN_T3_PATH,
      content: TURBOSTART_RUN_T3_SCRIPT,
      mode: "0755",
    }),
    sprites.writeFile({
      name: sprite.name,
      path: "/home/sprite/workspace/AGENTS.md",
      content: DEFAULT_AGENTS_MD,
      mode: "0644",
    }),
  ]);

  const bootstrap = await sprites.exec({
    name: sprite.name,
    cmd: ["bash", REMOTE_WRAPPER_PATH],
  });
  if (bootstrap.exitCode !== 0) {
    const log = await sprites.readFile(sprite.name, REMOTE_LOG_PATH).catch(() => undefined);
    throw new Error(
      `Warm pool bootstrap failed (${bootstrap.exitCode}): ${(log || bootstrap.stderr || bootstrap.stdout).slice(-300)}`,
    );
  }

  await sprites.putService({
    name: sprite.name,
    serviceName: T3_SERVICE_NAME,
    cmd: "bash",
    args: [REMOTE_RUN_T3_PATH],
    dir: "/home/sprite/workspace",
    httpPort: T3_SERVICE_PORT,
  });

  const healthWait = await sprites.exec({
    name: sprite.name,
    cmd: [
      "bash",
      "-c",
      `export HOME=/home/sprite PATH="$HOME/.local/bin:$PATH"; for _ in $(seq 1 20); do curl -fsS --max-time 2 http://127.0.0.1:${T3_SERVICE_PORT}${T3_HEALTH_PATH} >/dev/null && t3 --version && exit 0; sleep 0.5; done; exit 1`,
    ],
  });
  if (healthWait.exitCode !== 0) {
    throw new Error(`Warm pool Sprite ${sprite.name} failed T3 health check`);
  }
  const t3Version = healthWait.stdout.trim().split("\n").at(-1)?.trim() || "t3";

  const checkpoint = await sprites.createCheckpoint(sprite.name, `baseline (${t3Version})`);
  const now = new Date().toISOString();

  await deps.db
    .prepare(
      `INSERT INTO warm_sprites
        (sprite_name, package, sprite_url, t3_version, baseline_checkpoint_id, status, created_at)
       VALUES (?, 't3code', ?, ?, ?, 'ready', ?)`,
    )
    .bind(sprite.name, sprite.url, t3Version, checkpoint.id, now)
    .run();

  return {
    sprite_name: sprite.name,
    package: "t3code",
    sprite_url: sprite.url,
    t3_version: t3Version,
    baseline_checkpoint_id: checkpoint.id,
    status: "ready",
    claimed_by_handle: null,
    created_at: now,
    claimed_at: null,
  };
}

/** Atomically claims one ready standby Sprite for an incoming customer handle. */
export async function claimWarmSprite(
  db: cf.D1Database,
  handle: string,
  pkg = "t3code",
): Promise<WarmSpriteRow | null> {
  const candidates = await db
    .prepare(
      "SELECT * FROM warm_sprites WHERE package = ? AND status = 'ready' ORDER BY created_at ASC LIMIT 3",
    )
    .bind(pkg)
    .all<WarmSpriteRow>();

  const now = new Date().toISOString();
  for (const row of candidates.results ?? []) {
    const claimed = await db
      .prepare(
        "UPDATE warm_sprites SET status = 'claimed', claimed_by_handle = ?, claimed_at = ? WHERE sprite_name = ? AND status = 'ready'",
      )
      .bind(handle, now, row.sprite_name)
      .run();
    if ((claimed.meta?.changes ?? 0) > 0) {
      return {
        ...row,
        status: "claimed",
        claimed_by_handle: handle,
        claimed_at: now,
      };
    }
  }
  return null;
}

/** Top up the warm pool by 1 Sprite if below `targetSize`. */
export async function replenishWarmPoolIfNeeded(
  deps: WarmPoolDeps,
  targetSize = TARGET_WARM_POOL_SIZE,
): Promise<void> {
  const countRow = await deps.db
    .prepare("SELECT COUNT(*) as total FROM warm_sprites WHERE status = 'ready'")
    .first<{ total: number }>();
  const readyCount = countRow?.total ?? 0;
  if (readyCount >= targetSize) return;
  await createWarmStandbySprite(deps);
}
