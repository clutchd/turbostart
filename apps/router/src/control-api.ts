import type * as cf from "@cloudflare/workers-types";
import {
  HealthEventInput,
  MachineTier,
  OrganizationKind,
  SubscriptionStatus,
  TenantRouteRecord,
  canOrgProvisionAnotherInstance,
  isSubscriptionEntitled,
  normalizeHandle,
  routeKeyForHandle,
  spriteNameForHandle,
  validateHandle,
} from "@turbostart/core";
import * as Schema from "effect/Schema";
import {
  isEmailTransportConfigured,
  normalizeEmail,
  resolveAppHost,
  resolveAuthenticatedAccount,
  sendTeammateOnboardingEmail,
} from "./auth.ts";
import { corsHeadersForRequest, handleDashboardRequest } from "./dashboard-api.ts";
import {
  type OnboardingSessionRow,
  createStripeCheckoutSession,
  ensureGoldenSprites2Checkpoint,
  runFullProvisioning,
  runOnboardingAction,
  toPublicOnboardingView,
  verifyStripeCheckoutPaid,
} from "./onboarding.ts";
import { WorkerSpritesClient } from "./sprites-worker.ts";
import { Sprites2Client } from "./sprites2-worker.ts";
import { TARGET_WARM_POOL_SIZE, type WarmSpriteRow, createWarmStandbySprite } from "./warm-pool.ts";

