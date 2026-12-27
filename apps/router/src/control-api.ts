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
import { databaseFields } from "@turbostart/core/fields";
import {
  healthEvents,
  instances,
  launchRequests,
  onboardingSessions,
  organizations,
  warmSprites,
} from "@turbostart/core/schema";
import {
  DrizzleQueryError,
  and,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { countSignupEvent, normalizeEmail, resolveAppHost } from "./auth.ts";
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
import { excluded, operationError, type Database } from "./database.ts";
import {
  SetupBusyError,
  ensureGoldenSprites2Checkpoint,
  runFullProvisioning,
  runOnboardingAction,
  toPublicOnboardingView,
} from "./onboarding.ts";
import { hardenSpriteOrigin } from "./origin-hardening.ts";
import { WorkerSpritesClient } from "./sprites-worker.ts";
import { Sprites2Client } from "./sprites2-worker.ts";
import { authorizeSetup, teamsFor } from "./team-access.ts";
import { TARGET_WARM_POOL_SIZE, type WarmSpriteRow, createWarmStandbySprite } from "./warm-pool.ts";
import { verifiedAccount } from "./workos.ts";

export interface ControlPlaneDeps {
  readonly commerce?: DashboardDeps["commerce"];
  readonly credentialsKey?: string;
  readonly workos?: DashboardDeps["workos"];
  readonly kv: cf.KVNamespace;
  readonly db: Database;
  readonly adminToken: string;
  readonly stripeWebhookSecret?: string;
  readonly stripeApiKey?: string;
  readonly testEmails?: readonly string[];
  readonly operatorEmails?: readonly string[];
  readonly stripePrices?: DashboardDeps["stripePrices"];
  readonly stripePortalConfigId?: string;
  readonly flyApiToken?: string;
  readonly sprites2ApiToken?: string;
  readonly sendEmailBinding?: cf.SendEmail;
  readonly emailSendingDomain?: string;
  readonly resendApiKey?: string;
  readonly flyOrg?: string;
  readonly stage: string;
  readonly revision?: string;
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
  originSecret: Schema.optional(Schema.String),
});

const PublicSignupPayload = Schema.Struct({
  handle: Schema.String,
  email: Schema.String,
  displayName: Schema.optional(Schema.String),
  plan: Schema.optional(Schema.Literals(["personal", "business"])),
  machineTier: Schema.optional(MachineTier),
  // Requests from older clients must never turn a free order into a paid one.
  promoCode: Schema.optionalKey(Schema.Never),
  useInvite: Schema.optionalKey(Schema.Never),
});

const PublicActionPayload = Schema.Struct({
  token: Schema.String,
  action: Schema.Literals(["health", "restart", "update", "rollback", "pair", "retry"]),
});

const json = <Data>(data: Data, status = 200, cors = false): Response => {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  if (cors) {
    headers.set("access-control-allow-origin", "*");
    headers.set("access-control-allow-methods", "GET, POST, OPTIONS");
    headers.set("access-control-allow-headers", "content-type, authorization");
  }
  return new Response(JSON.stringify(data), { status, headers });
};

const StripeWebhookEvent = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(
    Schema.Struct({
      object: Schema.optionalKey(
        Schema.Struct({
          id: Schema.optionalKey(Schema.NullOr(Schema.String)),
          customer: Schema.optionalKey(Schema.NullOr(Schema.String)),
          subscription: Schema.optionalKey(Schema.NullOr(Schema.String)),
          parent: Schema.optionalKey(
            Schema.NullOr(
              Schema.Struct({
                subscription_details: Schema.optionalKey(
                  Schema.NullOr(
                    Schema.Struct({
                      subscription: Schema.optionalKey(Schema.NullOr(Schema.String)),
                    }),
                  ),
                ),
              }),
            ),
          ),
          status: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      ),
    }),
  ),
});

const WarmPoolPayload = Schema.Struct({
  count: Schema.Number,
});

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

const ROUTE_SYNC_KV_BULK_LIMIT = 100;
const ROUTE_SYNC_CONCURRENCY = 5;

