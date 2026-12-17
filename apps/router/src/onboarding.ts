import type * as cf from "@cloudflare/workers-types";
import {
  MACHINE_TIER_SPECS,
  type MachineTier,
  type SubscriptionStatus,
  T3_ADD_ENVIRONMENT_URL,
  buildDirectPairUrl,
  type TenantRouteRecord,
  isSubscriptionEntitled,
  routeKeyForHandle,
  spriteNameForHandle,
} from "@turbostart/core";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  isEmailTransportConfigured,
  normalizeEmail,
  randomHex,
  resolveAppHost,
  sendServerReadyEmail,
  sha256Hex,
} from "./auth.ts";
import {
  DEFAULT_AGENTS_MD,
  GOLDEN_T3_HEALTH_CHECK,
  GOLDEN_T3_VERSION,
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
  shellQuote,
} from "./blueprint.ts";
import { syncPrivateServer } from "./credentials.ts";
import { writeOriginSecretFile } from "./origin-hardening.ts";
import { privateServerClient } from "./private-server.ts";
import { serverUpdate, updateInstance } from "./server-updates.ts";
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
  | "deleting"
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
  readonly machine_tier: MachineTier;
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
  readonly credentialsKey?: string;
  readonly kv: cf.KVNamespace;
  readonly db: cf.D1Database;
  readonly baseDomain: string;
  readonly flyApiToken?: string;
  readonly sprites2ApiToken?: string;
  readonly flyOrg: string;
  readonly stage?: string;
  readonly sendEmailBinding?: cf.SendEmail;
  readonly emailSendingDomain?: string;
  readonly resendApiKey?: string;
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

const PairingCreateOutput = Schema.Struct({
  credential: Schema.NonEmptyString,
  pairUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  expiresAt: Schema.NonEmptyString,
});