export interface ControlPlaneDeps {
  readonly kv: cf.KVNamespace;
  readonly db: cf.D1Database;
  readonly adminToken: string;
  readonly stripeWebhookSecret?: string;
  readonly stripeApiKey?: string;
  readonly stripePriceId?: string;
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
  promoCode: Schema.optional(Schema.String),
  returnOrigin: Schema.optional(Schema.String),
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

const resolveSafeReturnOrigin = (raw: string | undefined, baseDomain: string): string => {
  const fallback = `https://${baseDomain}`;
  if (!raw) return fallback;
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    const allowed =
      host === baseDomain.toLowerCase() ||
      host.endsWith(`.${baseDomain.toLowerCase()}`) ||
      host.endsWith(".workers.dev") ||
      host === "localhost" ||
      host === "127.0.0.1";
    return allowed ? parsed.origin : fallback;
  } catch {
    return fallback;
  }
};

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
      "SELECT handle, sprite_name, sprite_url FROM instances WHERE org_id = ? AND status != 'deleted'",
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
        checkoutEnabled: Boolean(deps.stripeApiKey),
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
  const dashboardResponse = await handleDashboardRequest(request, {
    kv: deps.kv,
    db: deps.db,
    baseDomain: deps.baseDomain,
    flyApiToken: deps.flyApiToken,
    sprites2ApiToken: deps.sprites2ApiToken,
    sendEmailBinding: deps.sendEmailBinding,
    emailSendingDomain: deps.emailSendingDomain,
    resendApiKey: deps.resendApiKey,
    flyOrg: deps.flyOrg ?? "turbostart",
    stripeApiKey: deps.stripeApiKey,
    stripePriceId: deps.stripePriceId,
    stage: deps.stage,
    scheduleBackground: deps.scheduleBackground,
  });
  if (dashboardResponse) {
    return dashboardResponse;
  }

  // --- Public self-serve onboarding & checkout endpoints (CORS-enabled) ---
  if (method === "GET" && pathname === "/api/public/availability") {
    const rawHandle = url.searchParams.get("handle") ?? "";
    const check = validateHandle(rawHandle);
    if (!check.ok) {
      return json(
        { available: false, handle: normalizeHandle(rawHandle), reason: check.reason },
        200,
        true,
      );
    }

    const existingRoute = await deps.kv.get(routeKeyForHandle(check.handle));
    const existingInstance = await deps.db
      .prepare("SELECT handle FROM instances WHERE handle = ? AND status != 'deleted'")
      .bind(check.handle)
      .first<{ handle: string }>();

    if (existingRoute || existingInstance) {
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
    const authedAccount = await resolveAuthenticatedAccount(request, deps.db, deps.stage);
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
            error:
              "An account for this email already exists. Sign in to your dashboard to add another server.",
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
    const returnOrigin = resolveSafeReturnOrigin(parsed.value.returnOrigin, deps.baseDomain);
    const onboardingId = crypto.randomUUID();
    const accessToken = randomHex(24);
    const now = new Date().toISOString();
    const rawPromo = parsed.value.promoCode?.trim().toUpperCase() ?? "";

    // Path A: 100%-off comp / founder invite code stored in D1.
    if (rawPromo.length > 0) {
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

      const claim = await deps.db
        .prepare(
          `UPDATE promo_codes
           SET redeemed_count = redeemed_count + 1
           WHERE code = ? AND (max_redemptions IS NULL OR redeemed_count < max_redemptions)`,
        )
        .bind(promo.code)
        .run();
      if ((claim.meta?.changes ?? 0) === 0) {
        return json({ error: "That invite code has already been used." }, 400, true);
      }

      await deps.db
        .prepare(
          `INSERT INTO onboarding_sessions
            (id, access_token, handle, display_name, owner_email, org_slug, plan, promo_code, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'creating_sprite', ?, ?)`,
        )
        .bind(
          onboardingId,
          accessToken,
          handleCheck.handle,
          displayName,
          email,
          handleCheck.handle,
          plan,
          promo.code,
          now,
          now,
        )
        .run();

      const onboardingUrl = `${returnOrigin}/onboarding?id=${encodeURIComponent(onboardingId)}&token=${encodeURIComponent(accessToken)}`;
      if (deps.scheduleBackground && (deps.sprites2ApiToken || deps.flyApiToken)) {
        deps.scheduleBackground(
          runFullProvisioning(onboardingId, {
            kv: deps.kv,
            db: deps.db,
            baseDomain: deps.baseDomain,
            flyApiToken: deps.flyApiToken,
            sprites2ApiToken: deps.sprites2ApiToken,
            flyOrg: deps.flyOrg ?? "turbostart",
            stripeApiKey: deps.stripeApiKey,
            stripePriceId: deps.stripePriceId,
          }),
        );
      }
      // Never mint a dashboard session cookie without verified email ownership.
      // The onboarding token grants scoped access to this single new server setup only.
      return json({ mode: "comp", onboardingId, accessToken, onboardingUrl }, 201, true);
    }

    // Path B: Stripe Checkout (supports Stripe promotion codes like early-bird discounts).
    if (!deps.stripeApiKey) {
      return json(
        {
          error:
            "Public card checkout is not enabled yet. Enter an invite code to spin up a server now.",
        },
        503,
        true,
      );
    }

    await deps.db
      .prepare(
        `INSERT INTO onboarding_sessions
          (id, access_token, handle, display_name, owner_email, org_slug, plan, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'awaiting_payment', ?, ?)`,
      )
      .bind(
        onboardingId,
        accessToken,
        handleCheck.handle,
        displayName,
        email,
        handleCheck.handle,
        plan,
        now,
        now,
      )
      .run();

    try {
      const checkout = await createStripeCheckoutSession({
        stripeApiKey: deps.stripeApiKey,
        stripePriceId: deps.stripePriceId,
        onboardingId,
        accessToken,
        handle: handleCheck.handle,
        orgSlug: handleCheck.handle,
        ownerEmail: email,
        returnOrigin,
      });

      await deps.db
        .prepare(
          "UPDATE onboarding_sessions SET stripe_session_id = ?, updated_at = ? WHERE id = ?",
        )
        .bind(checkout.sessionId, new Date().toISOString(), onboardingId)
        .run();

      return json(
        {
          mode: "checkout",
          onboardingId,
          checkoutUrl: checkout.checkoutUrl,
        },
        201,
        true,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return json({ error: detail }, 502, true);
    }
  }

  const onboardingMatch = /^\/api\/public\/onboarding\/([a-zA-Z0-9-]+)$/.exec(pathname);
  if (onboardingMatch && method === "GET") {
    const id = onboardingMatch[1]!;
    const token = url.searchParams.get("token") ?? "";

    let session = await deps.db
      .prepare("SELECT * FROM onboarding_sessions WHERE id = ?")
      .bind(id)
      .first<OnboardingSessionRow>();
    if (!session || !constantTimeEqual(session.access_token, token)) {
      return json({ error: "Onboarding session not found." }, 404, true);
    }

    let shouldKickoff = false;
    if (session.status === "awaiting_payment" && deps.stripeApiKey) {
      // Only the Checkout session created for this signup can pay for it. A `session_id` from the
      // URL is caller-controlled, so trusting it lets one paid checkout unlock any unpaid signup.
      const checkSessionId = session.stripe_session_id;
      if (checkSessionId && (await verifyStripeCheckoutPaid(deps.stripeApiKey, checkSessionId))) {
        const now = new Date().toISOString();
        const claimed = await deps.db
          .prepare(
            "UPDATE onboarding_sessions SET status = 'creating_sprite', updated_at = ? WHERE id = ? AND status = 'awaiting_payment'",
          )
          .bind(now, session.id)
          .run();
        if ((claimed.meta?.changes ?? 0) > 0) {
          shouldKickoff = true;
        }
        session =
          (await deps.db
            .prepare("SELECT * FROM onboarding_sessions WHERE id = ?")
            .bind(id)
            .first<OnboardingSessionRow>()) ?? session;
      }
    }

    // If background setup has not updated in >35s while still in-progress, safely resume once.
    const inProgress =
      session.status === "creating_sprite" ||
      session.status === "bootstrapping" ||
      session.status === "starting_t3";
    const staleMs = Date.now() - Date.parse(session.updated_at);
    if (!shouldKickoff && inProgress && staleMs > 35_000) {
      const touch = await deps.db
        .prepare("UPDATE onboarding_sessions SET updated_at = ? WHERE id = ? AND updated_at = ?")
        .bind(new Date().toISOString(), session.id, session.updated_at)
        .run();
      if ((touch.meta?.changes ?? 0) > 0) {
        shouldKickoff = true;
      }
    }

    if (shouldKickoff && (deps.sprites2ApiToken || deps.flyApiToken)) {
      const onboardingDeps = {
        kv: deps.kv,
        db: deps.db,
        baseDomain: deps.baseDomain,
        flyApiToken: deps.flyApiToken,
        sprites2ApiToken: deps.sprites2ApiToken,
        flyOrg: deps.flyOrg ?? "turbostart",
        stripeApiKey: deps.stripeApiKey,
        stripePriceId: deps.stripePriceId,
      };
      if (deps.scheduleBackground) {
        deps.scheduleBackground(runFullProvisioning(session.id, onboardingDeps));
      } else {
        session = await runFullProvisioning(session.id, onboardingDeps);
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

    try {
      const result = await runOnboardingAction(
        session,
        parsed.value.action,
        {
          kv: deps.kv,
          db: deps.db,
          baseDomain: deps.baseDomain,
          flyApiToken: deps.flyApiToken,
          sprites2ApiToken: deps.sprites2ApiToken,
          flyOrg: deps.flyOrg ?? "turbostart",
          stripeApiKey: deps.stripeApiKey,
          stripePriceId: deps.stripePriceId,
        },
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
        500,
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
    const customerId = obj?.customer;
    const orgSlugFromMeta = obj?.metadata?.orgSlug;
    const now = new Date().toISOString();

    let nextStatus: SubscriptionStatus | undefined;
    if (event.type === "checkout.session.completed") {
      nextStatus = "active";
      const stripeSessionId = obj?.id;
      const onboardingId = obj?.metadata?.onboardingId;
      const pendingRows = stripeSessionId
        ? await deps.db
            .prepare(
              "SELECT id FROM onboarding_sessions WHERE stripe_session_id = ? AND status = 'awaiting_payment'",
            )
            .bind(stripeSessionId)
            .all<{ readonly id: string }>()
        : { results: [] as Array<{ readonly id: string }> };

      const targetIds = Array.from(
        new Set([
          ...(pendingRows.results ?? []).map((r) => r.id),
          ...(onboardingId ? [onboardingId] : []),
        ]),
      );

      const emailTransport = {
        sendEmailBinding: deps.sendEmailBinding,
        sendingDomain: deps.emailSendingDomain,
        resendApiKey: deps.resendApiKey,
      };
      const emailReady = isEmailTransportConfigured(emailTransport);
      const appHost = resolveAppHost(deps.baseDomain, deps.stage);

      for (const sessionRowId of targetIds) {
        const claimed = await deps.db
          .prepare(
            "UPDATE onboarding_sessions SET status = 'creating_sprite', updated_at = ? WHERE id = ? AND status = 'awaiting_payment'",
          )
          .bind(now, sessionRowId)
          .run();
        if (
          (claimed.meta?.changes ?? 0) > 0 &&
          deps.scheduleBackground &&
          (deps.sprites2ApiToken || deps.flyApiToken)
        ) {
          deps.scheduleBackground(
            (async () => {
              const finished = await runFullProvisioning(sessionRowId, {
                kv: deps.kv,
                db: deps.db,
                baseDomain: deps.baseDomain,
                flyApiToken: deps.flyApiToken,
                sprites2ApiToken: deps.sprites2ApiToken,
                flyOrg: deps.flyOrg ?? "turbostart",
                stripeApiKey: deps.stripeApiKey,
                stripePriceId: deps.stripePriceId,
              });
              if (!emailReady || finished.status !== "ready") return;
              const teamRow = await deps.db
                .prepare("SELECT name, owner_email FROM organizations WHERE slug = ?")
                .bind(finished.org_slug)
                .first<{ readonly name: string; readonly owner_email: string }>();
              if (!teamRow) return;
              const targetEmail = normalizeEmail(finished.owner_email);
              if (targetEmail === normalizeEmail(teamRow.owner_email)) return;
              try {
                const delivered = await sendTeammateOnboardingEmail({
                  transport: emailTransport,
                  toEmail: targetEmail,
                  invitedByEmail: normalizeEmail(teamRow.owner_email),
                  teamName: teamRow.name,
                  handle: finished.handle,
                  publicUrl: `https://${finished.handle}.${deps.baseDomain}`,
                  baseDomain: deps.baseDomain,
                  appHost,
                });
                await deps.db
                  .prepare(
                    "INSERT INTO health_events (id, instance_handle, event_type, status_code, latency_ms, detail, created_at) VALUES (?, ?, 'provision', 200, 0, ?, ?)",
                  )
                  .bind(
                    crypto.randomUUID(),
                    finished.handle,
                    `Invite email sent to ${targetEmail}${delivered.messageId ? ` (${delivered.messageId})` : ""}`,
                    new Date().toISOString(),
                  )
                  .run()
                  .catch(() => undefined);
              } catch (err) {
                const detail = err instanceof Error ? err.message : String(err);
                await deps.db
                  .prepare(
                    "INSERT INTO health_events (id, instance_handle, event_type, status_code, latency_ms, detail, created_at) VALUES (?, ?, 'provision', 502, 0, ?, ?)",
                  )
                  .bind(
                    crypto.randomUUID(),
                    finished.handle,
                    `Invite email failed for ${targetEmail}: ${detail.slice(0, 200)}`,
                    new Date().toISOString(),
                  )
                  .run()
                  .catch(() => undefined);
              }
            })(),
          );
        }
      }
    } else if (
      event.type === "customer.subscription.created" ||
      event.type === "customer.subscription.updated"
    ) {
      nextStatus = mapStripeStatus(obj?.status);
    } else if (event.type === "customer.subscription.deleted") {
      nextStatus = "canceled";
    } else if (event.type === "invoice.payment_failed") {
      nextStatus = "past_due";
    }

    if (nextStatus && (customerId || orgSlugFromMeta)) {
      const org = orgSlugFromMeta
        ? await deps.db
            .prepare("SELECT * FROM organizations WHERE slug = ?")
            .bind(normalizeHandle(orgSlugFromMeta))
            .first<OrgRow>()
        : await deps.db
            .prepare("SELECT * FROM organizations WHERE stripe_customer_id = ?")
            .bind(customerId ?? "")
            .first<OrgRow>();

      if (org) {
        const subId = event.type?.startsWith("customer.subscription.")
          ? (obj?.id ?? org.stripe_subscription_id)
          : (obj?.subscription ?? org.stripe_subscription_id);

        await deps.db
          .prepare(
            "UPDATE organizations SET subscription_status = ?, stripe_customer_id = COALESCE(?, stripe_customer_id), stripe_subscription_id = COALESCE(?, stripe_subscription_id), updated_at = ? WHERE id = ?",
          )
          .bind(nextStatus, customerId ?? null, subId ?? null, now, org.id)
          .run();

        await syncOrgRouteStatus(deps, org.id, org.slug, nextStatus);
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

    const [teamCountRow, serverGroups, spriteUsage] = await Promise.all([
      deps.db.prepare("SELECT COUNT(*) AS total FROM organizations").first<{ total: number }>(),
      deps.db
        .prepare(
          `SELECT status, provider, COUNT(*) AS total
           FROM instances
           WHERE status != 'deleted'
           GROUP BY status, provider`,
        )
        .all<{ status: string; provider: string; total: number }>(),
      deps.sprites2ApiToken
        ? new Sprites2Client(deps.sprites2ApiToken).getOrgUsageBySprite().catch(() => [])
        : Promise.resolve([]),
    ]);

    const lines: string[] = [
      "# HELP turbostart_teams_total Total teams in turbostart control plane.",
      "# TYPE turbostart_teams_total gauge",
      `turbostart_teams_total ${teamCountRow?.total ?? 0}`,
      "# HELP turbostart_servers_total Active servers grouped by status and provider.",
      "# TYPE turbostart_servers_total gauge",
    ];
    for (const row of serverGroups.results ?? []) {
      lines.push(
        `turbostart_servers_total{status="${esc(row.status)}",provider="${esc(row.provider)}"} ${row.total}`,
      );
    }

    lines.push(
      "# HELP turbostart_sprite_cpu_seconds_mtd Month-to-date CPU seconds per Fly Sprite 2.",
      "# TYPE turbostart_sprite_cpu_seconds_mtd gauge",
      "# HELP turbostart_sprite_ram_gb_hours_mtd Month-to-date reserved RAM GB-hours per Fly Sprite 2.",
      "# TYPE turbostart_sprite_ram_gb_hours_mtd gauge",
      "# HELP turbostart_sprite_storage_gb_avg Average disk footprint in GB per Fly Sprite 2.",
      "# TYPE turbostart_sprite_storage_gb_avg gauge",
      "# HELP turbostart_sprite_estimated_monthly_usd Estimated month-to-date Fly COGS in USD.",
      "# TYPE turbostart_sprite_estimated_monthly_usd gauge",
      "# HELP turbostart_sprite_margin_percent_at_9usd Estimated gross margin percent at $9/mo ($8.44 net after Stripe).",
      "# TYPE turbostart_sprite_margin_percent_at_9usd gauge",
    );

    let totalEstimatedUsd = 0;
    for (const s of spriteUsage) {
      const spriteLabel = esc(s.spriteName);
      const marginPct = Math.round(((8.44 - s.estimatedMonthlyUsd) / 8.44) * 1000) / 10;
      totalEstimatedUsd += s.estimatedMonthlyUsd;
      lines.push(`turbostart_sprite_cpu_seconds_mtd{sprite="${spriteLabel}"} ${s.cpuSeconds}`);
      lines.push(`turbostart_sprite_ram_gb_hours_mtd{sprite="${spriteLabel}"} ${s.ramGbHours}`);
      lines.push(`turbostart_sprite_storage_gb_avg{sprite="${spriteLabel}"} ${s.storageGbAvg}`);
      lines.push(
        `turbostart_sprite_estimated_monthly_usd{sprite="${spriteLabel}"} ${s.estimatedMonthlyUsd}`,
      );
      lines.push(`turbostart_sprite_margin_percent_at_9usd{sprite="${spriteLabel}"} ${marginPct}`);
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
    const handle = normalizeHandle(adminTeardownMatch[1]!);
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

    const slug = normalizeHandle(parsed.value.slug);
    if (slug.length < 2) {
      return json({ error: "Organization slug must be at least 2 characters" }, 400);
    }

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

    const handleCheck = validateHandle(parsed.value.handle);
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
    const handleCheck = validateHandle(rawHandle);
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
      const record: TenantRouteRecord = {
        handle: handleCheck.handle,
        orgSlug: parsed.value.orgSlug ?? "default",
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
    const handle = normalizeHandle(eventsMatch[1]!);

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
