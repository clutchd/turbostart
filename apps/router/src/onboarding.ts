import type * as cf from "@cloudflare/workers-types";
import {
  MACHINE_TIER_SPECS,
  MAX_STANDBY_SPRITE_NAME_LENGTH,
  T3_ADD_ENVIRONMENT_URL,
  buildDirectPairUrl,
  type StandbyRelayRecord,
  type TenantRouteRecord,
  isSubscriptionEntitled,
  routeKeyForHandle,
  spriteNameForHandle,
  sprites2NameForSession,
  standbyKeyForSprite,
} from "@turbostart/core";
import { type DatabaseRow, databaseFields } from "@turbostart/core/fields";
import {
  billingLocks,
  goldenCheckpoints,
  instances,
  members,
  onboardingSessions,
  organizations,
  subscriptionCheckouts,
} from "@turbostart/core/schema";
import { and, eq, gt, isNull, ne, notExists, sql } from "drizzle-orm";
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
  T3_LOCAL_PORT,
  T3_SERVICE_PORT,
  T3_SETUP_SCRIPT,
  TURBOSTART_HOST_PROXY_GO,
  TURBOSTART_KEEPALIVE_SCRIPT,
  TURBOSTART_RUN_T3_SCRIPT,
  buildBootstrapWrapper,
  shellQuote,
} from "./blueprint.ts";
import { syncPrivateServer } from "./credentials.ts";
import { excluded, operationError, type Database } from "./database.ts";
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

export type OnboardingSessionRow = DatabaseRow<typeof onboardingSessions>;
export type OnboardingStatus = OnboardingSessionRow["status"];

