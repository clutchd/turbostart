import type * as cf from "@cloudflare/workers-types";
import { type TenantRouteRecord, routeKeyForHandle, spriteNameForHandle } from "@turbostart/core";
import {
  DEFAULT_AGENTS_MD,
  KEEPALIVE_SERVICE_NAME,
  REMOTE_DONE_PATH,
  REMOTE_HOST_PROXY_SRC,
  REMOTE_KEEPALIVE_PATH,
  REMOTE_LOG_PATH,
  REMOTE_RUN_T3_PATH,
  REMOTE_SETUP_PATH,
  REMOTE_WRAPPER_PATH,
  T3_HEALTH_PATH,
  T3_SERVICE_NAME,
  T3_SERVICE_PORT,
  T3_SETUP_SCRIPT,
  TURBOSTART_HOST_PROXY_GO,
  TURBOSTART_KEEPALIVE_SCRIPT,
  TURBOSTART_RUN_T3_SCRIPT,
  buildBootstrapWrapper,
  buildDirectPairUrl,
  buildMobileAppPairLink,
  shellQuote,
} from "./blueprint.ts";
import { WorkerSpritesClient } from "./sprites-worker.ts";
import {
  DEFAULT_SPRITE_IDLE_TIMEOUT_MS,
  DEFAULT_SPRITE_MAX_CPUS,
  DEFAULT_SPRITE_MAX_RAM_GB,
  Sprites2Client,
} from "./sprites2-worker.ts";
import { claimWarmSprite, replenishWarmPoolIfNeeded } from "./warm-pool.ts";

export type OnboardingStatus =
  | "awaiting_payment"
  | "creating_sprite"
  | "bootstrapping"
  | "starting_t3"
  | "ready"
  | "failed";