export function toPublicOnboardingView(
  row: OnboardingSessionRow,
  baseDomain: string,
  logTail?: string,
): PublicOnboardingView {
  const view: PublicOnboardingView = {
    id: row.id,
    handle: row.handle,
    publicUrl: `https://${row.handle}.${baseDomain}`,
    status: row.status,
    spriteName: row.sprite_name,
    t3Version: row.t3_version,
    baselineCheckpointId: row.baseline_checkpoint_id,
    pairing:
      row.pair_url && row.pair_expires_at
        ? {
            pairUrl: row.pair_url,
            mobileAppLink: T3_ADD_ENVIRONMENT_URL,
            expiresAt: row.pair_expires_at,
          }
        : null,
    errorDetail: row.error_detail,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  return logTail ? { ...view, logTail } : view;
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

function publishedGoldenCheckpoint(db: cf.D1Database, pkg: string) {
  return db
    .prepare(
      "SELECT sprite_name AS spriteName, checkpoint_id AS checkpointId, version FROM golden_checkpoints WHERE package = ?",
    )
    .bind(pkg)
    .first<{
      readonly spriteName: string;
      readonly checkpointId: string;
      readonly version: string;
    }>();
}

// The admin image build publishes a new version only after its health checks pass.
export async function ensureGoldenSprites2Checkpoint(
  db: cf.D1Database,
  sprites2: Sprites2Client,
  pkg = "t3code",
) {
  const existing = await publishedGoldenCheckpoint(db, pkg);
  const version = `t3 v${GOLDEN_T3_VERSION}`;
  const wrapper = buildBootstrapWrapper({
    displayName: "turbostart",
    publicUrl: "",
    ownerEmail: "workspace@turbostart.dev",
  });

  const buildHash = await sha256Hex(
    JSON.stringify([
      version,
      T3_SETUP_SCRIPT,
      TURBOSTART_HOST_PROXY_GO,
      TURBOSTART_RUN_T3_SCRIPT,
      TURBOSTART_KEEPALIVE_SCRIPT,
      DEFAULT_AGENTS_MD,
      wrapper,
    ]),
  );
  if (existing?.version === version) {
    const match = await db
      .prepare(
        "SELECT 1 FROM golden_checkpoints WHERE package=? AND checkpoint_id=? AND build_hash=?",
      )
      .bind(pkg, existing.checkpointId, buildHash)
      .first();
    if (match) return existing;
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
      `sudo chown -R sprite:sprite /home/sprite/.turbostart /home/sprite/workspace 2>/dev/null || true; T3CODE_VERSION=${GOLDEN_T3_VERSION} bash ${REMOTE_WRAPPER_PATH}`,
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

  if (existing) await sprites2.restartService(sprite.name, T3_SERVICE_NAME);
  const health = await sprites2.exec({
    name: sprite.name,
    cmd: ["python3", "-c", GOLDEN_T3_HEALTH_CHECK],
  });
  if (health.exitCode !== 0) {
    throw new Error(`Golden S2 Sprite ${sprite.name} failed T3 or provider health checks`);
  }
  const checkpoint = await sprites2.createCheckpoint(
    sprite.name,
    `golden ${pkg} (${version}, ${buildHash.slice(0, 12)})`,
  );
  const now = new Date().toISOString();

  await db
    .prepare(
      `INSERT INTO golden_checkpoints (package, sprite_name, checkpoint_id, version, updated_at, build_hash)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(package) DO UPDATE SET
        sprite_name = excluded.sprite_name,
        checkpoint_id = excluded.checkpoint_id,
        build_hash = excluded.build_hash,
        version = excluded.version,
        updated_at = excluded.updated_at`,
    )
    .bind(pkg, sprite.name, checkpoint.id, version, now, buildHash)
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
  const parsed = Schema.decodeUnknownOption(PairingCreateOutput)(JSON.parse(rawJson));
  if (Option.isNone(parsed)) {
    throw new Error("t3 auth pairing create returned unexpected output");
  }
  const pairUrl = parsed.value.pairUrl ?? buildDirectPairUrl(publicUrl, parsed.value.credential);
  return { pairUrl, mobileAppLink: T3_ADD_ENVIRONMENT_URL, expiresAt: parsed.value.expiresAt };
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
  const parsed = Schema.decodeUnknownOption(PairingCreateOutput)(JSON.parse(rawJson));
  if (Option.isNone(parsed)) {
    throw new Error("Warm Sprite pairing returned unexpected output");
  }
  const pairUrl =
    parsed.value.pairUrl ?? buildDirectPairUrl(input.publicUrl, parsed.value.credential);
  return { pairUrl, mobileAppLink: T3_ADD_ENVIRONMENT_URL, expiresAt: parsed.value.expiresAt };
}

async function persistReadyInstance(
  deps: OnboardingDeps,
  initial: OnboardingSessionRow,
  ready: {
    readonly spriteName: string;
    readonly spriteUrl: string;
    readonly publicUrl: string;
    readonly provider?: "fly-sprite" | "fly-sprite-v2";
    readonly originSecret?: string;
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
        subscription_status = CASE
          WHEN organizations.stripe_subscription_id IS NULL AND organizations.subscription_status = 'inactive' THEN 'active'
          ELSE organizations.subscription_status END,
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
    .prepare(
      `SELECT id, name, owner_email, subscription_status,
              (SELECT COUNT(*) FROM onboarding_sessions WHERE stripe_session_id = ?) AS checkout_size
       FROM organizations WHERE slug = ?`,
    )
    .bind(initial.stripe_session_id, initial.org_slug)
    .first<{
      id: string;
      name: string;
      owner_email: string;
      subscription_status: SubscriptionStatus;
      checkout_size: number;
    }>();

  if (!orgRow || (!initial.promo_code && !isSubscriptionEntitled(orgRow.subscription_status))) {
    throw new Error("Check your subscription in the dashboard before resuming setup.");
  }
  await deps.db
    .prepare(
      `INSERT OR IGNORE INTO members (id, org_id, email, role, created_at)
         VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      orgRow.id,
      initial.owner_email.trim().toLowerCase(),
      orgRow.owner_email === initial.owner_email ? "owner" : "member",
      now,
    )
    .run();

  await deps.db
    .prepare(
      `INSERT INTO instances
          (id, org_id, owner_email, handle, display_name, provider, machine_tier, sprite_name, sprite_url, public_url, status, last_checkpoint_id, t3_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?)
         ON CONFLICT(handle) DO UPDATE SET
          credentials_version=CASE WHEN instances.sprite_name=excluded.sprite_name THEN instances.credentials_version ELSE 0 END,
          provider = excluded.provider,
          machine_tier = excluded.machine_tier,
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
      initial.machine_tier,
      ready.spriteName,
      ready.spriteUrl,
      ready.publicUrl,
      ready.checkpointId,
      ready.t3Version,
      now,
      now,
    )
    .run();

  const baseRoute: TenantRouteRecord = {
    handle: initial.handle,
    orgSlug: initial.org_slug,
    spriteName: ready.spriteName,
    spriteUrl: ready.spriteUrl,
    status: "active",
    updatedAt: now,
  };
  const routeRecord: TenantRouteRecord = ready.originSecret
    ? { ...baseRoute, originSecret: ready.originSecret }
    : baseRoute;
  await deps.kv.put(routeKeyForHandle(initial.handle), JSON.stringify(routeRecord));

  const transition = await deps.db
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
       WHERE id = ? AND status != 'ready'`,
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

  if (initial.stripe_session_id && transition.meta.changes) {
    await deps.db
      .prepare(
        "UPDATE subscription_checkouts SET ready_at = ? WHERE stripe_session_id = ? AND ready_at IS NULL",
      )
      .bind(now, initial.stripe_session_id)
      .run();

    // The first successful setup may be a retry after the original webhook returned.
    const transport = {
      sendEmailBinding: deps.sendEmailBinding,
      sendingDomain: deps.emailSendingDomain,
      resendApiKey: deps.resendApiKey,
    };
    const ownServer = normalizeEmail(initial.owner_email) === orgRow.owner_email;
    if (isEmailTransportConfigured(transport) && (!ownServer || orgRow.checkout_size === 1)) {
      await sendServerReadyEmail({
        transport,
        toEmail: initial.owner_email,
        invitedByEmail: ownServer ? undefined : orgRow.owner_email,
        teamName: orgRow.name,
        handle: initial.handle,
        publicUrl: ready.publicUrl,
        baseDomain: deps.baseDomain,
        appHost: resolveAppHost(deps.baseDomain, deps.stage),
      }).catch(() => console.warn("Server ready email delivery failed", initial.id));
    }
  }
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
  if (
    initial.status === "ready" ||
    initial.status === "awaiting_payment" ||
    initial.status === "deleting"
  ) {
    return initial;
  }

  const sprites = getActiveSpritesClient(deps);
  const tenantDomain = resolveAppHost(deps.baseDomain, deps.stage);
  const publicUrl = `https://${initial.handle}.${tenantDomain}`;
  const canary = tenantDomain !== deps.baseDomain;

  try {
    // Sprites 2 path: fork straight from one golden checkpoint (up to 10,000 forks, no warm pool needed).
    if (sprites instanceof Sprites2Client) {
      // A paid signup should never trigger an upgrade or race an in-progress image build.
      const golden =
        (await publishedGoldenCheckpoint(deps.db, "t3code")) ??
        (await ensureGoldenSprites2Checkpoint(deps.db, sprites));
      const targetName =
        initial.sprite_name ??
        `${spriteNameForHandle(initial.handle, canary ? "ts-canary" : "ts")}-${initial.id.slice(0, 8)}`;

      const labels = [
        "turbostart",
        "org-" + initial.org_slug,
        "handle-" + initial.handle,
        "tier-" + initial.machine_tier,
      ];
      const forked =
        (await sprites.getSprite(targetName)) ??
        (await sprites.forkFromCheckpoint({
          sourceName: golden.spriteName,
          checkpointId: golden.checkpointId,
          newSpriteName: targetName,
          labels,
          publicUrl: true,
        }));

      // Persist the fork before configuration so cleanup can remove a partially set up VM.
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

      // The fork inherits the golden image's limits until its first boot.
      if (initial.machine_tier !== "starter") {
        await sprites.updateSpriteConfig(
          forked.name,
          labels,
          MACHINE_TIER_SPECS[initial.machine_tier],
        );
      }

      // The inherited host proxy only accepts single-label tenants under its configured domain.
      if (canary) {
        await sprites.putService({
          name: forked.name,
          serviceName: T3_SERVICE_NAME,
          cmd: "env",
          args: [`TURBOSTART_BASE_DOMAIN=${tenantDomain}`, "bash", REMOTE_RUN_T3_PATH],
          httpPort: T3_SERVICE_PORT,
        });
      }

      const originSecret = randomHex(32);
      const [pairing] = await Promise.all([
        personalizeAndMintOnWarmSprite(sprites, {
          spriteName: forked.name,
          displayName: initial.display_name,
          ownerEmail: initial.owner_email,
          publicUrl,
        }),
        writeOriginSecretFile(sprites, forked.name, originSecret),
      ]);

      // Published checkpoints may predate the current sleep policy.
      await sprites.configureSleep(forked.name, initial.handle, tenantDomain, false);

      const readySession = await persistReadyInstance(deps, initial, {
        spriteName: forked.name,
        spriteUrl: forked.url,
        publicUrl,
        provider: "fly-sprite-v2",
        originSecret,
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

      await syncPrivateServer(deps, initial.handle, forked.name).catch(() => undefined);
      return readySession;
    }

    if (initial.machine_tier !== "starter") throw new Error("This server size requires Sprites 2.");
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

        const originSecret = randomHex(32);
        const [pairing] = await Promise.all([
          personalizeAndMintOnWarmSprite(sprites, {
            spriteName: warm.sprite_name,
            displayName: initial.display_name,
            ownerEmail: initial.owner_email,
            publicUrl,
          }),
          writeOriginSecretFile(sprites, warm.sprite_name, originSecret),
        ]);

        const readySession = await persistReadyInstance(deps, initial, {
          spriteName: warm.sprite_name,
          spriteUrl: warm.sprite_url,
          publicUrl,
          originSecret,
          checkpointId: warm.baseline_checkpoint_id,
          t3Version: warm.t3_version,
          pairing,
        });

        await syncPrivateServer(deps, initial.handle, warm.sprite_name).catch(() => undefined);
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

    const spriteName =
      initial.sprite_name ?? spriteNameForHandle(initial.handle, canary ? "ts-canary" : "ts");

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

    const originSecret = randomHex(32);
    await writeOriginSecretFile(sprites, sprite.name, originSecret);

    const [checkpoint, pairing] = await Promise.all([
      sprites.createCheckpoint(sprite.name, `baseline (${t3Version})`),
      mintPairingOnSprite(sprites, sprite.name, publicUrl),
    ]);

    const readySession = await persistReadyInstance(deps, initial, {
      spriteName: sprite.name,
      spriteUrl: sprite.url,
      publicUrl,
      originSecret,
      checkpointId: checkpoint.id,
      t3Version,
      pairing,
    });
    await syncPrivateServer(deps, initial.handle, sprite.name).catch(() => undefined);
    return readySession;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return markFailed(deps.db, sessionId, detail);
  }
}

export class SetupBusyError extends Error {}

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
  const tenantDomain = resolveAppHost(deps.baseDomain, deps.stage);
  const spriteName =
    session.sprite_name ??
    spriteNameForHandle(session.handle, tenantDomain === deps.baseDomain ? "ts" : "ts-canary");
  const publicUrl = `https://${session.handle}.${tenantDomain}`;

  if (action === "retry") {
    if (session.status !== "failed") throw new Error("Only failed setups can be retried.");
    const now = new Date().toISOString();
    const claim = await deps.db
      .prepare(
        `UPDATE onboarding_sessions SET status = 'creating_sprite', error_detail = NULL, updated_at = ?
         WHERE id = ? AND status = 'failed' AND NOT EXISTS (
           SELECT 1 FROM billing_locks l JOIN organizations o ON o.id = l.org_id
           WHERE o.slug = onboarding_sessions.org_slug AND l.expires_at > unixepoch()
         )`,
      )
      .bind(now, session.id)
      .run();
    if (!claim.meta.changes)
      throw new SetupBusyError("Setup or billing is already updating. Try again shortly.");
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
      message: "Your new pairing link is ready.",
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
    const instance = await deps.db
      .prepare(`SELECT i.id,i.org_id,i.handle,i.sprite_name,i.provider FROM instances i
      JOIN organizations o ON o.id=i.org_id WHERE i.handle=? AND i.sprite_name=? AND o.slug=? AND i.status!='deleted'`)
      .bind(session.handle, spriteName, session.org_slug)
      .first<{
        id: string;
        org_id: string;
        handle: string;
        sprite_name: string;
        provider: string;
      }>();
    if (!instance) throw new Error("Server changed. Reload your dashboard.");
    const client = await privateServerClient(deps, session.org_slug, instance);
    if (!client) throw new Error("Couldn’t verify this server’s workspace.");
    const result = await updateInstance(deps.db, client, instance, serverUpdate);
    if (result.status !== "verified") throw new Error(result.reason);
    return {
      ok: true,
      message: "Running " + result.version + ".",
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
  if (!(await syncPrivateServer(deps, session.handle, spriteName, true)))
    await sprites.restartService(spriteName, T3_SERVICE_NAME);
  return {
    ok: true,
    message: `Rewound disk to ${checkpointId} in ${Date.now() - startedAt} ms.`,
    latencyMs: Date.now() - startedAt,
    session,
  };
}
