import type * as cf from "@cloudflare/workers-types";
import {
  HealthEventInput,
  MachineTier,
  OrganizationKind,
  hostingBudget,
  readSpriteInventory,
  monthlyPriceUsd,
  SubscriptionStatus,
  TEAM_SLUG_PATTERN,
  TenantRouteRecord,
  canOrgProvisionAnotherInstance,
  isSubscriptionEntitled,
  routeKeyForHandle,
  spriteNameForHandle,
  teamSlugError,
  validateHandle,
  validateManagedHandle,
} from "@turbostart/core";
import * as Schema from "effect/Schema";
import { normalizeEmail, resolveAppHost } from "./auth.ts";
import {
  checkoutEnabled,
  fulfillCheckout,
  releaseExpiredCheckout,
  startCheckout,
} from "./checkout.ts";
import { syncPrivateServer } from "./credentials.ts";
import {
  type DashboardDeps,
  corsHeadersForRequest,
  handleDashboardRequest,
} from "./dashboard-api.ts";
import {
  type OnboardingSessionRow,
  SetupBusyError,
  ensureGoldenSprites2Checkpoint,
  runFullProvisioning,
  runOnboardingAction,
  toPublicOnboardingView,
} from "./onboarding.ts";
import { WorkerSpritesClient } from "./sprites-worker.ts";
import { Sprites2Client } from "./sprites2-worker.ts";
import { authorizeSetup } from "./team-access.ts";
import { TARGET_WARM_POOL_SIZE, type WarmSpriteRow, createWarmStandbySprite } from "./warm-pool.ts";
import { verifiedAccount } from "./workos.ts";

export interface ControlPlaneDeps {
  readonly credentialsKey?: string;
  readonly workos?: DashboardDeps["workos"];
  readonly kv: cf.KVNamespace;
  readonly db: cf.D1Database;
  readonly adminToken: string;
  readonly stripeWebhookSecret?: string;
  readonly stripeApiKey?: string;
  readonly testEmails?: readonly string[];
  readonly stripePrices?: DashboardDeps["stripePrices"];
  readonly stripePortalConfigId?: string;
  readonly flyApiToken?: string;
  readonly sprites2ApiToken?: string;
  readonly sendEmailBinding?: cf.SendEmail;
  readonly emailSendingDomain?: string;
  readonly resendApiKey?: string;
  readonly flyOrg?: string;
  readonly stage: string;
  readonly baseDomain: string;
  readonly scheduleBackground?: (task: Promise<unknown>) => void;
}

const CreateOrgPayload = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
  kind: Schema.optional(OrganizationKind),
  ownerEmail: Schema.String,
  subscriptionStatus: Schema.optional(SubscriptionStatus),
  maxInstances: Schema.optional(Schema.NullOr(Schema.Number)),
  defaultMachineTier: Schema.optional(MachineTier),
  defaultSkillsRepo: Schema.optional(Schema.NullOr(Schema.String)),
  stripeCustomerId: Schema.optional(Schema.NullOr(Schema.String)),
});

const PatchOrgPayload = Schema.Struct({
  subscriptionStatus: Schema.optional(SubscriptionStatus),
  maxInstances: Schema.optional(Schema.NullOr(Schema.Number)),
  defaultMachineTier: Schema.optional(MachineTier),
  defaultSkillsRepo: Schema.optional(Schema.NullOr(Schema.String)),
  stripeCustomerId: Schema.optional(Schema.NullOr(Schema.String)),
  stripeSubscriptionId: Schema.optional(Schema.NullOr(Schema.String)),
});

const RegisterInstancePayload = Schema.Struct({
  handle: Schema.String,
  displayName: Schema.String,
  ownerEmail: Schema.String,
  spriteName: Schema.optional(Schema.String),
  spriteUrl: Schema.String,
  machineTier: Schema.optional(MachineTier),
  lastCheckpointId: Schema.optional(Schema.NullOr(Schema.String)),
  t3Version: Schema.optional(Schema.NullOr(Schema.String)),
  bypassBilling: Schema.optional(Schema.Boolean),
});

const PutRoutePayload = Schema.Struct({
  orgSlug: Schema.optional(Schema.String),
  spriteName: Schema.String,
  spriteUrl: Schema.String,
  status: Schema.optional(Schema.Literals(["active", "suspended"])),
});

const PublicSignupPayload = Schema.Struct({
  handle: Schema.String,
  email: Schema.String,
  displayName: Schema.optional(Schema.String),
  plan: Schema.optional(Schema.Literals(["personal", "business"])),
  machineTier: Schema.optional(MachineTier),
  promoCode: Schema.optional(Schema.String),
});

const PublicActionPayload = Schema.Struct({
  token: Schema.String,
  action: Schema.Literals(["health", "restart", "update", "rollback", "pair", "retry"]),
});

const CreatePromoCodePayload = Schema.Struct({
  code: Schema.String,
  percentOff: Schema.Number,
  maxRedemptions: Schema.optional(Schema.NullOr(Schema.Number)),
  note: Schema.optional(Schema.NullOr(Schema.String)),
  expiresAt: Schema.optional(Schema.NullOr(Schema.String)),
});

interface PromoCodeRow {
  readonly code: string;
  readonly percent_off: number;
  readonly max_redemptions: number | null;
  readonly redeemed_count: number;
  readonly note: string | null;
  readonly expires_at: string | null;
  readonly created_at: string;
}

interface OrgRow {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly kind: string;
  readonly owner_email: string;
  readonly stripe_customer_id: string | null;
  readonly stripe_subscription_id: string | null;
  readonly subscription_status: SubscriptionStatus;
  readonly max_instances: number | null;
  readonly default_machine_tier: string;
  readonly default_skills_repo: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface InstanceRow {
  readonly id: string;
  readonly org_id: string;
  readonly owner_email: string;
  readonly handle: string;
  readonly display_name: string;
  readonly provider: string;
  readonly machine_tier: string;
  readonly sprite_name: string;
  readonly sprite_url: string;
  readonly public_url: string;
  readonly status: string;
  readonly last_checkpoint_id: string | null;
  readonly t3_version: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const json = (data: unknown, status = 200, cors = false): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...(cors
        ? {
            "access-control-allow-origin": "*",
            "access-control-allow-methods": "GET, POST, OPTIONS",
            "access-control-allow-headers": "content-type, authorization",
          }
        : {}),
    },
  });

const randomHex = (bytes = 24): string => {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
};

const SignupCount = Schema.Struct({
  event: Schema.Literals(["visit", "signup", "verify", "demo"]),
});
const LaunchRequest = Schema.Struct({ email: Schema.String });
const SubscriptionState = Schema.Struct({ status: Schema.String, customer: Schema.String });