const PreservedRouteFields = Schema.Struct({
  originSecret: Schema.optionalKey(Schema.String),
  publicDemo: Schema.optionalKey(Schema.Boolean),
  demoBearerToken: Schema.optionalKey(Schema.String),
});

const decodePreservedRoute = Schema.decodeUnknownOption(PreservedRouteFields);

const syncOrgRouteStatus = async (
  deps: ControlPlaneDeps,
  orgId: string,
  orgSlug: string,
  status: SubscriptionStatus,
): Promise<void> => {
  const entitled = isSubscriptionEntitled(status);
  const rows = await deps.db
    .select({
      handle: instances.handle,
      sprite_name: instances.spriteName,
      sprite_url: instances.spriteUrl,
      provider: instances.provider,
    })
    .from(instances)
    .where(
      and(
        eq(instances.orgId, orgId),
        ne(instances.status, "deleted"),
        notExists(
          deps.db
            .select({ one: sql`1` })
            .from(onboardingSessions)
            .where(
              and(
                eq(onboardingSessions.handle, instances.handle),
                or(
                  isNotNull(onboardingSessions.promoCode),
                  eq(onboardingSessions.status, "deleting"),
                ),
              ),
            ),
        ),
      ),
    )
    .all();

  if (rows.length === 0) return;

  const now = new Date().toISOString();
  const routeStatus = entitled ? "active" : "suspended";
  const urlAuth = entitled ? "public" : "sprite";
  const s2 = deps.sprites2ApiToken ? new Sprites2Client(deps.sprites2ApiToken) : undefined;
  const s1 = deps.flyApiToken
    ? new WorkerSpritesClient(deps.flyApiToken, deps.flyOrg ?? "turbostart")
    : undefined;

  // Bulk-read existing KV route records as raw text (chunks of 100) so one malformed JSON
  // record never fails its neighbors or gets silently overwritten without its preserved secrets.
  const rawRoutes = new Map<string, string | null>();
  const unreadableKeys = new Map<string, Error>();
  const allKeys = rows.map((row) => routeKeyForHandle(row.handle));
  const toError = (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause)));
  for (let i = 0; i < allKeys.length; i += ROUTE_SYNC_KV_BULK_LIMIT) {
    const chunk = allKeys.slice(i, i + ROUTE_SYNC_KV_BULK_LIMIT);
    try {
      const chunkMap = await deps.kv.get(chunk, "text");
      for (const key of chunk) {
        rawRoutes.set(key, chunkMap.get(key) ?? null);
      }
    } catch (error) {
      const err = toError(error);
      for (const key of chunk) {
        unreadableKeys.set(key, err);
      }
    }
  }

  let firstError: Error | undefined;
  const recordError = (error: Error) => {
    if (firstError === undefined) firstError = error;
  };

  let cursor = 0;
  const workerCount = Math.min(ROUTE_SYNC_CONCURRENCY, rows.length);
  const runWorker = async () => {
    for (;;) {
      const index = cursor++;
      if (index >= rows.length) return;
      const row = rows[index]!;
      const key = routeKeyForHandle(row.handle);

      const readError = unreadableKeys.get(key);
      if (readError) {
        recordError(readError);
        continue;
      }

      const raw = rawRoutes.get(key) ?? null;
      let existing: typeof PreservedRouteFields.Type | undefined;
      if (raw !== null) {
        try {
          const decoded = decodePreservedRoute(JSON.parse(raw));
          if (Option.isNone(decoded)) {
            recordError(new Error(`Invalid KV route record for ${row.handle}`));
            continue;
          }
          existing = decoded.value;
        } catch {
          recordError(new Error(`Invalid KV route record for ${row.handle}`));
          continue;
        }
      }

      let record: TenantRouteRecord = {
        handle: row.handle,
        orgSlug,
        spriteName: row.sprite_name,
        spriteUrl: row.sprite_url,
        status: routeStatus,
        updatedAt: now,
      };
      if (existing?.originSecret) record = { ...record, originSecret: existing.originSecret };
      if (existing?.publicDemo) record = { ...record, publicDemo: existing.publicDemo };
      if (existing?.demoBearerToken)
        record = { ...record, demoBearerToken: existing.demoBearerToken };

      try {
        await deps.kv.put(key, JSON.stringify(record));
      } catch (error) {
        recordError(toError(error));
        continue;
      }

      // Enforce suspension/reactivation at Fly's edge too so direct *.sprites.app access cannot bypass billing.
      if (row.provider === "fly-sprite-v2" && s2) {
        await s2.setUrlAuth(row.sprite_name, urlAuth).catch(() => undefined);
        if (!entitled) {
          await s2.suspendSprite(row.sprite_name).catch(() => undefined);
        }
      } else if (row.provider === "fly-sprite" && s1) {
        await s1.setUrlAuth(row.sprite_name, urlAuth).catch(() => undefined);
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  if (firstError !== undefined) throw firstError;
};

export async function handleControlRequest(request: Request, deps: ControlPlaneDeps) {
  try {
    return await dispatch(request, deps);
  } catch (error) {
    if (!(error instanceof DrizzleQueryError)) throw error;
    return new Response(JSON.stringify({ error: operationError(error) }), {
      status: 503,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...corsHeadersForRequest(request, deps.baseDomain),
      },
    });
  }
}

const dispatch = async (request: Request, deps: ControlPlaneDeps): Promise<Response> => {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method.toUpperCase();
  const billingDeps: DashboardDeps = { ...deps, flyOrg: deps.flyOrg ?? "turbostart" };
  const appHost = resolveAppHost(deps.baseDomain, deps.stage);
  const appOrigin = `https://${appHost}`;

  const json = <Data>(data: Data, status = 200, cors = false): Response => {
    const headers = new Headers({
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    if (cors) {
      for (const [key, value] of Object.entries(corsHeadersForRequest(request, deps.baseDomain))) {
        headers.set(key, value);
      }
    }
    return new Response(JSON.stringify(data), { status, headers });
  };

  if (method === "GET" && (pathname === "/" || pathname === "/api/health")) {
    return new Response(
      JSON.stringify({
        ok: true,
        service: "turbostart-router",
        stage: deps.stage,
        revision: deps.revision ?? "local",
        domain: deps.baseDomain,
        checkoutEnabled: checkoutEnabled(billingDeps),
        commerceRuntime: deps.commerce?.runtime(),
        payments: deps.commerce && deps.stripeApiKey ? "stripe-test" : undefined,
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
      pathname.startsWith("/api/billing/") ||
      pathname.startsWith("/api/operator/"))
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
    await countSignupEvent(deps.db, parsed.value.event);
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
      .insert(launchRequests)
      .values({ email, createdAt: new Date().toISOString() })
      .onConflictDoNothing()
      .run();
    return json({ ok: true }, 200, true);
  }

  // --- Public self-serve onboarding & checkout endpoints (CORS-enabled) ---
  if (method === "GET" && pathname === "/api/public/availability") {
    const rawHandle = url.searchParams.get("handle") ?? "";
    let account: Awaited<ReturnType<typeof verifiedAccount>> | undefined;
    const resolveAccount = async () => {
      if (account === undefined) account = await verifiedAccount(request, billingDeps);
      return account;
    };

    let check = validateHandle(rawHandle);
    if (!check.ok) {
      const privileged = validateHandle(rawHandle, { canUseReservedHandles: true });
      if (check.requiresVerification || privileged.ok || privileged.reason !== check.reason) {
        check = validateHandle(rawHandle, await resolveAccount());
      }
      if (!check.ok) {
        return json({ available: false, handle: rawHandle, reason: check.reason }, 200, true);
      }
    }

    const [existingRoute, existingInstance, reservation] = await Promise.all([
      deps.kv.get(routeKeyForHandle(check.handle)),
      deps.db
        .select({ handle: instances.handle })
        .from(instances)
        .where(and(eq(instances.handle, check.handle), ne(instances.status, "deleted")))
        .limit(1)
        .get(),
      deps.db
        .select({ status: onboardingSessions.status, owner_email: organizations.ownerEmail })
        .from(onboardingSessions)
        .leftJoin(organizations, eq(organizations.slug, onboardingSessions.orgSlug))
        .where(eq(onboardingSessions.handle, check.handle))
        .limit(1)
        .get(),
    ]);

    if (existingRoute || existingInstance) {
      return json(
        {
          available: false,
          handle: check.handle,
          reason: `${check.handle}.${appHost} is already taken.`,
        },
        200,
        true,
      );
    }

    if (reservation) {
      const canResume =
        reservation.status === "awaiting_payment" &&
        reservation.owner_email === (await resolveAccount())?.email;
      if (!canResume) {
        return json(
          {
            available: false,
            handle: check.handle,
            reason: `${check.handle}.${appHost} is already taken.`,
          },
          200,
          true,
        );
      }
    }

    return json({ available: true, handle: check.handle }, 200, true);
  }

  if (method === "POST" && pathname === "/api/public/signup") {
    const parsed = await decodeJson(request, PublicSignupPayload);
    if (!parsed.ok) return json({ error: "Invalid signup request." }, 400, true);

    const email = normalizeEmail(parsed.value.email);
    const authedAccount = await verifiedAccount(request, billingDeps);
    const handleCheck = validateHandle(
      parsed.value.handle,
      authedAccount?.email === email ? authedAccount : null,
    );
    if (!handleCheck.ok) {
      return json({ error: handleCheck.reason }, 400, true);
    }

    if (!email.includes("@") || !email.includes(".")) {
      return json({ error: "Enter a valid email address." }, 400, true);
    }

    if (authedAccount?.workosOrgId || authedAccount?.agent)
      return json({ error: "Create a server from your workspace dashboard." }, 403, true);

    if (!checkoutEnabled(billingDeps))
      return json({ error: "Subscriptions are temporarily unavailable." }, 503, true);
    if (authedAccount?.email !== email)
      return json({ error: "Sign in with this email before starting checkout." }, 401, true);

    const existingRoute = await deps.kv.get(routeKeyForHandle(handleCheck.handle));
    const existingInstance = await deps.db
      .select({ handle: instances.handle })
      .from(instances)
      .where(and(eq(instances.handle, handleCheck.handle), ne(instances.status, "deleted")))
      .limit(1)
      .get();
    if (existingRoute || existingInstance) {
      return json({ error: `${handleCheck.handle}.${appHost} is already taken.` }, 409, true);
    }

    const displayName = parsed.value.displayName?.trim() || handleCheck.handle;
    const personal = (await teamsFor(deps.db, authedAccount)).find(
      (team) => team.owner_email === email && team.kind === "personal",
    );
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
      .select(databaseFields(onboardingSessions))
      .from(onboardingSessions)
      .where(eq(onboardingSessions.id, id))
      .limit(1)
      .get();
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
        .update(onboardingSessions)
        .set({ updatedAt: new Date().toISOString() })
        .where(
          and(
            eq(onboardingSessions.id, session.id),
            eq(onboardingSessions.updatedAt, session.updated_at),
          ),
        )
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

    return json({ session: toPublicOnboardingView(session, appHost) }, 200, true);
  }

  const onboardingActionMatch = /^\/api\/public\/onboarding\/([a-zA-Z0-9-]+)\/actions$/.exec(
    pathname,
  );
  if (onboardingActionMatch && method === "POST") {
    const id = onboardingActionMatch[1]!;
    const parsed = await decodeJson(request, PublicActionPayload);
    if (!parsed.ok) return json({ error: "Invalid action request." }, 400, true);

    const session = await deps.db
      .select(databaseFields(onboardingSessions))
      .from(onboardingSessions)
      .where(eq(onboardingSessions.id, id))
      .limit(1)
      .get();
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
      .select({
        subscription_status: organizations.subscriptionStatus,
        stripe_subscription_id: organizations.stripeSubscriptionId,
      })
      .from(organizations)
      .where(eq(organizations.slug, session.org_slug))
      .limit(1)
      .get();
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
          session: toPublicOnboardingView(result.session, appHost),
        },
        200,
        true,
      );
    } catch (error) {
      return json(
        { ok: false, error: operationError(error) },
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

    let event: typeof StripeWebhookEvent.Type;
    try {
      event = Schema.decodeUnknownSync(StripeWebhookEvent)(JSON.parse(rawBody));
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
            .select(databaseFields(organizations))
            .from(organizations)
            .where(
              and(
                eq(organizations.stripeSubscriptionId, subId),
                eq(organizations.stripeCustomerId, obj.customer),
              ),
            )
            .limit(1)
            .get()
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
          .update(organizations)
          .set({ subscriptionStatus: status, updatedAt: new Date().toISOString() })
          .where(
            and(
              eq(organizations.id, org.id),
              eq(organizations.stripeSubscriptionId, subId),
              or(ne(organizations.subscriptionStatus, "canceled"), sql`${status} = 'canceled'`),
            ),
          )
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
      deps.db.select({ total: count() }).from(organizations).limit(1).get(),
      deps.db
        .select({
          status: instances.status,
          provider: instances.provider,
          sprite_name: instances.spriteName,
        })
        .from(instances)
        .where(ne(instances.status, "deleted"))
        .all(),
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
    for (const server of servers) {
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
        "# HELP turbostart_fly_running All running Sprites including demo, canary and untracked VMs.",
        "# TYPE turbostart_fly_running gauge",
        `turbostart_fly_running ${inventory.filter((vm) => vm.status === "running").length}`,
      );
    }

    const sizes = await deps.db
      .select({ sprite_name: instances.spriteName, machine_tier: instances.machineTier })
      .from(instances)
      .innerJoin(onboardingSessions, eq(onboardingSessions.handle, instances.handle))
      .innerJoin(organizations, eq(instances.orgId, organizations.id))
      .where(
        and(
          ne(instances.status, "deleted"),
          isNull(onboardingSessions.promoCode),
          isNotNull(organizations.stripeSubscriptionId),
          inArray(organizations.subscriptionStatus, ["active", "trialing"]),
        ),
      )
      .all();
    const tiers = new Map(sizes.map((row) => [row.sprite_name, row.machine_tier]));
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

  // --- Admin warm pool management ---
  if (pathname === "/api/pool" && method === "GET") {
    const rows = await deps.db
      .select(databaseFields(warmSprites))
      .from(warmSprites)
      .orderBy(desc(warmSprites.createdAt))
      .limit(50)
      .all();
    const spritesList = rows;
    const readyCount = spritesList.filter((s) => s.status === "ready").length;
    return json({ readyCount, targetSize: TARGET_WARM_POOL_SIZE, sprites: spritesList });
  }

  if (pathname === "/api/pool/warm" && method === "POST") {
    if (!deps.flyApiToken) {
      return json({ error: "FLY_API_TOKEN is not configured on this worker." }, 503);
    }
    let count = 1;
    try {
      const body = Schema.decodeUnknownOption(WarmPoolPayload)(await request.json());
      if (Option.isSome(body) && Number.isFinite(body.value.count)) {
        count = Math.max(1, Math.min(5, Math.round(body.value.count)));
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
    const canary = appHost !== deps.baseDomain;
    const isDeletableForStage = (name: string): boolean => {
      if (name === "ts-studio" || name.startsWith("ts-golden-")) return false;
      if (canary) return name.startsWith("ts-canary-") || /^ts-pool-[0-9a-f]{8}$/.test(name);
      return !name.startsWith("ts-canary-");
    };

    const instance = await deps.db
      .select({ sprite_name: instances.spriteName, provider: instances.provider })
      .from(instances)
      .where(eq(instances.handle, handle))
      .limit(1)
      .get();
    const session = await deps.db
      .select({ sprite_name: onboardingSessions.spriteName })
      .from(onboardingSessions)
      .where(eq(onboardingSessions.handle, handle))
      .orderBy(desc(onboardingSessions.createdAt))
      .limit(1)
      .get();

    const route = await deps.kv.get<TenantRouteRecord>(routeKeyForHandle(handle), "json");
    const recordedSprites = [
      ...new Set(
        [instance?.sprite_name, session?.sprite_name, route?.spriteName].filter(
          (name): name is string => Boolean(name),
        ),
      ),
    ];
    const spriteNames =
      recordedSprites.length > 0
        ? recordedSprites.filter(isDeletableForStage)
        : [spriteNameForHandle(handle, canary ? "ts-canary" : "ts")].filter(isDeletableForStage);
    if (spriteNames.length === 0) {
      return json(
        { error: "Refusing to tear down protected or cross-stage sprite; records were preserved." },
        409,
      );
    }
    const spriteName = spriteNames[0]!;

    const providerReady = Match.value(instance?.provider).pipe(
      Match.when("fly-sprite-v2", () => Boolean(deps.sprites2ApiToken)),
      Match.when("fly-sprite", () => Boolean(deps.flyApiToken)),
      Match.orElse(() => Boolean(deps.sprites2ApiToken || deps.flyApiToken)),
    );
    if (!providerReady) {
      return json(
        {
          error:
            "Required Sprite backend credentials are not configured; database records were preserved.",
        },
        503,
      );
    }

    try {
      const sprites2 = deps.sprites2ApiToken ? new Sprites2Client(deps.sprites2ApiToken) : null;
      const sprites = deps.flyApiToken
        ? new WorkerSpritesClient(deps.flyApiToken, deps.flyOrg ?? "turbostart")
        : null;
      for (const name of spriteNames) {
        if (sprites2) await sprites2.deleteSprite(name);
        if (sprites) await sprites.deleteSprite(name);
      }
    } catch (cause) {
      return json(
        {
          error: "Failed to delete server sprite; database records were preserved.",
          detail: cause instanceof Error ? cause.message : String(cause),
        },
        502,
      );
    }
    await deps.kv.delete(routeKeyForHandle(handle));
    await deps.db.delete(instances).where(eq(instances.handle, handle)).run();
    await deps.db.delete(onboardingSessions).where(eq(onboardingSessions.handle, handle)).run();
    for (const name of spriteNames) {
      await deps.db.delete(warmSprites).where(eq(warmSprites.spriteName, name)).run();
    }

    return json({ tornDown: true, handle, spriteName });
  }

  // --- Organizations ---
  if (pathname === "/api/orgs" && method === "GET") {
    const rows = await deps.db
      .select(databaseFields(organizations))
      .from(organizations)
      .orderBy(desc(organizations.createdAt))
      .limit(200)
      .all();
    return json({ organizations: rows });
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
      .insert(organizations)
      .values({
        id,
        slug,
        name: parsed.value.name,
        kind,
        ownerEmail: parsed.value.ownerEmail,
        stripeCustomerId: parsed.value.stripeCustomerId ?? null,
        subscriptionStatus: parsed.value.subscriptionStatus ?? "inactive",
        maxInstances,
        defaultMachineTier: parsed.value.defaultMachineTier ?? "starter",
        defaultSkillsRepo: parsed.value.defaultSkillsRepo ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: organizations.slug,
        set: {
          name: excluded(organizations.name),
          kind: excluded(organizations.kind),
          subscriptionStatus: excluded(organizations.subscriptionStatus),
          maxInstances: excluded(organizations.maxInstances),
          defaultMachineTier: excluded(organizations.defaultMachineTier),
          defaultSkillsRepo: excluded(organizations.defaultSkillsRepo),
          updatedAt: excluded(organizations.updatedAt),
        },
      })
      .run();

    const org = await deps.db
      .select(databaseFields(organizations))
      .from(organizations)
      .where(eq(organizations.slug, slug))
      .limit(1)
      .get();

    return json({ organization: org }, 201);
  }

  const orgMatch = /^\/api\/orgs\/([a-z0-9-]+)$/.exec(pathname);
  if (orgMatch && method === "PATCH") {
    const slug = orgMatch[1]!;
    const parsed = await decodeJson(request, PatchOrgPayload);
    if (!parsed.ok) return parsed.response;

    const existing = await deps.db
      .select(databaseFields(organizations))
      .from(organizations)
      .where(eq(organizations.slug, slug))
      .limit(1)
      .get();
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
      .update(organizations)
      .set({
        subscriptionStatus: nextStatus,
        maxInstances: nextMax,
        defaultMachineTier: nextTier,
        defaultSkillsRepo: nextSkills,
        stripeCustomerId: nextCustomer,
        stripeSubscriptionId: nextSub,
        updatedAt: now,
      })
      .where(eq(organizations.id, existing.id))
      .run();

    if (parsed.value.subscriptionStatus !== undefined) {
      await syncOrgRouteStatus(deps, existing.id, existing.slug, nextStatus);
    }

    const updated = await deps.db
      .select(databaseFields(organizations))
      .from(organizations)
      .where(eq(organizations.id, existing.id))
      .limit(1)
      .get();
    return json({ organization: updated });
  }

  // --- Org instances ---
  const orgInstancesMatch = /^\/api\/orgs\/([a-z0-9-]+)\/instances$/.exec(pathname);
  if (orgInstancesMatch && method === "GET") {
    const slug = orgInstancesMatch[1]!;
    const org = await deps.db
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.slug, slug))
      .limit(1)
      .get();
    if (!org) return json({ error: "Organization not found" }, 404);

    const rows = await deps.db
      .select(databaseFields(instances))
      .from(instances)
      .where(and(eq(instances.orgId, org.id), ne(instances.status, "deleted")))
      .orderBy(desc(instances.createdAt))
      .all();
    return json({ instances: rows });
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
      .select(databaseFields(organizations))
      .from(organizations)
      .where(eq(organizations.slug, slug))
      .limit(1)
      .get();
    if (!org) return json({ error: "Organization not found" }, 404);

    const countRow = await deps.db
      .select({ total: count() })
      .from(instances)
      .where(
        and(
          eq(instances.orgId, org.id),
          ne(instances.status, "deleted"),
          ne(instances.handle, handleCheck.handle),
        ),
      )
      .limit(1)
      .get();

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
    const publicUrl = `https://${handleCheck.handle}.${appHost}`;

    await deps.db
      .insert(instances)
      .values({
        id: crypto.randomUUID(),
        orgId: org.id,
        ownerEmail: parsed.value.ownerEmail,
        handle: handleCheck.handle,
        displayName: parsed.value.displayName,
        provider: "fly-sprite",
        machineTier: parsed.value.machineTier ?? org.default_machine_tier,
        spriteName,
        spriteUrl: parsed.value.spriteUrl,
        publicUrl,
        status: "running",
        lastCheckpointId: parsed.value.lastCheckpointId ?? null,
        t3Version: parsed.value.t3Version ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: instances.handle,
        set: {
          credentialsVersion: sql`CASE WHEN ${instances.spriteName} = ${excluded(instances.spriteName)} THEN ${instances.credentialsVersion} ELSE 0 END`,
          displayName: excluded(instances.displayName),
          machineTier: excluded(instances.machineTier),
          spriteName: excluded(instances.spriteName),
          spriteUrl: excluded(instances.spriteUrl),
          status: "running",
          lastCheckpointId: sql`COALESCE(${excluded(instances.lastCheckpointId)}, ${instances.lastCheckpointId})`,
          t3Version: sql`COALESCE(${excluded(instances.t3Version)}, ${instances.t3Version})`,
          updatedAt: excluded(instances.updatedAt),
        },
      })
      .run();

    const existingRoute = await deps.kv.get<TenantRouteRecord>(
      routeKeyForHandle(handleCheck.handle),
      "json",
    );
    const sameSprite =
      existingRoute &&
      existingRoute.orgSlug === org.slug &&
      existingRoute.spriteName === spriteName;
    let routeRecord: TenantRouteRecord = {
      handle: handleCheck.handle,
      orgSlug: org.slug,
      spriteName,
      spriteUrl: parsed.value.spriteUrl,
      status: "active",
      updatedAt: now,
    };
    if (sameSprite && existingRoute.originSecret) {
      routeRecord = { ...routeRecord, originSecret: existingRoute.originSecret };
    }
    if (sameSprite && existingRoute.publicDemo) {
      routeRecord = { ...routeRecord, publicDemo: existingRoute.publicDemo };
    }
    if (sameSprite && existingRoute.demoBearerToken) {
      routeRecord = { ...routeRecord, demoBearerToken: existingRoute.demoBearerToken };
    }
    await deps.kv.put(routeKeyForHandle(handleCheck.handle), JSON.stringify(routeRecord));
    await syncPrivateServer(billingDeps, handleCheck.handle, spriteName).catch(() => undefined);

    const instance = await deps.db
      .select(databaseFields(instances))
      .from(instances)
      .where(eq(instances.handle, handleCheck.handle))
      .limit(1)
      .get();

    const { demoBearerToken: _redacted, originSecret: _originSecret, ...safeRoute } = routeRecord;
    return json({ instance, route: safeRoute }, 201);
  }

  const orgInstanceDeleteMatch = /^\/api\/orgs\/([a-z0-9-]+)\/instances\/([a-z0-9-]+)$/.exec(
    pathname,
  );
  if (orgInstanceDeleteMatch && method === "DELETE") {
    const [, slug, handle] = orgInstanceDeleteMatch;
    if (!slug || !handle) return json({ error: "Invalid server address" }, 400);
    const org = await deps.db
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.slug, slug))
      .limit(1)
      .get();
    if (!org) return json({ error: "Organization not found" }, 404);

    await deps.db
      .update(instances)
      .set({ status: "deleted", updatedAt: new Date().toISOString() })
      .where(and(eq(instances.orgId, org.id), eq(instances.handle, handle)))
      .run();
    await deps.kv.delete(routeKeyForHandle(handle));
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

  // --- Admin zero-downtime origin hardening rollout for existing Sprites ---
  const hardenOriginMatch = /^\/api\/instances\/([a-z0-9-]+)\/harden-origin$/.exec(pathname);
  if (hardenOriginMatch && method === "POST") {
    const result = await hardenSpriteOrigin(deps, hardenOriginMatch[1]!);
    if (!result.ok) {
      const payload = result.detail
        ? { error: result.error, detail: result.detail }
        : { error: result.error };
      return json(payload, result.status);
    }
    return json(result);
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
      const { demoBearerToken: _redacted, originSecret: _originSecret, ...safeRoute } = value;
      return json({ route: safeRoute });
    }

    if (method === "PUT") {
      const parsed = await decodeJson(request, PutRoutePayload);
      if (!parsed.ok) return parsed.response;
      const orgSlug = parsed.value.orgSlug ?? "default";
      if (!TEAM_SLUG_PATTERN.test(orgSlug)) return json({ error: "Invalid team slug." }, 400);
      const existing = await deps.kv.get<TenantRouteRecord>(
        routeKeyForHandle(handleCheck.handle),
        "json",
      );
      const originSecret = parsed.value.originSecret ?? existing?.originSecret;
      let record: TenantRouteRecord = {
        handle: handleCheck.handle,
        orgSlug,
        spriteName: parsed.value.spriteName,
        spriteUrl: parsed.value.spriteUrl,
        status: parsed.value.status ?? "active",
        updatedAt: new Date().toISOString(),
      };
      if (originSecret) record = { ...record, originSecret };
      if (existing?.publicDemo) record = { ...record, publicDemo: existing.publicDemo };
      if (existing?.demoBearerToken)
        record = { ...record, demoBearerToken: existing.demoBearerToken };
      await deps.kv.put(routeKeyForHandle(handleCheck.handle), JSON.stringify(record));
      const { demoBearerToken: _redacted, originSecret: _originSecret, ...safeRoute } = record;
      return json({ route: safeRoute });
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
        .insert(healthEvents)
        .values({
          id,
          instanceHandle: handle,
          eventType: parsed.value.eventType,
          statusCode: parsed.value.statusCode ?? null,
          latencyMs: parsed.value.latencyMs ?? null,
          detail: parsed.value.detail ?? null,
          createdAt: now,
        })
        .run();
      return json({ id, handle, createdAt: now }, 201);
    }

    if (method === "GET") {
      const rows = await deps.db
        .select(databaseFields(healthEvents))
        .from(healthEvents)
        .where(eq(healthEvents.instanceHandle, handle))
        .orderBy(desc(healthEvents.createdAt))
        .limit(50)
        .all();
      return json({ events: rows });
    }
  }

  return json({ error: "Not found" }, 404);
};