export interface OnboardingSessionRow {
  readonly id: string;
  readonly access_token: string;
  readonly handle: string;
  readonly display_name: string;
  readonly owner_email: string;
  readonly org_slug: string;
  readonly plan: string;
  readonly promo_code: string | null;
  readonly stripe_session_id: string | null;
  readonly status: OnboardingStatus;
  readonly sprite_name: string | null;
  readonly sprite_url: string | null;
  readonly baseline_checkpoint_id: string | null;
  readonly t3_version: string | null;
  readonly pair_url: string | null;
  readonly mobile_app_link: string | null;
  readonly pair_expires_at: string | null;
  readonly error_detail: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface OnboardingDeps {
  readonly kv: cf.KVNamespace;
  readonly db: cf.D1Database;
  readonly baseDomain: string;
  readonly flyApiToken?: string;
  readonly sprites2ApiToken?: string;
  readonly flyOrg: string;
  readonly stripeApiKey?: string;
  readonly stripePriceId?: string;
}

export interface PublicOnboardingView {
  readonly id: string;
  readonly handle: string;
  readonly publicUrl: string;
  readonly status: OnboardingStatus;
  readonly spriteName: string | null;
  readonly t3Version: string | null;
  readonly baselineCheckpointId: string | null;
  readonly pairing: {
    readonly pairUrl: string;
    readonly mobileAppLink: string;
    readonly expiresAt: string;
  } | null;
  readonly errorDetail: string | null;
  readonly logTail?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export function toPublicOnboardingView(
  row: OnboardingSessionRow,
  baseDomain: string,
  logTail?: string,
): PublicOnboardingView {
  return {
    id: row.id,
    handle: row.handle,
    publicUrl: `https://${row.handle}.${baseDomain}`,
    status: row.status,
    spriteName: row.sprite_name,
    t3Version: row.t3_version,
    baselineCheckpointId: row.baseline_checkpoint_id,
    pairing:
      row.pair_url && row.mobile_app_link && row.pair_expires_at
        ? {
            pairUrl: row.pair_url,
            mobileAppLink: row.mobile_app_link,
            expiresAt: row.pair_expires_at,
          }
        : null,
    errorDetail: row.error_detail,
    ...(logTail ? { logTail } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export type ActiveSpritesClient = WorkerSpritesClient | Sprites2Client;

export function getActiveSpritesClient(deps: OnboardingDeps): ActiveSpritesClient {
  if (deps.sprites2ApiToken && deps.sprites2ApiToken.trim().length > 0) {
    return new Sprites2Client(deps.sprites2ApiToken);
  }
  if (!deps.flyApiToken || deps.flyApiToken.trim().length === 0) {
    throw new Error("Fly Sprites provisioning is not configured on this environment yet.");
  }
  return new WorkerSpritesClient(deps.flyApiToken, deps.flyOrg);
}

/**
 * Ensures one golden Sprites 2 checkpoint exists for `pkg` (`t3code`).
 * Customer signups fork up to 10,000 independent Sprites directly from this checkpoint.
 */
export async function ensureGoldenSprites2Checkpoint(
  db: cf.D1Database,
  sprites2: Sprites2Client,
  pkg = "t3code",
): Promise<{
  readonly spriteName: string;
  readonly checkpointId: string;
  readonly version: string;
}> {
  const existing = await db
    .prepare("SELECT sprite_name, checkpoint_id, version FROM golden_checkpoints WHERE package = ?")
    .bind(pkg)
    .first<{
      readonly sprite_name: string;
      readonly checkpoint_id: string;
      readonly version: string;
    }>();
  if (existing) {
    return {
      spriteName: existing.sprite_name,
      checkpointId: existing.checkpoint_id,
      version: existing.version,
    };
  }

  const goldenName = `ts-golden-${pkg}`;
  const sprite = await sprites2.ensureSprite(
    goldenName,
    ["turbostart", "role-golden", `pkg-${pkg}`],
    {
      publicUrl: false,
      maxCpus: DEFAULT_SPRITE_MAX_CPUS,
      maxRamGb: DEFAULT_SPRITE_MAX_RAM_GB,
      idleTimeoutMs: DEFAULT_SPRITE_IDLE_TIMEOUT_MS,
    },
  );

  const wrapper = buildBootstrapWrapper({
    displayName: "turbostart",
    publicUrl: "",
    ownerEmail: "workspace@turbostart.dev",
  });

  await Promise.all([
    sprites2.writeFile({
      name: sprite.name,
      path: REMOTE_SETUP_PATH,
      content: T3_SETUP_SCRIPT,
      mode: "0755",
    }),
    sprites2.writeFile({
      name: sprite.name,
      path: REMOTE_WRAPPER_PATH,
      content: wrapper,
      mode: "0755",
    }),
    sprites2.writeFile({
      name: sprite.name,
      path: REMOTE_HOST_PROXY_SRC,
      content: TURBOSTART_HOST_PROXY_GO,
      mode: "0644",
    }),
    sprites2.writeFile({
      name: sprite.name,
      path: REMOTE_RUN_T3_PATH,
      content: TURBOSTART_RUN_T3_SCRIPT,
      mode: "0755",
    }),
    sprites2.writeFile({
      name: sprite.name,
      path: REMOTE_KEEPALIVE_PATH,
      content: TURBOSTART_KEEPALIVE_SCRIPT,
      mode: "0755",
    }),
    sprites2.writeFile({
      name: sprite.name,
      path: "/home/sprite/workspace/AGENTS.md",
      content: DEFAULT_AGENTS_MD,
      mode: "0644",
    }),
  ]);

  const boot = await sprites2.exec({
    name: sprite.name,
    cmd: [
      "bash",
      "-c",
      `sudo chown -R sprite:sprite /home/sprite/.turbostart /home/sprite/workspace 2>/dev/null || true; bash ${REMOTE_WRAPPER_PATH}`,
    ],
  });
  if (boot.exitCode !== 0) {
    throw new Error(
      `Golden S2 bootstrap failed (${boot.exitCode}): ${(boot.stderr || boot.stdout).slice(-300)}`,
    );
  }

  await Promise.all([
    sprites2.putService({
      name: sprite.name,
      serviceName: T3_SERVICE_NAME,
      cmd: "bash",
      args: [REMOTE_RUN_T3_PATH],
      dir: "/home/sprite/workspace",
      httpPort: T3_SERVICE_PORT,
    }),
    sprites2.putService({
      name: sprite.name,
      serviceName: KEEPALIVE_SERVICE_NAME,
      cmd: "python3",
      args: [REMOTE_KEEPALIVE_PATH],
      dir: "/home/sprite/workspace",
    }),
  ]);

  const health = await sprites2.exec({
    name: sprite.name,
    cmd: [
      "bash",
      "-c",
      `export HOME=/home/sprite PATH="$HOME/.local/bin:$PATH"; for _ in $(seq 1 20); do curl -fsS --max-time 2 http://127.0.0.1:${T3_SERVICE_PORT}${T3_HEALTH_PATH} >/dev/null && t3 --version && exit 0; sleep 0.5; done; exit 1`,
    ],
  });
  if (health.exitCode !== 0) {
    throw new Error(`Golden S2 Sprite ${sprite.name} failed T3 health check`);
  }
  const version = health.stdout.trim().split("\n").at(-1)?.trim() || "t3";
  const checkpoint = await sprites2.createCheckpoint(sprite.name, `golden ${pkg} (${version})`);
  const now = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO golden_checkpoints (package, sprite_name, checkpoint_id, version, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(package) DO UPDATE SET
        sprite_name = excluded.sprite_name,
        checkpoint_id = excluded.checkpoint_id,
        version = excluded.version,
        updated_at = excluded.updated_at`,
    )
    .bind(pkg, sprite.name, checkpoint.id, version, now)
    .run();

  return { spriteName: sprite.name, checkpointId: checkpoint.id, version };
}

async function reloadSession(db: cf.D1Database, id: string): Promise<OnboardingSessionRow> {
  const row = await db
    .prepare("SELECT * FROM onboarding_sessions WHERE id = ?")
    .bind(id)
    .first<OnboardingSessionRow>();
  if (!row) throw new Error("Onboarding session disappeared");
  return row;
}

async function markFailed(
  db: cf.D1Database,
  id: string,
  detail: string,
): Promise<OnboardingSessionRow> {
  const now = new Date().toISOString();
  await db
    .prepare(
      "UPDATE onboarding_sessions SET status = 'failed', error_detail = ?, updated_at = ? WHERE id = ?",
    )
    .bind(detail.slice(0, 1000), now, id)
    .run();
  return reloadSession(db, id);
}

async function mintPairingOnSprite(
  sprites: ActiveSpritesClient,
  spriteName: string,
  publicUrl: string,
): Promise<{
  readonly pairUrl: string;
  readonly mobileAppLink: string;
  readonly expiresAt: string;
}> {
  // Use plain `bash -c` (non-login) so `.bashrc` never emits warnings to stderr.
  const execResult = await sprites.exec({
    name: spriteName,
    cmd: [
      "bash",
      "-c",
      `export HOME=/home/sprite PATH="$HOME/.local/bin:$PATH"; t3 auth pairing create --base-url ${shellQuote(publicUrl)} --ttl 30m --label ${shellQuote("turbostart onboarding")} --json`,
    ],
  });
  if (execResult.exitCode !== 0) {
    throw new Error(
      `t3 auth pairing create failed (${execResult.exitCode}): ${(execResult.stderr || execResult.stdout).slice(0, 300)}`,
    );
  }
  const rawJson = execResult.stdout.trim();
  if (!rawJson) {
    throw new Error(
      `t3 auth pairing create returned empty output (stderr: ${execResult.stderr.slice(0, 200)})`,
    );
  }
  const parsed = JSON.parse(rawJson) as {
    readonly credential?: string;
    readonly pairUrl?: string;
    readonly expiresAt?: string;
  };
  if (!parsed.credential || !parsed.expiresAt) {
    throw new Error("t3 auth pairing create returned unexpected output");
  }
  const pairUrl = parsed.pairUrl ?? buildDirectPairUrl(publicUrl, parsed.credential);
  const mobileAppLink = buildMobileAppPairLink(pairUrl);
  return { pairUrl, mobileAppLink, expiresAt: parsed.expiresAt };
}

async function personalizeAndMintOnWarmSprite(
  sprites: ActiveSpritesClient,
  input: {
    readonly spriteName: string;
    readonly displayName: string;
    readonly ownerEmail: string;
    readonly publicUrl: string;
  },
): Promise<{
  readonly pairUrl: string;
  readonly mobileAppLink: string;
  readonly expiresAt: string;
}> {
  // Single round-trip personalization + pairing mint on a pre-warmed Sprite (~1-2s total).
  const script = [
    'export HOME=/home/sprite PATH="$HOME/.local/bin:$PATH"',
    `git -C "$HOME/workspace" config user.name ${shellQuote(input.displayName)} || true`,
    `git -C "$HOME/workspace" config user.email ${shellQuote(input.ownerEmail)} || true`,
    `printf '# %s\\n\\nYour managed T3 Code cloud workspace is ready.\\nURL: %s\\n' ${shellQuote(input.displayName)} ${shellQuote(input.publicUrl)} > "$HOME/workspace/README.md"`,
    `t3 environment name ${shellQuote(input.displayName)} >/dev/null 2>&1 || true`,
    `t3 auth pairing create --base-url ${shellQuote(input.publicUrl)} --ttl 30m --label ${shellQuote("turbostart onboarding")} --json`,
  ].join("; ");

  const execResult = await sprites.exec({
    name: input.spriteName,
    cmd: ["bash", "-c", script],
  });
  if (execResult.exitCode !== 0) {
    throw new Error(
      `Warm Sprite personalize+pair failed (${execResult.exitCode}): ${(execResult.stderr || execResult.stdout).slice(0, 300)}`,
    );
  }
  const rawJson = execResult.stdout.trim();
  if (!rawJson) {
    throw new Error(
      `Warm Sprite pairing returned empty output (stderr: ${execResult.stderr.slice(0, 200)})`,
    );
  }
  const parsed = JSON.parse(rawJson) as {
    readonly credential?: string;
    readonly pairUrl?: string;
    readonly expiresAt?: string;
  };
  if (!parsed.credential || !parsed.expiresAt) {
    throw new Error("Warm Sprite pairing returned unexpected output");
  }
  const pairUrl = parsed.pairUrl ?? buildDirectPairUrl(input.publicUrl, parsed.credential);
  const mobileAppLink = buildMobileAppPairLink(pairUrl);
  return { pairUrl, mobileAppLink, expiresAt: parsed.expiresAt };
}

async function persistReadyInstance(
  deps: OnboardingDeps,
  initial: OnboardingSessionRow,
  ready: {
    readonly spriteName: string;
    readonly spriteUrl: string;
    readonly publicUrl: string;
    readonly provider?: "fly-sprite" | "fly-sprite-v2";
    readonly checkpointId: string;
    readonly t3Version: string;
    readonly pairing: {
      readonly pairUrl: string;
      readonly mobileAppLink: string;
      readonly expiresAt: string;
    };
  },
): Promise<OnboardingSessionRow> {
  const now = new Date().toISOString();
  await deps.db
    .prepare(
      `INSERT INTO organizations
        (id, slug, name, kind, owner_email, subscription_status, max_instances, default_machine_tier, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, 'starter', ?, ?)
       ON CONFLICT(slug) DO UPDATE SET
        subscription_status = 'active',
        updated_at = excluded.updated_at`,
    )
    .bind(
      crypto.randomUUID(),
      initial.org_slug,
      initial.display_name,
      initial.plan === "business" ? "business" : "personal",
      initial.owner_email,
      // Every account/team can spin up additional isolated servers without a plan upgrade.
      null,
      now,
      now,
    )
    .run();

  const orgRow = await deps.db
    .prepare("SELECT id FROM organizations WHERE slug = ?")
    .bind(initial.org_slug)
    .first<{ id: string }>();

  if (orgRow) {
    await deps.db
      .prepare(
        `INSERT OR IGNORE INTO members (id, org_id, email, role, created_at)
         VALUES (?, ?, ?, 'owner', ?)`,
      )
      .bind(crypto.randomUUID(), orgRow.id, initial.owner_email.trim().toLowerCase(), now)
      .run();

    await deps.db
      .prepare(
        `INSERT INTO instances
          (id, org_id, owner_email, handle, display_name, provider, machine_tier, sprite_name, sprite_url, public_url, status, last_checkpoint_id, t3_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'starter', ?, ?, ?, 'running', ?, ?, ?, ?)
         ON CONFLICT(handle) DO UPDATE SET
          provider = excluded.provider,
          sprite_name = excluded.sprite_name,
          sprite_url = excluded.sprite_url,
          status = 'running',
          last_checkpoint_id = excluded.last_checkpoint_id,
          t3_version = excluded.t3_version,
          updated_at = excluded.updated_at`,
      )
      .bind(
        crypto.randomUUID(),
        orgRow.id,
        initial.owner_email,
        initial.handle,
        initial.display_name,
        ready.provider ?? "fly-sprite",
        ready.spriteName,
        ready.spriteUrl,
        ready.publicUrl,
        ready.checkpointId,
        ready.t3Version,
        now,
        now,
      )
      .run();
  }

  const routeRecord: TenantRouteRecord = {
    handle: initial.handle,
    orgSlug: initial.org_slug,
    spriteName: ready.spriteName,
    spriteUrl: ready.spriteUrl,
    status: "active",
    updatedAt: now,
  };
  await deps.kv.put(routeKeyForHandle(initial.handle), JSON.stringify(routeRecord));

  await deps.db
    .prepare(
      `UPDATE onboarding_sessions
       SET status = 'ready',
           sprite_name = ?,
           sprite_url = ?,
           baseline_checkpoint_id = ?,
           t3_version = ?,
           pair_url = ?,
           mobile_app_link = ?,
           pair_expires_at = ?,
           error_detail = NULL,
           updated_at = ?
       WHERE id = ?`,
    )
    .bind(
      ready.spriteName,
      ready.spriteUrl,
      ready.checkpointId,
      ready.t3Version,
      ready.pairing.pairUrl,
      ready.pairing.mobileAppLink,
      ready.pairing.expiresAt,
      now,
      initial.id,
    )
    .run();

  return reloadSession(deps.db, initial.id);
}

/**
 * Runs the entire Fly Sprite provisioning flow end-to-end inside Cloudflare's
 * background `waitUntil` context so setup finishes even if the user closes
 * their browser tab immediately. Claims a pre-warmed standby Sprite when
 * available (~2-3s total), falling back to cold provisioning (~15s).
 */
export async function runFullProvisioning(
  sessionId: string,
  deps: OnboardingDeps,
): Promise<OnboardingSessionRow> {
  const initial = await reloadSession(deps.db, sessionId);
  if (initial.status === "ready" || initial.status === "awaiting_payment") {
    return initial;
  }

  const sprites = getActiveSpritesClient(deps);
  const publicUrl = `https://${initial.handle}.${deps.baseDomain}`;

  try {
    // Sprites 2 path: fork straight from one golden checkpoint (up to 10,000 forks, no warm pool needed).
    if (sprites instanceof Sprites2Client) {
      const golden = await ensureGoldenSprites2Checkpoint(deps.db, sprites, "t3code");
      const targetName = initial.sprite_name ?? spriteNameForHandle(initial.handle);

      const forked =
        (await sprites.getSprite(targetName)) ??
        (await sprites.forkFromCheckpoint({
          sourceName: golden.spriteName,
          checkpointId: golden.checkpointId,
          newSpriteName: targetName,
          labels: [
            "turbostart",
            `org-${initial.org_slug}`,
            `handle-${initial.handle}`,
            "tier-starter",
          ],
          publicUrl: true,
        }));

      await deps.db
        .prepare(
          "UPDATE onboarding_sessions SET status = 'starting_t3', sprite_name = ?, sprite_url = ?, t3_version = ?, baseline_checkpoint_id = ?, error_detail = NULL, updated_at = ? WHERE id = ?",
        )
        .bind(
          forked.name,
          forked.url,
          golden.version,
          golden.checkpointId,
          new Date().toISOString(),
          sessionId,
        )
        .run();

      const pairing = await personalizeAndMintOnWarmSprite(sprites, {
        spriteName: forked.name,
        displayName: initial.display_name,
        ownerEmail: initial.owner_email,
        publicUrl,
      });

      const readySession = await persistReadyInstance(deps, initial, {
        spriteName: forked.name,
        spriteUrl: forked.url,
        publicUrl,
        provider: "fly-sprite-v2",
        checkpointId: "v1",
        t3Version: golden.version,
        pairing,
      });

      // Capture the user's personalized baseline checkpoint right after marking them ready.
      const baseline = await sprites
        .createCheckpoint(forked.name, `baseline (${golden.version})`)
        .catch(() => undefined);
      if (baseline) {
        const now = new Date().toISOString();
        await Promise.all([
          deps.db
            .prepare("UPDATE instances SET last_checkpoint_id = ?, updated_at = ? WHERE handle = ?")
            .bind(baseline.id, now, initial.handle)
            .run(),
          deps.db
            .prepare(
              "UPDATE onboarding_sessions SET baseline_checkpoint_id = ?, updated_at = ? WHERE id = ?",
            )
            .bind(baseline.id, now, initial.id)
            .run(),
        ]);
      }

      return readySession;
    }

    // Sprites 1 fast path: claim an already-bootstrapped standby Sprite from the warm pool (~2-3s).
    if (!initial.sprite_name) {
      const warm = await claimWarmSprite(deps.db, initial.handle, "t3code");
      if (warm) {
        await deps.db
          .prepare(
            "UPDATE onboarding_sessions SET status = 'starting_t3', sprite_name = ?, sprite_url = ?, t3_version = ?, baseline_checkpoint_id = ?, error_detail = NULL, updated_at = ? WHERE id = ?",
          )
          .bind(
            warm.sprite_name,
            warm.sprite_url,
            warm.t3_version,
            warm.baseline_checkpoint_id,
            new Date().toISOString(),
            sessionId,
          )
          .run();

        const pairing = await personalizeAndMintOnWarmSprite(sprites, {
          spriteName: warm.sprite_name,
          displayName: initial.display_name,
          ownerEmail: initial.owner_email,
          publicUrl,
        });

        const readySession = await persistReadyInstance(deps, initial, {
          spriteName: warm.sprite_name,
          spriteUrl: warm.sprite_url,
          publicUrl,
          checkpointId: warm.baseline_checkpoint_id,
          t3Version: warm.t3_version,
          pairing,
        });

        // Replenish the standby pool in the tail of the same waitUntil after the user is ready.
        if (deps.flyApiToken) {
          await replenishWarmPoolIfNeeded({
            db: deps.db,
            flyApiToken: deps.flyApiToken,
            flyOrg: deps.flyOrg,
          }).catch(() => undefined);
        }

        return readySession;
      }
    }

    const spriteName = initial.sprite_name ?? spriteNameForHandle(initial.handle);

    // Cold fallback path: create a fresh Sprite, install official t3, snapshot, and pair.
    const sprite = await sprites.ensureSprite(spriteName, [
      "managed-by=turbostart",
      `turbostart.org=${initial.org_slug}`,
      `turbostart.handle=${initial.handle}`,
      "turbostart.tier=starter",
    ]);

    const wrapper = buildBootstrapWrapper({
      displayName: initial.display_name,
      publicUrl,
      ownerEmail: initial.owner_email,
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
        path: REMOTE_KEEPALIVE_PATH,
        content: TURBOSTART_KEEPALIVE_SCRIPT,
        mode: "0755",
      }),
      sprites.writeFile({
        name: sprite.name,
        path: "/home/sprite/workspace/AGENTS.md",
        content: DEFAULT_AGENTS_MD,
        mode: "0644",
      }),
    ]);

    await deps.db
      .prepare(
        "UPDATE onboarding_sessions SET status = 'bootstrapping', sprite_name = ?, sprite_url = ?, error_detail = NULL, updated_at = ? WHERE id = ?",
      )
      .bind(sprite.name, sprite.url, new Date().toISOString(), sessionId)
      .run();

    const bootstrapRes = await sprites.exec({
      name: sprite.name,
      cmd: ["bash", REMOTE_WRAPPER_PATH],
    });
    if (bootstrapRes.exitCode !== 0) {
      const log = await sprites.readFile(sprite.name, REMOTE_LOG_PATH).catch(() => undefined);
      const detail =
        log?.trim().split("\n").slice(-8).join("\n") ||
        bootstrapRes.stderr ||
        bootstrapRes.stdout ||
        `Bootstrap exited with code ${bootstrapRes.exitCode}`;
      return markFailed(deps.db, sessionId, detail);
    }

    const doneText = await sprites.readFile(sprite.name, REMOTE_DONE_PATH).catch(() => undefined);
    const t3Version = doneText?.trim() || "t3";

    await deps.db
      .prepare(
        "UPDATE onboarding_sessions SET status = 'starting_t3', t3_version = ?, updated_at = ? WHERE id = ?",
      )
      .bind(t3Version, new Date().toISOString(), sessionId)
      .run();

    await sprites.putService({
      name: sprite.name,
      serviceName: T3_SERVICE_NAME,
      cmd: "bash",
      args: [REMOTE_RUN_T3_PATH],
      dir: "/home/sprite/workspace",
      httpPort: T3_SERVICE_PORT,
    });
    if (sprites instanceof Sprites2Client) {
      await sprites.putService({
        name: sprite.name,
        serviceName: KEEPALIVE_SERVICE_NAME,
        cmd: "python3",
        args: [REMOTE_KEEPALIVE_PATH],
        dir: "/home/sprite/workspace",
      });
    }

    const healthWait = await sprites.exec({
      name: sprite.name,
      cmd: [
        "bash",
        "-c",
        `for _ in $(seq 1 20); do curl -fsS --max-time 2 http://127.0.0.1:${T3_SERVICE_PORT}${T3_HEALTH_PATH} >/dev/null && exit 0; sleep 0.5; done; exit 1`,
      ],
    });
    if (healthWait.exitCode !== 0) {
      return markFailed(deps.db, sessionId, "T3 Code service did not become healthy on port 3773.");
    }

    const [checkpoint, pairing] = await Promise.all([
      sprites.createCheckpoint(sprite.name, `baseline (${t3Version})`),
      mintPairingOnSprite(sprites, sprite.name, publicUrl),
    ]);

    return persistReadyInstance(deps, initial, {
      spriteName: sprite.name,
      spriteUrl: sprite.url,
      publicUrl,
      checkpointId: checkpoint.id,
      t3Version,
      pairing,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return markFailed(deps.db, sessionId, detail);
  }
}

export async function runOnboardingAction(
  session: OnboardingSessionRow,
  action: "health" | "restart" | "update" | "rollback" | "pair" | "retry",
  deps: OnboardingDeps,
  scheduleBackground?: (task: Promise<unknown>) => void,
): Promise<{
  readonly ok: boolean;
  readonly message: string;
  readonly latencyMs: number;
  readonly session: OnboardingSessionRow;
}> {
  const startedAt = Date.now();
  const sprites = getActiveSpritesClient(deps);
  const spriteName = session.sprite_name ?? spriteNameForHandle(session.handle);
  const publicUrl = `https://${session.handle}.${deps.baseDomain}`;

  if (action === "retry") {
    const now = new Date().toISOString();
    await deps.db
      .prepare(
        "UPDATE onboarding_sessions SET status = 'creating_sprite', error_detail = NULL, updated_at = ? WHERE id = ?",
      )
      .bind(now, session.id)
      .run();
    const refreshed = await reloadSession(deps.db, session.id);
    if (scheduleBackground) {
      scheduleBackground(runFullProvisioning(session.id, deps));
    } else {
      const done = await runFullProvisioning(session.id, deps);
      return {
        ok: done.status === "ready",
        message:
          done.status === "ready" ? "Server is ready." : (done.error_detail ?? "Retry failed."),
        latencyMs: Date.now() - startedAt,
        session: done,
      };
    }
    return {
      ok: true,
      message: "Retrying server setup in the background.",
      latencyMs: Date.now() - startedAt,
      session: refreshed,
    };
  }

  if (action === "pair") {
    const pairing = await mintPairingOnSprite(sprites, spriteName, publicUrl);
    const now = new Date().toISOString();
    await deps.db
      .prepare(
        "UPDATE onboarding_sessions SET pair_url = ?, mobile_app_link = ?, pair_expires_at = ?, updated_at = ? WHERE id = ?",
      )
      .bind(pairing.pairUrl, pairing.mobileAppLink, pairing.expiresAt, now, session.id)
      .run();
    return {
      ok: true,
      message: "Minted a fresh 30-minute pairing QR code.",
      latencyMs: Date.now() - startedAt,
      session: await reloadSession(deps.db, session.id),
    };
  }

  if (action === "health") {
    const probe = await sprites.exec({
      name: spriteName,
      cmd: [
        "bash",
        "-c",
        `curl -fsS --max-time 3 http://127.0.0.1:${T3_SERVICE_PORT}${T3_HEALTH_PATH} >/dev/null && echo ok`,
      ],
    });
    const ok = probe.exitCode === 0;
    const latencyMs = Date.now() - startedAt;
    return {
      ok,
      message: ok
        ? `T3 Code answered healthy in ${latencyMs} ms.`
        : "T3 Code did not answer. Try restarting it.",
      latencyMs,
      session,
    };
  }

  if (action === "restart") {
    await sprites.restartService(spriteName, T3_SERVICE_NAME);
    const latencyMs = Date.now() - startedAt;
    return {
      ok: true,
      message: `Restarted T3 Code in ${latencyMs} ms.`,
      latencyMs,
      session,
    };
  }

  if (action === "update") {
    const updateRes = await sprites.exec({
      name: spriteName,
      cmd: [
        "bash",
        "-c",
        'export HOME=/home/sprite PATH="$HOME/.local/bin:$PATH"; t3 update --yes && t3 --version',
      ],
    });
    if (updateRes.exitCode !== 0) {
      throw new Error(`t3 update failed: ${(updateRes.stderr || updateRes.stdout).slice(0, 240)}`);
    }
    await sprites.restartService(spriteName, T3_SERVICE_NAME);
    const version = updateRes.stdout.trim().split("\n").at(-1) ?? session.t3_version ?? "t3";
    const now = new Date().toISOString();
    await deps.db
      .prepare("UPDATE onboarding_sessions SET t3_version = ?, updated_at = ? WHERE id = ?")
      .bind(version, now, session.id)
      .run();
    return {
      ok: true,
      message: `Updated to ${version}.`,
      latencyMs: Date.now() - startedAt,
      session: await reloadSession(deps.db, session.id),
    };
  }

  // rollback
  const checkpointId = session.baseline_checkpoint_id;
  if (!checkpointId) {
    throw new Error("No baseline snapshot recorded for this server yet.");
  }
  await sprites.restoreCheckpoint(spriteName, checkpointId);
  await sprites.restartService(spriteName, T3_SERVICE_NAME);
  return {
    ok: true,
    message: `Rewound disk to ${checkpointId} in ${Date.now() - startedAt} ms.`,
    latencyMs: Date.now() - startedAt,
    session,
  };
}

async function resolveStripeStarterPriceId(
  stripeApiKey: string,
  explicitPriceId?: string,
): Promise<string> {
  if (explicitPriceId && explicitPriceId.trim().length > 0) {
    return explicitPriceId.trim();
  }
  const res = await fetch("https://api.stripe.com/v1/prices?active=true&type=recurring&limit=20", {
    headers: { authorization: `Bearer ${stripeApiKey}` },
  });
  if (!res.ok) {
    throw new Error(`Stripe price lookup failed (${res.status})`);
  }
  const payload = (await res.json()) as {
    readonly data?: ReadonlyArray<{
      readonly id: string;
      readonly unit_amount?: number | null;
      readonly metadata?: Record<string, string>;
    }>;
  };
  const match =
    payload.data?.find((p) => p.metadata?.tier === "starter" && p.unit_amount === 900) ??
    payload.data?.find((p) => p.metadata?.tier === "starter") ??
    payload.data?.find((p) => p.unit_amount === 900) ??
    payload.data?.[0];
  if (!match) {
    throw new Error("No active Stripe recurring price found.");
  }
  return match.id;
}

export async function createStripeCheckoutSession(input: {
  readonly stripeApiKey: string;
  readonly stripePriceId?: string;
  readonly onboardingId: string;
  readonly accessToken: string;
  readonly handle: string;
  readonly orgSlug: string;
  readonly ownerEmail: string;
  readonly returnOrigin: string;
  readonly quantity?: number;
  readonly successUrl?: string;
  readonly cancelUrl?: string;
  readonly customerId?: string | null;
}): Promise<{ readonly sessionId: string; readonly checkoutUrl: string }> {
  const priceId = await resolveStripeStarterPriceId(input.stripeApiKey, input.stripePriceId);
  const quantity = Math.max(1, Math.min(10, Math.round(input.quantity ?? 1)));
  const successUrl =
    input.successUrl ??
    `${input.returnOrigin}/onboarding?id=${encodeURIComponent(input.onboardingId)}&token=${encodeURIComponent(input.accessToken)}&session_id={CHECKOUT_SESSION_ID}`;
  const cancelUrl = input.cancelUrl ?? `${input.returnOrigin}/?canceled=1`;

  const params: Record<string, string> = {
    mode: "subscription",
    "line_items[0][price]": priceId,
    "line_items[0][quantity]": String(quantity),
    allow_promotion_codes: "true",
    success_url: successUrl,
    cancel_url: cancelUrl,
    "metadata[onboardingId]": input.onboardingId,
    "metadata[handle]": input.handle,
    "metadata[orgSlug]": input.orgSlug,
    "metadata[quantity]": String(quantity),
    "subscription_data[metadata][orgSlug]": input.orgSlug,
    "subscription_data[metadata][handle]": input.handle,
  };
  if (input.customerId) {
    params.customer = input.customerId;
  } else {
    params.customer_email = input.ownerEmail;
  }

  const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      authorization: `Bearer ${input.stripeApiKey}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(params),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Stripe Checkout creation failed (${res.status}): ${text.slice(0, 200)}`);
  }
  const data = (await res.json()) as { readonly id?: string; readonly url?: string };
  if (!data.id || !data.url) {
    throw new Error("Stripe Checkout returned no URL");
  }
  return { sessionId: data.id, checkoutUrl: data.url };
}

export async function inspectStripeCheckoutSession(
  stripeApiKey: string,
  stripeSessionId: string,
): Promise<{
  readonly paid: boolean;
  readonly customerId: string | null;
  readonly subscriptionId: string | null;
  readonly orgSlug: string | null;
}> {
  const res = await fetch(
    `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(stripeSessionId)}`,
    { headers: { authorization: `Bearer ${stripeApiKey}` } },
  );
  if (!res.ok) {
    return { paid: false, customerId: null, subscriptionId: null, orgSlug: null };
  }
  const data = (await res.json()) as {
    readonly payment_status?: string;
    readonly status?: string;
    readonly customer?: string | null;
    readonly subscription?: string | null;
    readonly metadata?: Record<string, string>;
  };
  const paid =
    data.status === "complete" &&
    (data.payment_status === "paid" || data.payment_status === "no_payment_required");
  return {
    paid,
    customerId: typeof data.customer === "string" ? data.customer : null,
    subscriptionId: typeof data.subscription === "string" ? data.subscription : null,
    orgSlug: data.metadata?.orgSlug ?? null,
  };
}

export async function verifyStripeCheckoutPaid(
  stripeApiKey: string,
  stripeSessionId: string,
): Promise<boolean> {
  const info = await inspectStripeCheckoutSession(stripeApiKey, stripeSessionId);
  return info.paid;
}