export const constantTimeEqual = (a: string, b: string): boolean => {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
};

export const verifyBearerToken = (request: Request, expectedToken: string): boolean => {
  const header = request.headers.get("authorization");
  if (!header || !header.startsWith("Bearer ")) return false;
  const presented = header.slice("Bearer ".length).trim();
  return presented.length > 0 && constantTimeEqual(presented, expectedToken);
};

const toHex = (buffer: ArrayBuffer): string =>
  Array.from(new Uint8Array(buffer))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/** Verify Stripe `Stripe-Signature` header (`t=<unix>,v1=<hex>`) with WebCrypto HMAC-SHA256. */
export const verifyStripeSignature = async (
  payload: string,
  signatureHeader: string | null,
  secret: string,
  nowMs = Date.now(),
): Promise<boolean> => {
  if (!signatureHeader || secret.length === 0) return false;
  let timestamp: string | undefined;
  const signatures: string[] = [];

  for (const part of signatureHeader.split(",")) {
    const [rawKey, rawValue] = part.split("=", 2);
    const key = rawKey?.trim();
    const value = rawValue?.trim();
    if (!key || !value) continue;
    if (key === "t") timestamp = value;
    if (key === "v1") signatures.push(value);
  }

  if (!timestamp || signatures.length === 0) return false;
  const parsedTs = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(parsedTs)) return false;
  if (Math.abs(Math.floor(nowMs / 1000) - parsedTs) > 300) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${timestamp}.${payload}`),
  );
  const expected = toHex(digest);

  return signatures.some((sig) => constantTimeEqual(sig, expected));
};

const decodeJson = async <A>(
  request: Request,
  schema: Schema.Decoder<A>,
): Promise<
  { readonly ok: true; readonly value: A } | { readonly ok: false; readonly response: Response }
> => {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return { ok: false, response: json({ error: "Invalid JSON body" }, 400) };
  }
  try {
    const value = Schema.decodeUnknownSync(schema)(raw);
    return { ok: true, value };
  } catch (error) {
    return {
      ok: false,
      response: json(
        {
          error: "Validation failed",
          detail: error instanceof Error ? error.message : String(error),
        },
        400,
      ),
    };
  }
};

const mapStripeStatus = (raw: string | undefined): SubscriptionStatus => {
  switch (raw) {
    case "active":
      return "active";
    case "trialing":
      return "trialing";
    case "past_due":
    case "unpaid":
      return "past_due";
    case "canceled":
    case "incomplete_expired":
      return "canceled";
    default:
      return "inactive";
  }
};

const syncOrgRouteStatus = async (
  deps: ControlPlaneDeps,
  orgId: string,
  orgSlug: string,
  status: SubscriptionStatus,
): Promise<void> => {
  const entitled = isSubscriptionEntitled(status);
  const rows = await deps.db
    .prepare(
      `SELECT i.handle, i.sprite_name, i.sprite_url FROM instances i
       WHERE i.org_id = ? AND i.status != 'deleted'
         AND NOT EXISTS (SELECT 1 FROM onboarding_sessions s WHERE s.handle = i.handle
                         AND (s.promo_code IS NOT NULL OR s.status = 'deleting'))`,
    )
    .bind(orgId)
    .all<{ handle: string; sprite_name: string; sprite_url: string }>();

  const now = new Date().toISOString();
  const routeStatus = entitled ? "active" : "suspended";
  for (const row of rows.results ?? []) {
    const record: TenantRouteRecord = {
      handle: row.handle,
      orgSlug,
      spriteName: row.sprite_name,
      spriteUrl: row.sprite_url,
      status: routeStatus,
      updatedAt: now,
    };
    await deps.kv.put(routeKeyForHandle(row.handle), JSON.stringify(record));
  }
};

export const handleControlRequest = async (
  request: Request,
  deps: ControlPlaneDeps,
): Promise<Response> => {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method.toUpperCase();
  const billingDeps: DashboardDeps = { ...deps, flyOrg: deps.flyOrg ?? "turbostart" };
  const appOrigin = `https://${resolveAppHost(deps.baseDomain, deps.stage)}`;

  const json = (data: unknown, status = 200, cors = false): Response =>
    new Response(JSON.stringify(data), {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...(cors ? corsHeadersForRequest(request, deps.baseDomain) : {}),
      },
    });

  if (method === "GET" && (pathname === "/" || pathname === "/api/health")) {
    return new Response(
      JSON.stringify({
        ok: true,
        service: "turbostart-router",
        stage: deps.stage,
        domain: deps.baseDomain,
        checkoutEnabled: checkoutEnabled(billingDeps),
        spritesBackend: deps.sprites2ApiToken ? "sprites2" : "sprites1",
        notice:
          "Unofficial managed hosting infrastructure for official T3 Code by Clutchd, LLC. Not affiliated with T3 Tools, Inc.",
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          ...corsHeadersForRequest(request, deps.baseDomain),
        },
      },
    );
  }

  if (
    method === "OPTIONS" &&
    (pathname.startsWith("/api/public/") ||
      pathname.startsWith("/api/auth/") ||
      pathname.startsWith("/api/agent/") ||
      pathname === "/api/dashboard" ||
      pathname.startsWith("/api/teams") ||
      pathname.startsWith("/api/servers/") ||
      pathname.startsWith("/api/billing/"))
  ) {
    return new Response(null, {
      status: 204,
      headers: {
        ...corsHeadersForRequest(request, deps.baseDomain),
        "access-control-max-age": "86400",
      },
    });
  }

  // --- Passwordless email auth, dashboard, teams, metrics & billing ---
  const origin = request.headers.get("origin");
  if (
    origin &&
    method !== "GET" &&
    pathname !== "/api/webhooks/stripe" &&
    origin !== appOrigin &&
    !(
      deps.stage !== "prod" &&
      deps.stage !== "production" &&
      /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin)
    )
  ) {
    return json({ error: "Unexpected origin." }, 403);
  }
  const dashboardResponse = await handleDashboardRequest(request, billingDeps);
  if (dashboardResponse) {
    return dashboardResponse;
  }

  if (method === "POST" && pathname === "/api/public/signup-count") {
    const parsed = await decodeJson(request, SignupCount);
    if (!parsed.ok || origin !== appOrigin) return json({ error: "Invalid event." }, 400, true);
    await deps.db
      .prepare(`INSERT INTO signup_counts (day,event,total) VALUES (?,?,1)
      ON CONFLICT(day,event) DO UPDATE SET total = total + 1`)
      .bind(new Date().toISOString().slice(0, 10), parsed.value.event)
      .run();
    return json({ ok: true }, 200, true);
  }

  if (method === "POST" && pathname === "/api/public/launch-request") {
    const parsed = await decodeJson(request, LaunchRequest);
    const email = parsed.ok ? normalizeEmail(parsed.value.email) : "";
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      return json({ error: "Enter a valid email address." }, 400, true);
    if (checkoutEnabled(billingDeps))
      return json({ error: "Subscriptions are open. Refresh to start checkout." }, 409, true);
    await deps.db
      .prepare("INSERT OR IGNORE INTO launch_requests (email,created_at) VALUES (?,?)")
      .bind(email, new Date().toISOString())
      .run();
    return json({ ok: true }, 200, true);
  }

  // --- Public self-serve onboarding & checkout endpoints (CORS-enabled) ---
  if (method === "GET" && pathname === "/api/public/availability") {
    const rawHandle = url.searchParams.get("handle") ?? "";
    const check = validateHandle(rawHandle);
    if (!check.ok) {
      return json({ available: false, handle: rawHandle, reason: check.reason }, 200, true);
    }

    const existingRoute = await deps.kv.get(routeKeyForHandle(check.handle));
    const existingInstance = await deps.db
      .prepare("SELECT handle FROM instances WHERE handle = ? AND status != 'deleted'")
      .bind(check.handle)
      .first<{ handle: string }>();

    const reservation = await deps.db
      .prepare(`SELECT s.status, o.owner_email FROM onboarding_sessions s
        LEFT JOIN organizations o ON o.slug = s.org_slug WHERE s.handle = ?`)
      .bind(check.handle)
      .first<{ status: string; owner_email: string | null }>();
    const canResume =
      reservation?.status === "awaiting_payment" &&
      reservation.owner_email === (await verifiedAccount(request, billingDeps))?.email;
    if (existingRoute || existingInstance || (reservation && !canResume)) {
      return json(
        {
          available: false,
          handle: check.handle,
          reason: `${check.handle}.${deps.baseDomain} is already taken.`,
        },
        200,
        true,
      );
    }

    return json({ available: true, handle: check.handle }, 200, true);
  }

  if (method === "POST" && pathname === "/api/public/signup") {
    const parsed = await decodeJson(request, PublicSignupPayload);
    if (!parsed.ok) return json({ error: "Invalid signup request." }, 400, true);

    const handleCheck = validateHandle(parsed.value.handle);
    if (!handleCheck.ok) {
      return json({ error: handleCheck.reason }, 400, true);
    }

    const email = normalizeEmail(parsed.value.email);
    if (!email.includes("@") || !email.includes(".")) {
      return json({ error: "Enter a valid email address." }, 400, true);
    }

    // Security: never let an unauthenticated signup attach to an email that already
    // owns an account or server. Existing accounts must sign in first to add servers.
    const authedAccount = await verifiedAccount(request, billingDeps);
    if (authedAccount?.workosOrgId || authedAccount?.agent)
      return json({ error: "Create a server from your workspace dashboard." }, 403, true);
    if (!authedAccount || authedAccount.email !== email) {
      const [existingAccount, existingOrg, existingOwnedInstance] = await Promise.all([
        deps.db.prepare("SELECT id FROM accounts WHERE lower(email) = ?").bind(email).first(),
        deps.db
          .prepare("SELECT id FROM organizations WHERE lower(owner_email) = ?")
          .bind(email)
          .first(),
        deps.db
          .prepare("SELECT id FROM instances WHERE lower(owner_email) = ? AND status != 'deleted'")
          .bind(email)
          .first(),
      ]);
      if (existingAccount || existingOrg || existingOwnedInstance) {
        return json(
          {
            signInRequired: true,
            error: "Sign in with your workspace email to add another server.",
          },
          409,
          true,
        );
      }
    }

    const existingRoute = await deps.kv.get(routeKeyForHandle(handleCheck.handle));
    const existingInstance = await deps.db
      .prepare("SELECT handle FROM instances WHERE handle = ? AND status != 'deleted'")
      .bind(handleCheck.handle)
      .first<{ handle: string }>();
    if (existingRoute || existingInstance) {
      return json(
        { error: `${handleCheck.handle}.${deps.baseDomain} is already taken.` },
        409,
        true,
      );
    }

    const plan = parsed.value.plan ?? "personal";
    const displayName = parsed.value.displayName?.trim() || handleCheck.handle;
    const returnOrigin = appOrigin;
    const onboardingId = crypto.randomUUID();
    const accessToken = randomHex(24);
    const now = new Date().toISOString();
    const rawPromo = parsed.value.promoCode?.trim().toUpperCase() ?? "";

    // Path A: 100%-off comp / founder invite code stored in D1.
    if (rawPromo.length > 0) {
      if (parsed.value.machineTier && parsed.value.machineTier !== "starter") {
        return json({ error: "Invite codes cover the Agent size." }, 400, true);
      }
      const reserved = await deps.db
        .prepare("SELECT id FROM onboarding_sessions WHERE handle = ?")
        .bind(handleCheck.handle)
        .first();
      if (reserved) return json({ error: "This address is already in use." }, 409, true);
      // Workspace slugs and public server addresses have separate owners.
      const owned =
        authedAccount?.email === email
          ? await deps.db
              .prepare(
                "SELECT slug FROM organizations WHERE owner_email = ? AND kind = ? ORDER BY created_at LIMIT 1",
              )
              .bind(email, plan)
              .first<{ slug: string }>()
          : null;
      const orgSlug = owned?.slug ?? `invite${randomHex(10)}`;
      const promo = await deps.db
        .prepare("SELECT * FROM promo_codes WHERE code = ?")
        .bind(rawPromo)
        .first<PromoCodeRow>();

      if (!promo) {
        return json({ error: "That invite code was not recognized." }, 400, true);
      }
      if (promo.expires_at && Date.parse(promo.expires_at) < Date.now()) {
        return json({ error: "That invite code has expired." }, 400, true);
      }
      if (promo.max_redemptions !== null && promo.redeemed_count >= promo.max_redemptions) {
        return json({ error: "That invite code has already been used." }, 400, true);
      }
      if (promo.percent_off < 100) {
        return json(
          {
            error:
              "Enter this discount code on the Stripe checkout page to apply your percentage discount.",
          },
          400,
          true,
        );
      }

      // D1 commits both statements together. Only a newly reserved address spends a use.
      try {
        const [claim] = await deps.db.batch([
          deps.db
            .prepare(
              `INSERT INTO onboarding_sessions
                (id, access_token, handle, display_name, owner_email, org_slug, plan, promo_code, status, created_at, updated_at)
               SELECT ?, ?, ?, ?, ?, ?, ?, code, 'creating_sprite', ?, ?
               FROM promo_codes
               WHERE code = ? AND percent_off = 100
                 AND (max_redemptions IS NULL OR redeemed_count < max_redemptions)`,
            )
            .bind(
              onboardingId,
              accessToken,
              handleCheck.handle,
              displayName,
              email,
              orgSlug,
              plan,
              now,
              now,
              promo.code,
            ),
          deps.db
            .prepare(
              `UPDATE promo_codes SET redeemed_count = redeemed_count + 1
               WHERE code = ? AND EXISTS (SELECT 1 FROM onboarding_sessions WHERE id = ?)`,
            )
            .bind(promo.code, onboardingId),
        ]);
        if (!claim?.meta.changes) {
          return json({ error: "That invite code has already been used." }, 400, true);
        }
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.includes("UNIQUE constraint failed: onboarding_sessions.handle")
        ) {
          return json({ error: "This address is already in use." }, 409, true);
        }
        throw error;
      }

      const onboardingUrl = `${returnOrigin}/onboarding?id=${encodeURIComponent(onboardingId)}&token=${encodeURIComponent(accessToken)}`;
      if (deps.scheduleBackground && (deps.sprites2ApiToken || deps.flyApiToken)) {
        deps.scheduleBackground(runFullProvisioning(onboardingId, billingDeps));
      }
      // Never mint a dashboard session cookie without verified email ownership.
      // The onboarding token grants scoped access to this single new server setup only.
      return json({ mode: "comp", onboardingId, accessToken, onboardingUrl }, 201, true);
    }

    if (!checkoutEnabled(billingDeps)) {
      return json(
        { error: "Subscriptions aren’t open yet. Request a launch email or enter an invite code." },
        503,
        true,
      );
    }
    if (authedAccount?.email !== email)
      return json({ error: "Verify your email to continue to checkout." }, 401, true);
    const personal = await deps.db
      .prepare(
        "SELECT * FROM organizations WHERE owner_email = ? AND kind = 'personal' ORDER BY created_at LIMIT 1",
      )
      .bind(email)
      .first<OrgRow>();
    if (!personal)
      return json({ error: "Choose a workspace in your dashboard to add a server." }, 409, true);
    const result = await startCheckout(
      billingDeps,
      personal,
      [{ handle: handleCheck.handle, displayName, ownerEmail: email }],
      true,
      parsed.value.machineTier,
    );
    return json(result.body, result.status, true);
  }

  const onboardingMatch = /^\/api\/public\/onboarding\/([a-zA-Z0-9-]+)$/.exec(pathname);
  if (onboardingMatch && method === "GET") {
    const id = onboardingMatch[1]!;
    const token = url.searchParams.get("token") ?? "";

    let session = await deps.db
      .prepare("SELECT * FROM onboarding_sessions WHERE id = ?")
      .bind(id)
      .first<OnboardingSessionRow>();
    if (
      !session ||
      session.status === "deleting" ||
      !constantTimeEqual(session.access_token, token)
    ) {
      return json({ error: "Onboarding session not found." }, 404, true);
    }

    if (
      !(await authorizeSetup(billingDeps, () => verifiedAccount(request, billingDeps), session))
    ) {
      return json(
        { error: "Sign in to this workspace from the dashboard to continue." },
        403,
        true,
      );
    }
    if (session.status === "awaiting_payment") {
      return json({ error: "Finish checkout to open this workspace." }, 402, true);
    }
    let shouldKickoff = false;
    // If background setup has not updated in >35s while still in-progress, safely resume once.
    const inProgress =
      session.status === "creating_sprite" ||
      session.status === "bootstrapping" ||
      session.status === "starting_t3";
    const staleMs = Date.now() - Date.parse(session.updated_at);
    if (inProgress && staleMs > 35_000) {
      const touch = await deps.db
        .prepare("UPDATE onboarding_sessions SET updated_at = ? WHERE id = ? AND updated_at = ?")
        .bind(new Date().toISOString(), session.id, session.updated_at)
        .run();
      if ((touch.meta?.changes ?? 0) > 0) {
        shouldKickoff = true;
      }
    }

    if (shouldKickoff && (deps.sprites2ApiToken || deps.flyApiToken)) {
      if (deps.scheduleBackground) {
        deps.scheduleBackground(runFullProvisioning(session.id, billingDeps));
      } else {
        session = await runFullProvisioning(session.id, billingDeps);
      }
    }

    return json({ session: toPublicOnboardingView(session, deps.baseDomain) }, 200, true);
  }

  const onboardingActionMatch = /^\/api\/public\/onboarding\/([a-zA-Z0-9-]+)\/actions$/.exec(
    pathname,
  );
  if (onboardingActionMatch && method === "POST") {
    const id = onboardingActionMatch[1]!;
    const parsed = await decodeJson(request, PublicActionPayload);
    if (!parsed.ok) return json({ error: "Invalid action request." }, 400, true);

    const session = await deps.db
      .prepare("SELECT * FROM onboarding_sessions WHERE id = ?")
      .bind(id)
      .first<OnboardingSessionRow>();
    if (!session || !constantTimeEqual(session.access_token, parsed.value.token)) {
      return json({ error: "Onboarding session not found." }, 404, true);
    }

    if (
      !(await authorizeSetup(billingDeps, () => verifiedAccount(request, billingDeps), session))
    ) {
      return json(
        { error: "Sign in to this workspace from the dashboard to continue." },
        403,
        true,
      );
    }
    if (session.status !== (parsed.value.action === "retry" ? "failed" : "ready")) {
      return json({ error: "This action is unavailable during setup." }, 409, true);
    }
    const org = await deps.db
      .prepare(
        "SELECT subscription_status, stripe_subscription_id FROM organizations WHERE slug = ?",
      )
      .bind(session.org_slug)
      .first<OrgRow>();
    if (
      !session.promo_code &&
      org?.stripe_subscription_id &&
      !isSubscriptionEntitled(org.subscription_status)
    ) {
      return json({ error: "Check your subscription in the dashboard." }, 402, true);
    }
    try {
      const result = await runOnboardingAction(
        session,
        parsed.value.action,
        billingDeps,
        deps.scheduleBackground,
      );
      return json(
        {
          ok: result.ok,
          message: result.message,
          latencyMs: result.latencyMs,
          session: toPublicOnboardingView(result.session, deps.baseDomain),
        },
        200,
        true,
      );
    } catch (error) {
      return json(
        { ok: false, error: error instanceof Error ? error.message : String(error) },
        error instanceof SetupBusyError ? 409 : 500,
        true,
      );
    }
  }

  // Stripe billing webhook (authenticated via Stripe-Signature HMAC, not admin bearer).
  if (method === "POST" && pathname === "/api/webhooks/stripe") {
    const rawBody = await request.text();
    const secret = deps.stripeWebhookSecret ?? "";
    const valid = await verifyStripeSignature(
      rawBody,
      request.headers.get("stripe-signature"),
      secret,
    );
    if (!valid) {
      return json({ error: "Invalid Stripe signature" }, 401);
    }

    let event: {
      readonly type?: string;
      readonly data?: {
        readonly object?: {
          readonly id?: string;
          readonly customer?: string;
          readonly subscription?: string;
          readonly parent?: { readonly subscription_details?: { readonly subscription?: string } };
          readonly status?: string;
          readonly metadata?: Record<string, string>;
        };
      };
    };
    try {
      event = JSON.parse(rawBody) as typeof event;
    } catch {
      return json({ error: "Malformed Stripe payload" }, 400);
    }

    const obj = event.data?.object;
    if (
      (event.type === "checkout.session.expired" ||
        event.type === "checkout.session.async_payment_failed") &&
      obj?.id
    ) {
      await releaseExpiredCheckout(deps.db, obj.id);
    } else if (
      (event.type === "checkout.session.completed" ||
        event.type === "checkout.session.async_payment_succeeded") &&
      obj?.id
    ) {
      try {
        await fulfillCheckout(billingDeps, obj.id);
      } catch {
        return json({ error: "Could not confirm checkout." }, 503);
      }
    } else if (
      event.type &&
      [
        "customer.subscription.updated",
        "customer.subscription.deleted",
        "invoice.paid",
        "invoice.payment_failed",
      ].includes(event.type) &&
      obj?.customer &&
      deps.stripeApiKey
    ) {
      const subId = event.type.startsWith("customer.subscription.")
        ? obj.id
        : (obj.parent?.subscription_details?.subscription ?? obj.subscription);
      const org = subId
        ? await deps.db
            .prepare(
              "SELECT * FROM organizations WHERE stripe_subscription_id = ? AND stripe_customer_id = ?",
            )
            .bind(subId, obj.customer)
            .first<OrgRow>()
        : null;
      if (org && subId) {
        // Stripe can deliver older invoice and subscription events after newer ones.
        let status: SubscriptionStatus = "canceled";
        if (event.type !== "customer.subscription.deleted") {
          const res = await fetch(
            `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(subId)}`,
            {
              headers: { authorization: `Bearer ${deps.stripeApiKey}` },
            },
          );
          if (!res.ok) return json({ error: "Unable to refresh subscription." }, 503);
          const latest: unknown = await res.json();
          if (!Schema.is(SubscriptionState)(latest) || latest.customer !== obj.customer)
            return json({ error: "Invalid subscription." }, 503);
          status = mapStripeStatus(latest.status);
        }
        // A canceled subscription cannot resume. Ignore any earlier lookup that
        // finishes after deletion, but allow Stripe to retry a failed KV write.
        const updated = await deps.db
          .prepare(
            `UPDATE organizations SET subscription_status = ?, updated_at = ?
             WHERE id = ? AND stripe_subscription_id = ?
               AND (subscription_status != 'canceled' OR ? = 'canceled')`,
          )
          .bind(status, new Date().toISOString(), org.id, subId, status)
          .run();
        if (updated.meta.changes) await syncOrgRouteStatus(deps, org.id, org.slug, status);
      }
    }

    return json({ received: true, type: event.type ?? "unknown" });
  }

  // Everything else under /api/* requires the internal admin bearer token.
  if (!pathname.startsWith("/api/")) {
    return json({ error: "Not found" }, 404);
  }
  if (!verifyBearerToken(request, deps.adminToken)) {
    return json({ error: "Unauthorized" }, 401);
  }

  // --- Prometheus / Grafana metrics scrape endpoint (admin-authed) ---
  if (pathname === "/api/admin/metrics" && method === "GET") {
    const esc = (value: string): string =>
      value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

    const token = deps.sprites2ApiToken;
    const [teamCountRow, servers, fly] = await Promise.all([
      deps.db.prepare("SELECT COUNT(*) AS total FROM organizations").first<{ total: number }>(),
      deps.db
        .prepare("SELECT status, provider, sprite_name FROM instances WHERE status != 'deleted'")
        .all<{ status: string; provider: string; sprite_name: string }>(),
      token
        ? Promise.all([
            readSpriteInventory(token),
            new Sprites2Client(token).getOrgUsageBySprite(),
          ]).catch(() => null)
        : undefined,
    ]);
    if (fly === null) return json({ error: "Could not read Fly usage and inventory." }, 503);

    const [inventory, spriteUsage] = fly ?? [[], []];
    const live = new Map(inventory.map((vm) => [vm.name, vm.status]));
    const groups = new Map<string, number>();
    for (const server of servers.results) {
      // D1 retains the last requested state even after Fly automatically suspends a VM.
      const status =
        fly && server.provider === "fly-sprite-v2"
          ? (live.get(server.sprite_name) ?? "missing")
          : server.status;
      const labels = `status="${esc(status)}",provider="${esc(server.provider)}"`;
      groups.set(labels, (groups.get(labels) ?? 0) + 1);
    }

    const lines: string[] = [
      "# HELP turbostart_teams_total Total teams in turbostart control plane.",
      "# TYPE turbostart_teams_total gauge",
      `turbostart_teams_total ${teamCountRow?.total ?? 0}`,
      "# HELP turbostart_servers_total Active servers grouped by status and provider.",
      "# TYPE turbostart_servers_total gauge",
    ];
    for (const [labels, count] of groups) {
      lines.push(`turbostart_servers_total{${labels}} ${count}`);
    }
    if (fly) {
      lines.push(
        "# HELP turbostart_fly_running All running Sprites including demo, staging and untracked VMs.",
        "# TYPE turbostart_fly_running gauge",
        `turbostart_fly_running ${inventory.filter((vm) => vm.status === "running").length}`,
      );
    }

    const sizes = await deps.db
      .prepare(
        "SELECT i.sprite_name, i.machine_tier FROM instances i JOIN onboarding_sessions s ON s.handle = i.handle JOIN organizations o ON i.org_id = o.id WHERE i.status != 'deleted' AND s.promo_code IS NULL AND o.stripe_subscription_id IS NOT NULL AND o.subscription_status IN ('active','trialing')",
      )
      .all<{ sprite_name: string; machine_tier: MachineTier }>();
    const tiers = new Map(sizes.results.map((row) => [row.sprite_name, row.machine_tier]));
    lines.push(
      "# HELP turbostart_sprite_cpu_seconds_mtd Month-to-date CPU seconds per Fly Sprite 2.",
      "# TYPE turbostart_sprite_cpu_seconds_mtd gauge",
      "# HELP turbostart_sprite_ram_gb_hours_mtd Month-to-date reserved RAM GB-hours per Fly Sprite 2.",
      "# TYPE turbostart_sprite_ram_gb_hours_mtd gauge",
      "# HELP turbostart_sprite_storage_gb_avg Average disk footprint in GB per Fly Sprite 2.",
      "# TYPE turbostart_sprite_storage_gb_avg gauge",
      "# HELP turbostart_sprite_estimated_monthly_usd Estimated month-to-date Fly COGS in USD.",
      "# TYPE turbostart_sprite_estimated_monthly_usd gauge",
      "# HELP turbostart_sprite_margin_percent Estimated full-month list margin after US card and Billing fees and month-to-date hosting costs.",
      "# TYPE turbostart_sprite_margin_percent gauge",
      "# HELP turbostart_sprite_margin_headroom_usd Remaining hosting budget against the 40% monthly list margin target.",
      "# TYPE turbostart_sprite_margin_headroom_usd gauge",
    );

    let totalEstimatedUsd = 0;
    for (const s of spriteUsage) {
      const spriteLabel = esc(s.spriteName);
      const tier = tiers.get(s.spriteName);
      totalEstimatedUsd += s.estimatedMonthlyUsd;
      lines.push(`turbostart_sprite_cpu_seconds_mtd{sprite="${spriteLabel}"} ${s.cpuSeconds}`);
      lines.push(`turbostart_sprite_ram_gb_hours_mtd{sprite="${spriteLabel}"} ${s.ramGbHours}`);
      lines.push(`turbostart_sprite_storage_gb_avg{sprite="${spriteLabel}"} ${s.storageGbAvg}`);
      lines.push(
        `turbostart_sprite_estimated_monthly_usd{sprite="${spriteLabel}"} ${s.estimatedMonthlyUsd}`,
      );
      if (tier) {
        const price = monthlyPriceUsd(tier);
        const { fees, targetCost } = hostingBudget(tier);
        const contribution = price - fees - s.estimatedMonthlyUsd;
        const labels = `sprite="${spriteLabel}",tier="${tier}"`;
        lines.push(
          `turbostart_sprite_margin_percent{${labels}} ${((contribution / price) * 100).toFixed(1)}`,
        );
        lines.push(
          `turbostart_sprite_margin_headroom_usd{${labels}} ${(targetCost - s.estimatedMonthlyUsd).toFixed(2)}`,
        );
      }
    }

    lines.push(
      "# HELP turbostart_org_estimated_monthly_usd_total Total estimated month-to-date Fly Sprites 2 COGS in USD.",
      "# TYPE turbostart_org_estimated_monthly_usd_total gauge",
      `turbostart_org_estimated_monthly_usd_total ${Math.round(totalEstimatedUsd * 100) / 100}`,
      "",
    );

    return new Response(lines.join("\n"), {
      status: 200,
      headers: {
        "content-type": "text/plain; version=0.0.4; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  // --- Admin promo / comp codes ---
  if (pathname === "/api/promo-codes" && method === "GET") {
    const rows = await deps.db
      .prepare("SELECT * FROM promo_codes ORDER BY created_at DESC LIMIT 100")
      .all<PromoCodeRow>();
    return json({ promoCodes: rows.results ?? [] });
  }

  if (pathname === "/api/promo-codes" && method === "POST") {
    const parsed = await decodeJson(request, CreatePromoCodePayload);
    if (!parsed.ok) return parsed.response;

    const code = parsed.value.code.trim().toUpperCase();
    if (code.length < 3 || !/^[A-Z0-9_-]+$/.test(code)) {
      return json(
        { error: "Code must be 3+ uppercase letters, numbers, hyphens, or underscores." },
        400,
      );
    }
    if (parsed.value.percentOff < 1 || parsed.value.percentOff > 100) {
      return json({ error: "percentOff must be between 1 and 100." }, 400);
    }

    const now = new Date().toISOString();
    await deps.db
      .prepare(
        `INSERT INTO promo_codes (code, percent_off, max_redemptions, redeemed_count, note, expires_at, created_at)
         VALUES (?, ?, ?, 0, ?, ?, ?)
         ON CONFLICT(code) DO UPDATE SET
          percent_off = excluded.percent_off,
          max_redemptions = excluded.max_redemptions,
          note = excluded.note,
          expires_at = excluded.expires_at`,
      )
      .bind(
        code,
        Math.round(parsed.value.percentOff),
        parsed.value.maxRedemptions ?? null,
        parsed.value.note ?? null,
        parsed.value.expiresAt ?? null,
        now,
      )
      .run();

    const saved = await deps.db
      .prepare("SELECT * FROM promo_codes WHERE code = ?")
      .bind(code)
      .first<PromoCodeRow>();
    return json({ promoCode: saved }, 201);
  }

  // --- Admin warm pool management ---
  if (pathname === "/api/pool" && method === "GET") {
    const rows = await deps.db
      .prepare("SELECT * FROM warm_sprites ORDER BY created_at DESC LIMIT 50")
      .all<WarmSpriteRow>();
    const spritesList = rows.results ?? [];
    const readyCount = spritesList.filter((s) => s.status === "ready").length;
    return json({ readyCount, targetSize: TARGET_WARM_POOL_SIZE, sprites: spritesList });
  }

  if (pathname === "/api/pool/warm" && method === "POST") {
    if (!deps.flyApiToken) {
      return json({ error: "FLY_API_TOKEN is not configured on this worker." }, 503);
    }
    let count = 1;
    try {
      const body = (await request.json()) as { readonly count?: number };
      if (typeof body.count === "number" && Number.isFinite(body.count)) {
        count = Math.max(1, Math.min(5, Math.round(body.count)));
      }
    } catch {
      // default count = 1
    }

    const created: WarmSpriteRow[] = [];
    for (let i = 0; i < count; i += 1) {
      const row = await createWarmStandbySprite({
        db: deps.db,
        flyApiToken: deps.flyApiToken,
        flyOrg: deps.flyOrg ?? "turbostart",
      });
      created.push(row);
    }
    return json({ created, count: created.length }, 201);
  }

  // --- Admin full handle teardown (Sprite + KV + D1 + onboarding records) ---
  const adminTeardownMatch = /^\/api\/instances\/([a-z0-9-]+)\/teardown$/.exec(pathname);
  if (adminTeardownMatch && method === "DELETE") {
    const handle = adminTeardownMatch[1]!;
    const instance = await deps.db
      .prepare("SELECT sprite_name FROM instances WHERE handle = ?")
      .bind(handle)
      .first<{ sprite_name: string }>();
    const session = await deps.db
      .prepare(
        "SELECT sprite_name FROM onboarding_sessions WHERE handle = ? ORDER BY created_at DESC LIMIT 1",
      )
      .bind(handle)
      .first<{ sprite_name: string | null }>();

    const spriteName = instance?.sprite_name ?? session?.sprite_name ?? spriteNameForHandle(handle);

    if (deps.sprites2ApiToken) {
      const sprites2 = new Sprites2Client(deps.sprites2ApiToken);
      await sprites2.deleteSprite(spriteName).catch(() => undefined);
    }
    if (deps.flyApiToken) {
      const sprites = new WorkerSpritesClient(deps.flyApiToken, deps.flyOrg ?? "turbostart");
      await sprites.deleteSprite(spriteName).catch(() => undefined);
    }
    await deps.kv.delete(routeKeyForHandle(handle));
    await deps.db.prepare("DELETE FROM instances WHERE handle = ?").bind(handle).run();
    await deps.db.prepare("DELETE FROM onboarding_sessions WHERE handle = ?").bind(handle).run();
    await deps.db.prepare("DELETE FROM organizations WHERE slug = ?").bind(handle).run();
    await deps.db.prepare("DELETE FROM warm_sprites WHERE sprite_name = ?").bind(spriteName).run();

    return json({ tornDown: true, handle, spriteName });
  }

  // --- Organizations ---
  if (pathname === "/api/orgs" && method === "GET") {
    const rows = await deps.db
      .prepare("SELECT * FROM organizations ORDER BY created_at DESC LIMIT 200")
      .all<OrgRow>();
    return json({ organizations: rows.results ?? [] });
  }

  if (pathname === "/api/orgs" && method === "POST") {
    const parsed = await decodeJson(request, CreateOrgPayload);
    if (!parsed.ok) return parsed.response;

    const slug = parsed.value.slug;
    const error = teamSlugError(slug);
    if (error) return json({ error }, 400);

    const kind = parsed.value.kind ?? "personal";
    const maxInstances =
      parsed.value.maxInstances !== undefined
        ? parsed.value.maxInstances
        : kind === "business"
          ? null
          : 1;
    const now = new Date().toISOString();
    const id = crypto.randomUUID();

    await deps.db
      .prepare(
        `INSERT INTO organizations
          (id, slug, name, kind, owner_email, stripe_customer_id, subscription_status, max_instances, default_machine_tier, default_skills_repo, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(slug) DO UPDATE SET
          name = excluded.name,
          kind = excluded.kind,
          subscription_status = excluded.subscription_status,
          max_instances = excluded.max_instances,
          default_machine_tier = excluded.default_machine_tier,
          default_skills_repo = excluded.default_skills_repo,
          updated_at = excluded.updated_at`,
      )
      .bind(
        id,
        slug,
        parsed.value.name,
        kind,
        parsed.value.ownerEmail,
        parsed.value.stripeCustomerId ?? null,
        parsed.value.subscriptionStatus ?? "inactive",
        maxInstances,
        parsed.value.defaultMachineTier ?? "starter",
        parsed.value.defaultSkillsRepo ?? null,
        now,
        now,
      )
      .run();

    const org = await deps.db
      .prepare("SELECT * FROM organizations WHERE slug = ?")
      .bind(slug)
      .first<OrgRow>();

    return json({ organization: org }, 201);
  }

  const orgMatch = /^\/api\/orgs\/([a-z0-9-]+)$/.exec(pathname);
  if (orgMatch && method === "PATCH") {
    const slug = orgMatch[1]!;
    const parsed = await decodeJson(request, PatchOrgPayload);
    if (!parsed.ok) return parsed.response;

    const existing = await deps.db
      .prepare("SELECT * FROM organizations WHERE slug = ?")
      .bind(slug)
      .first<OrgRow>();
    if (!existing) return json({ error: "Organization not found" }, 404);

    const nextStatus = parsed.value.subscriptionStatus ?? existing.subscription_status;
    const nextMax =
      parsed.value.maxInstances !== undefined ? parsed.value.maxInstances : existing.max_instances;
    const nextTier = parsed.value.defaultMachineTier ?? existing.default_machine_tier;
    const nextSkills =
      parsed.value.defaultSkillsRepo !== undefined
        ? parsed.value.defaultSkillsRepo
        : existing.default_skills_repo;
    const nextCustomer =
      parsed.value.stripeCustomerId !== undefined
        ? parsed.value.stripeCustomerId
        : existing.stripe_customer_id;
    const nextSub =
      parsed.value.stripeSubscriptionId !== undefined
        ? parsed.value.stripeSubscriptionId
        : existing.stripe_subscription_id;
    const now = new Date().toISOString();

    await deps.db
      .prepare(
        `UPDATE organizations
         SET subscription_status = ?, max_instances = ?, default_machine_tier = ?,
             default_skills_repo = ?, stripe_customer_id = ?, stripe_subscription_id = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(nextStatus, nextMax, nextTier, nextSkills, nextCustomer, nextSub, now, existing.id)
      .run();

    if (nextStatus !== existing.subscription_status) {
      await syncOrgRouteStatus(deps, existing.id, existing.slug, nextStatus);
    }

    const updated = await deps.db
      .prepare("SELECT * FROM organizations WHERE id = ?")
      .bind(existing.id)
      .first<OrgRow>();
    return json({ organization: updated });
  }

  // --- Org instances ---
  const orgInstancesMatch = /^\/api\/orgs\/([a-z0-9-]+)\/instances$/.exec(pathname);
  if (orgInstancesMatch && method === "GET") {
    const slug = orgInstancesMatch[1]!;
    const org = await deps.db
      .prepare("SELECT id FROM organizations WHERE slug = ?")
      .bind(slug)
      .first<{ id: string }>();
    if (!org) return json({ error: "Organization not found" }, 404);

    const rows = await deps.db
      .prepare(
        "SELECT * FROM instances WHERE org_id = ? AND status != 'deleted' ORDER BY created_at DESC",
      )
      .bind(org.id)
      .all<InstanceRow>();
    return json({ instances: rows.results ?? [] });
  }

  if (orgInstancesMatch && method === "POST") {
    const slug = orgInstancesMatch[1]!;
    const parsed = await decodeJson(request, RegisterInstancePayload);
    if (!parsed.ok) return parsed.response;

    const handleCheck = validateManagedHandle(parsed.value.handle);
    if (!handleCheck.ok) {
      return json({ error: handleCheck.reason }, 400);
    }

    const org = await deps.db
      .prepare("SELECT * FROM organizations WHERE slug = ?")
      .bind(slug)
      .first<OrgRow>();
    if (!org) return json({ error: "Organization not found" }, 404);

    const countRow = await deps.db
      .prepare(
        "SELECT COUNT(*) as total FROM instances WHERE org_id = ? AND status != 'deleted' AND handle != ?",
      )
      .bind(org.id, handleCheck.handle)
      .first<{ total: number }>();

    const check = canOrgProvisionAnotherInstance(
      { subscriptionStatus: org.subscription_status, maxInstances: org.max_instances },
      countRow?.total ?? 0,
      { bypassBilling: parsed.value.bypassBilling },
    );
    if (!check.allowed) {
      return json({ error: check.reason }, 403);
    }

    const now = new Date().toISOString();
    const spriteName = parsed.value.spriteName ?? spriteNameForHandle(handleCheck.handle);
    const publicUrl = `https://${handleCheck.handle}.${deps.baseDomain}`;

    await deps.db
      .prepare(
        `INSERT INTO instances
          (id, org_id, owner_email, handle, display_name, provider, machine_tier, sprite_name, sprite_url, public_url, status, last_checkpoint_id, t3_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'fly-sprite', ?, ?, ?, ?, 'running', ?, ?, ?, ?)
         ON CONFLICT(handle) DO UPDATE SET
          credentials_version=CASE WHEN instances.sprite_name=excluded.sprite_name THEN instances.credentials_version ELSE 0 END,
          display_name = excluded.display_name,
          machine_tier = excluded.machine_tier,
          sprite_name = excluded.sprite_name,
          sprite_url = excluded.sprite_url,
          status = 'running',
          last_checkpoint_id = COALESCE(excluded.last_checkpoint_id, instances.last_checkpoint_id),
          t3_version = COALESCE(excluded.t3_version, instances.t3_version),
          updated_at = excluded.updated_at`,
      )
      .bind(
        crypto.randomUUID(),
        org.id,
        parsed.value.ownerEmail,
        handleCheck.handle,
        parsed.value.displayName,
        parsed.value.machineTier ?? org.default_machine_tier,
        spriteName,
        parsed.value.spriteUrl,
        publicUrl,
        parsed.value.lastCheckpointId ?? null,
        parsed.value.t3Version ?? null,
        now,
        now,
      )
      .run();

    const routeRecord: TenantRouteRecord = {
      handle: handleCheck.handle,
      orgSlug: org.slug,
      spriteName,
      spriteUrl: parsed.value.spriteUrl,
      status: "active",
      updatedAt: now,
    };
    await deps.kv.put(routeKeyForHandle(handleCheck.handle), JSON.stringify(routeRecord));
    await syncPrivateServer(billingDeps, handleCheck.handle, spriteName).catch(() => undefined);

    const instance = await deps.db
      .prepare("SELECT * FROM instances WHERE handle = ?")
      .bind(handleCheck.handle)
      .first<InstanceRow>();

    return json({ instance, route: routeRecord }, 201);
  }

  const orgInstanceDeleteMatch = /^\/api\/orgs\/([a-z0-9-]+)\/instances\/([a-z0-9-]+)$/.exec(
    pathname,
  );
  if (orgInstanceDeleteMatch && method === "DELETE") {
    const [, slug, handle] = orgInstanceDeleteMatch;
    const org = await deps.db
      .prepare("SELECT id FROM organizations WHERE slug = ?")
      .bind(slug!)
      .first<{ id: string }>();
    if (!org) return json({ error: "Organization not found" }, 404);

    await deps.db
      .prepare(
        "UPDATE instances SET status = 'deleted', updated_at = ? WHERE org_id = ? AND handle = ?",
      )
      .bind(new Date().toISOString(), org.id, handle!)
      .run();
    await deps.kv.delete(routeKeyForHandle(handle!));
    return json({ deleted: true, handle });
  }

  // --- Sprites 2 golden checkpoint init (admin-only) ---
  if (method === "POST" && pathname === "/api/golden/init") {
    if (!deps.sprites2ApiToken) {
      return json({ error: "SPRITES2_API_TOKEN is not configured on this environment." }, 400);
    }
    const sprites2 = new Sprites2Client(deps.sprites2ApiToken);
    const golden = await ensureGoldenSprites2Checkpoint(deps.db, sprites2, "t3code");
    return json({ ok: true, golden }, 201);
  }

  // --- Direct KV routes (for fast CLI/provisioner sync) ---
  const routeMatch = /^\/api\/routes\/([a-z0-9-]+)$/.exec(pathname);
  if (routeMatch) {
    const rawHandle = routeMatch[1]!;
    const handleCheck = validateManagedHandle(rawHandle, { existing: method !== "PUT" });
    if (!handleCheck.ok) {
      return json({ error: handleCheck.reason }, 400);
    }

    if (method === "GET") {
      const value = await deps.kv.get<TenantRouteRecord>(
        routeKeyForHandle(handleCheck.handle),
        "json",
      );
      if (!value) return json({ error: "Route not found" }, 404);
      const { demoBearerToken: _redacted, ...safeRoute } = value;
      return json({ route: safeRoute });
    }

    if (method === "PUT") {
      const parsed = await decodeJson(request, PutRoutePayload);
      if (!parsed.ok) return parsed.response;
      const orgSlug = parsed.value.orgSlug ?? "default";
      if (!TEAM_SLUG_PATTERN.test(orgSlug)) return json({ error: "Invalid team slug." }, 400);
      const record: TenantRouteRecord = {
        handle: handleCheck.handle,
        orgSlug,
        spriteName: parsed.value.spriteName,
        spriteUrl: parsed.value.spriteUrl,
        status: parsed.value.status ?? "active",
        updatedAt: new Date().toISOString(),
      };
      await deps.kv.put(routeKeyForHandle(handleCheck.handle), JSON.stringify(record));
      return json({ route: record });
    }

    if (method === "DELETE") {
      await deps.kv.delete(routeKeyForHandle(handleCheck.handle));
      return json({ deleted: true, handle: handleCheck.handle });
    }
  }

  // --- Operational analytics / health events ---
  const eventsMatch = /^\/api\/instances\/([a-z0-9-]+)\/events$/.exec(pathname);
  if (eventsMatch) {
    const handle = eventsMatch[1]!;

    if (method === "POST") {
      const parsed = await decodeJson(request, HealthEventInput);
      if (!parsed.ok) return parsed.response;

      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      await deps.db
        .prepare(
          `INSERT INTO health_events (id, instance_handle, event_type, status_code, latency_ms, detail, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          handle,
          parsed.value.eventType,
          parsed.value.statusCode ?? null,
          parsed.value.latencyMs ?? null,
          parsed.value.detail ?? null,
          now,
        )
        .run();
      return json({ id, handle, createdAt: now }, 201);
    }

    if (method === "GET") {
      const rows = await deps.db
        .prepare(
          "SELECT * FROM health_events WHERE instance_handle = ? ORDER BY created_at DESC LIMIT 50",
        )
        .bind(handle)
        .all();
      return json({ events: rows.results ?? [] });
    }
  }

  return json({ error: "Not found" }, 404);
};