export interface OnboardingDeps {
  readonly commerce?: import("./commerce.ts").BloodCommerce;
  readonly credentialsKey?: string;
  readonly kv: cf.KVNamespace;
  readonly db: Database;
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

function publishedGoldenCheckpoint(db: Database, pkg: string) {
  return db
    .select({
      spriteName: goldenCheckpoints.spriteName,
      checkpointId: goldenCheckpoints.checkpointId,
      version: goldenCheckpoints.version,
    })
    .from(goldenCheckpoints)
    .where(eq(goldenCheckpoints.package, pkg))
    .limit(1)
    .get();
}

// The admin image build publishes a new version only after its health checks pass.
export async function ensureGoldenSprites2Checkpoint(
  db: Database,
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
      .select({ one: sql`1` })
      .from(goldenCheckpoints)
      .where(
        and(
          eq(goldenCheckpoints.package, pkg),
          eq(goldenCheckpoints.checkpointId, existing.checkpointId),
          eq(goldenCheckpoints.buildHash, buildHash),
        ),
      )
      .limit(1)
      .get();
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
    .insert(goldenCheckpoints)
    .values({
      package: pkg,
      spriteName: sprite.name,
      checkpointId: checkpoint.id,
      version,
      updatedAt: now,
      buildHash,
    })
    .onConflictDoUpdate({
      target: goldenCheckpoints.package,
      set: {
        spriteName: excluded(goldenCheckpoints.spriteName),
        checkpointId: excluded(goldenCheckpoints.checkpointId),
        buildHash: excluded(goldenCheckpoints.buildHash),
        version: excluded(goldenCheckpoints.version),
        updatedAt: excluded(goldenCheckpoints.updatedAt),
      },
    })
    .run();

  return { spriteName: sprite.name, checkpointId: checkpoint.id, version };
}

async function reloadSession(db: Database, id: string): Promise<OnboardingSessionRow> {
  const row = await db
    .select(databaseFields(onboardingSessions))
    .from(onboardingSessions)
    .where(eq(onboardingSessions.id, id))
    .limit(1)
    .get();
  if (!row) throw new Error("Onboarding session disappeared");
  return row;
}

async function markFailed(db: Database, id: string, detail: string): Promise<OnboardingSessionRow> {
  const now = new Date().toISOString();
  await db
    .update(onboardingSessions)
    .set({ status: "failed", errorDetail: detail.slice(0, 1000), updatedAt: now })
    .where(eq(onboardingSessions.id, id))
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
    readonly relayHost?: string;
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
    .insert(organizations)
    .values({
      id: crypto.randomUUID(),
      slug: initial.org_slug,
      name: initial.display_name,
      kind: initial.plan === "business" ? "business" : "personal",
      ownerEmail: initial.owner_email,
      subscriptionStatus: "active",
      maxInstances: null,
      defaultMachineTier: "starter",
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: organizations.slug,
      set: {
        subscriptionStatus: sql`CASE WHEN ${organizations.stripeSubscriptionId} IS NULL AND ${organizations.subscriptionStatus} = 'inactive' THEN 'active' ELSE ${organizations.subscriptionStatus} END`,
        updatedAt: excluded(organizations.updatedAt),
      },
    })
    .run();

  const orgRow = await deps.db
    .select({
      id: organizations.id,
      name: organizations.name,
      owner_email: organizations.ownerEmail,
      subscription_status: organizations.subscriptionStatus,
      checkout_size:
        initial.stripe_session_id === null
          ? sql<number>`0`
          : deps.db.$count(
              onboardingSessions,
              eq(onboardingSessions.stripeSessionId, initial.stripe_session_id),
            ),
    })
    .from(organizations)
    .where(eq(organizations.slug, initial.org_slug))
    .limit(1)
    .get();

  if (!orgRow || (!initial.promo_code && !isSubscriptionEntitled(orgRow.subscription_status))) {
    throw new Error("Check your subscription in the dashboard before resuming setup.");
  }
  await deps.db
    .insert(members)
    .values({
      id: crypto.randomUUID(),
      orgId: orgRow.id,
      email: initial.owner_email.trim().toLowerCase(),
      role: orgRow.owner_email === initial.owner_email ? "owner" : "member",
      createdAt: now,
    })
    .onConflictDoNothing()
    .run();

  await deps.db
    .insert(instances)
    .values({
      id: crypto.randomUUID(),
      orgId: orgRow.id,
      ownerEmail: initial.owner_email,
      handle: initial.handle,
      displayName: initial.display_name,
      provider: ready.provider ?? "fly-sprite",
      machineTier: initial.machine_tier,
      spriteName: ready.spriteName,
      spriteUrl: ready.spriteUrl,
      publicUrl: ready.publicUrl,
      status: "running",
      lastCheckpointId: ready.checkpointId,
      t3Version: ready.t3Version,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: instances.handle,
      set: {
        credentialsVersion: sql`CASE WHEN ${instances.spriteName} = ${excluded(instances.spriteName)} THEN ${instances.credentialsVersion} ELSE 0 END`,
        provider: excluded(instances.provider),
        machineTier: excluded(instances.machineTier),
        spriteName: excluded(instances.spriteName),
        spriteUrl: excluded(instances.spriteUrl),
        status: "running",
        lastCheckpointId: excluded(instances.lastCheckpointId),
        t3Version: excluded(instances.t3Version),
        updatedAt: excluded(instances.updatedAt),
      },
    })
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
  if (ready.relayHost) {
    const standbyRecord: StandbyRelayRecord = {
      spriteName: ready.spriteName,
      relayHost: ready.relayHost,
      updatedAt: now,
    };
    await deps.kv.put(standbyKeyForSprite(ready.spriteName), JSON.stringify(standbyRecord));
  }

  const transition = await deps.db
    .update(onboardingSessions)
    .set({
      status: "ready",
      spriteName: ready.spriteName,
      spriteUrl: ready.spriteUrl,
      baselineCheckpointId: ready.checkpointId,
      t3Version: ready.t3Version,
      pairUrl: ready.pairing.pairUrl,
      mobileAppLink: ready.pairing.mobileAppLink,
      pairExpiresAt: ready.pairing.expiresAt,
      errorDetail: null,
      updatedAt: now,
    })
    .where(and(eq(onboardingSessions.id, initial.id), ne(onboardingSessions.status, "ready")))
    .run();

  if (initial.stripe_session_id && transition.meta.changes) {
    await deps.db
      .update(subscriptionCheckouts)
      .set({ readyAt: now })
      .where(
        and(
          eq(subscriptionCheckouts.stripeSessionId, initial.stripe_session_id),
          isNull(subscriptionCheckouts.readyAt),
        ),
      )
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
      const plan = deps.commerce?.fork({
        id: initial.id,
        handle: initial.handle,
        org: initial.org_slug,
        tier: initial.machine_tier,
        checkpoint: golden.checkpointId,
      });
      const targetName =
        initial.sprite_name ??
        plan?.name ??
        sprites2NameForSession(initial.handle, initial.id, canary);
      if (
        plan &&
        (!canary ||
          targetName !== plan.name ||
          !plan.name.startsWith("ts-canary-") ||
          plan.checkpoint !== golden.checkpointId)
      ) {
        throw new Error("Invalid Canary provisioning plan.");
      }
      const labels = plan?.labels ?? [
        "turbostart",
        "org-" + initial.org_slug,
        "handle-" + initial.handle,
        "tier-" + initial.machine_tier,
      ];
      const forked =
        (await sprites.getSprite(targetName)) ??
        (await sprites.forkFromCheckpoint({
          sourceName: golden.spriteName,
          checkpointId: plan?.checkpoint ?? golden.checkpointId,
          newSpriteName: targetName,
          labels,
          publicUrl: plan?.publicUrl ?? true,
        }));

      // Persist the fork before configuration so cleanup can remove a partially set up VM.
      await deps.db
        .update(onboardingSessions)
        .set({
          status: "starting_t3",
          spriteName: forked.name,
          spriteUrl: forked.url,
          t3Version: golden.version,
          baselineCheckpointId: golden.checkpointId,
          errorDetail: null,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(onboardingSessions.id, sessionId))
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

      // Install the standby relay + 60s idle policy; legacy oversized retry names fall back to legacy sleep.
      let relayHost: string | undefined;
      if (forked.name.length <= MAX_STANDBY_SPRITE_NAME_LENGTH) {
        relayHost = (
          await sprites.configureStandby(
            forked.name,
            initial.handle,
            tenantDomain,
            false,
            plan ||
              ((deps.stage === "prod" || deps.stage === "production") &&
                tenantDomain === "turbostart.dev" &&
                forked.name === sprites2NameForSession(initial.handle, initial.id, false))
              ? deps.kv
              : undefined,
          )
        ).relayHost;
      } else {
        await sprites.configureSleep(forked.name, initial.handle, tenantDomain, false);
      }

      const readySession = await persistReadyInstance(deps, initial, {
        spriteName: forked.name,
        spriteUrl: forked.url,
        publicUrl,
        provider: "fly-sprite-v2",
        originSecret,
        relayHost,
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
            .update(instances)
            .set({ lastCheckpointId: baseline.id, updatedAt: now })
            .where(eq(instances.handle, initial.handle))
            .run(),
          deps.db
            .update(onboardingSessions)
            .set({ baselineCheckpointId: baseline.id, updatedAt: now })
            .where(eq(onboardingSessions.id, initial.id))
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
          .update(onboardingSessions)
          .set({
            status: "starting_t3",
            spriteName: warm.sprite_name,
            spriteUrl: warm.sprite_url,
            t3Version: warm.t3_version,
            baselineCheckpointId: warm.baseline_checkpoint_id,
            errorDetail: null,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(onboardingSessions.id, sessionId))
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
      .update(onboardingSessions)
      .set({
        status: "bootstrapping",
        spriteName: sprite.name,
        spriteUrl: sprite.url,
        errorDetail: null,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(onboardingSessions.id, sessionId))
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
      .update(onboardingSessions)
      .set({ status: "starting_t3", t3Version, updatedAt: new Date().toISOString() })
      .where(eq(onboardingSessions.id, sessionId))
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
        `for _ in $(seq 1 20); do curl -fsS --max-time 2 http://127.0.0.1:${T3_LOCAL_PORT}${T3_HEALTH_PATH} >/dev/null && exit 0; sleep 0.5; done; exit 1`,
      ],
    });
    if (healthWait.exitCode !== 0) {
      return markFailed(deps.db, sessionId, "T3 Code service did not become healthy.");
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
    const detail = operationError(error);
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
      .update(onboardingSessions)
      .set({ status: "creating_sprite", errorDetail: null, updatedAt: now })
      .where(
        and(
          eq(onboardingSessions.id, session.id),
          eq(onboardingSessions.status, "failed"),
          notExists(
            deps.db
              .select({ one: sql`1` })
              .from(billingLocks)
              .innerJoin(organizations, eq(organizations.id, billingLocks.orgId))
              .where(
                and(
                  eq(organizations.slug, onboardingSessions.orgSlug),
                  gt(billingLocks.expiresAt, sql`UNIXEPOCH()`),
                ),
              ),
          ),
        ),
      )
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
      .update(onboardingSessions)
      .set({
        pairUrl: pairing.pairUrl,
        mobileAppLink: pairing.mobileAppLink,
        pairExpiresAt: pairing.expiresAt,
        updatedAt: now,
      })
      .where(eq(onboardingSessions.id, session.id))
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
        `curl -fsS --max-time 3 http://127.0.0.1:${T3_LOCAL_PORT}${T3_HEALTH_PATH} >/dev/null && echo ok`,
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
      .select({
        id: instances.id,
        org_id: instances.orgId,
        handle: instances.handle,
        sprite_name: instances.spriteName,
        provider: instances.provider,
      })
      .from(instances)
      .innerJoin(organizations, eq(organizations.id, instances.orgId))
      .where(
        and(
          eq(instances.handle, session.handle),
          eq(instances.spriteName, spriteName),
          eq(organizations.slug, session.org_slug),
          ne(instances.status, "deleted"),
        ),
      )
      .limit(1)
      .get();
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
