import {
  LOGIN_POLICIES,
  LOGIN_SCOPES,
  SESSION_HOURS,
  MACHINE_TIER_SPECS,
  MachineTier,
  monthlyPriceUsd,
  T3_ADD_ENVIRONMENT_URL,
  T3_RELEASE,
  buildDirectPairUrl,
  routeKeyForHandle,
  slugFromLabel,
  teamSlugError,
  validateHandle,
} from "@turbostart/core";
import { type DatabaseRow, databaseFields } from "@turbostart/core/fields";
import {
  connectionOrigins as originTable,
  healthEvents,
  instances as instanceTable,
  members as memberTable,
  onboardingSessions,
  organizations,
} from "@turbostart/core/schema";
import {
  and,
  asc,
  count as rowCount,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { createAgentApproval, handleAgentApproval } from "./agent-payments.ts";
import {
  type EmailTransport,
  browserAccount,
  buildServerConnectUrl,
  buildTeamInviteMessage,
  buildTeammateShareMessage,
  countSignupEvent,
  ensureAccountForEmail,
  isEmailTransportConfigured,
  isPlatformOperator,
  normalizeEmail,
  resolveAppHost,
  randomHex,
  sha256Hex,
  revokeAccountSession,
  sendTeamMemberInviteEmail,
  sendServerReadyEmail,
  withSessionCookies,
} from "./auth.ts";
import { T3_HEALTH_PATH, T3_SERVICE_NAME, T3_LOCAL_PORT, shellQuote } from "./blueprint.ts";
import {
  checkoutEnabled,
  fulfillCheckout,
  priceFor,
  startCheckout,
  type StripePrices,
} from "./checkout.ts";
import {
  checkConnections,
  connectionOrigins,
  ConnectionsRequest,
  revokeAllConnections,
} from "./connections.ts";
import { workspaceCredentials, syncPrivateServer } from "./credentials.ts";
import { runBatch, operationError, type Database } from "./database.ts";
import { clearEdgeConnectionEvents, listRecentEdgeConnections } from "./edge-activity.ts";
import { type OnboardingDeps, getActiveSpritesClient, runFullProvisioning } from "./onboarding.ts";
import { handleOperatorRequest } from "./operator-api.ts";
import { privateServerClient } from "./private-server.ts";
import { serverUpdate, updateInstance } from "./server-updates.ts";
import { WorkerSpritesClient } from "./sprites-worker.ts";
import { Sprites2Client, collectSpriteLiveMetrics } from "./sprites2-worker.ts";
import {
  acquireBillingLock,
  syncTeamStripeQuantity,
  type StripeProrationResult,
} from "./stripe-billing.ts";
import { accessFor, agentKeys, agentRouteAllowed, hasTeamMember, teamsFor } from "./team-access.ts";
import { identityClient } from "./workos-sync.ts";
import {
  requestEmailCode,
  verifyEmailCode,
  identityInfo,
  verifiedAccount,
  type WorkOSConfig,
} from "./workos.ts";

export interface DashboardDeps extends OnboardingDeps {
  readonly workos?: WorkOSConfig;
  readonly stripeApiKey?: string;
  readonly stripePrices?: StripePrices;
  readonly stripePortalConfigId?: string;
  readonly testEmails?: readonly string[];
  readonly operatorEmails?: readonly string[];
  readonly stripeWebhookSecret?: string;
  readonly stage: string;
  readonly scheduleBackground?: (task: Promise<unknown>) => void;
}

function getEmailTransport(deps: DashboardDeps): EmailTransport {
  return {
    sendEmailBinding: deps.sendEmailBinding,
    sendingDomain: deps.emailSendingDomain,
    resendApiKey: deps.resendApiKey,
  };
}

async function recordEmailTelemetry(
  db: Database,
  handle: string,
  ok: boolean,
  detail: string,
): Promise<void> {
  await db
    .insert(healthEvents)
    .values({
      id: crypto.randomUUID(),
      instanceHandle: handle,
      eventType: "provision",
      statusCode: ok ? 200 : 502,
      latencyMs: 0,
      detail: detail.slice(0, 240),
      createdAt: new Date().toISOString(),
    })
    .run()
    .catch(() => undefined);
}

const RequestCodePayload = Schema.Struct({
  email: Schema.String,
});

const VerifyCodePayload = Schema.Struct({
  email: Schema.String,
  code: Schema.String,
});

const CreateTeamPayload = Schema.Struct({
  name: Schema.String,
  slug: Schema.optional(Schema.String),
  membersCanProvision: Schema.optional(Schema.Boolean),
});

const UpdateTeamSettingsPayload = Schema.Struct({
  membersSeeAll: Schema.optional(Schema.Boolean),
  membersCanDelete: Schema.optional(Schema.Boolean),
  adminsCanInvite: Schema.optional(Schema.Boolean),
  loginPolicy: Schema.optional(Schema.Literals(LOGIN_POLICIES)),
  loginScope: Schema.optional(Schema.Literals(LOGIN_SCOPES)),
  loginHours: Schema.optional(Schema.Literals(SESSION_HOURS)),
  name: Schema.optional(Schema.String),
  membersCanProvision: Schema.optional(Schema.Boolean),
});

const AddTeamMemberPayload = Schema.Struct({
  email: Schema.String,
  role: Schema.optional(Schema.Literals(["admin", "member"])),
});

const UpdateTeamMemberPayload = Schema.Struct({
  role: Schema.optional(Schema.Literals(["admin", "member"])),
  provisionOverride: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

const UpdateServerPayload = Schema.Struct({
  ownerEmail: Schema.String,
  revokeExistingAccess: Schema.optional(Schema.Boolean),
});

const ServerRequestItem = Schema.Struct({
  handle: Schema.String,
  displayName: Schema.optional(Schema.String),
  assigneeEmail: Schema.optional(Schema.String),
});

const CreateTeamServerPayload = Schema.Struct({
  machineTier: Schema.optional(MachineTier),
  handle: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.String),
  assigneeEmail: Schema.optional(Schema.String),
  servers: Schema.optional(Schema.Array(ServerRequestItem)),
  sendInvite: Schema.optional(Schema.Boolean),
  // Reject old free-order requests before proration or checkout.
  promoCode: Schema.optionalKey(Schema.Never),
  useInvite: Schema.optionalKey(Schema.Never),
  confirmProration: Schema.optional(Schema.Boolean),
});

const CompleteCheckoutPayload = Schema.Struct({
  sessionId: Schema.String,
});

const ServerActionPayload = Schema.Struct({
  serverId: Schema.optional(Schema.String),
  targetVersion: Schema.optional(Schema.String),
  action: Schema.Literals([
    "pair",
    "health",
    "restart",
    "update",
    "rollback",
    "metrics",
    "start",
    "suspend",
    "invite",
  ]),
  recipientEmail: Schema.optional(Schema.String),
  transferOwnership: Schema.optional(Schema.Boolean),
  revokeExistingAccess: Schema.optional(Schema.Boolean),
});

const BillingPortalPayload = Schema.Struct({
  teamSlug: Schema.String,
});

const DashboardPairingOutput = Schema.Struct({
  id: Schema.NonEmptyString,
  credential: Schema.NonEmptyString,
  pairUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  expiresAt: Schema.NonEmptyString,
});

const BillingPortalSession = Schema.Struct({
  url: Schema.NonEmptyString,
});

export function corsHeadersForRequest(request: Request, baseDomain: string) {
  const origin = request.headers.get("origin");
  const apiHost = new URL(request.url).hostname;
  const stage =
    apiHost.startsWith("api.canary.") ||
    apiHost.startsWith("api-canary.") ||
    apiHost.startsWith("turbostart-router-canary.") ||
    apiHost.startsWith("turbostart-router-staging.")
      ? "canary"
      : "prod";
  const trusted = `https://${resolveAppHost(baseDomain, stage)}`;
  const allowOrigin =
    origin && stage === "canary" && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin)
      ? origin
      : trusted;

  return {
    "access-control-allow-origin": allowOrigin,
    "access-control-allow-credentials": "true",
    "access-control-allow-methods": "GET,POST,PATCH,PUT,DELETE,OPTIONS",
    "access-control-allow-headers": "content-type,authorization",
    vary: "Origin",
  };
}

function jsonWithCors<Body>(
  request: Request,
  baseDomain: string,
  body: Body,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...corsHeadersForRequest(request, baseDomain),
      ...extraHeaders,
    },
  });
}

async function parseJson<A>(
  request: Request,
  schema: Schema.Decoder<A>,
): Promise<
  { readonly ok: true; readonly data: A } | { readonly ok: false; readonly error: string }
> {
  try {
    const raw: unknown = await request.json();
    const decoded = Schema.decodeUnknownSync(schema)(raw);
    return { ok: true, data: decoded };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Invalid JSON body" };
  }
}

type InstanceDbRow = DatabaseRow<typeof instanceTable>;

function billingBusy(request: Request, deps: DashboardDeps) {
  return jsonWithCors(
    request,
    deps.baseDomain,
    {
      error: "Billing just changed or another update is in progress. Refresh and try again.",
    },
    409,
  );
}

async function billableServers(db: Database, slug: string, excludingHandle: string | null = null) {
  const results = await db
    .select({ machine_tier: onboardingSessions.machineTier, total: rowCount() })
    .from(onboardingSessions)
    .where(
      and(
        eq(onboardingSessions.orgSlug, slug),
        isNull(onboardingSessions.promoCode),
        notInArray(onboardingSessions.status, ["awaiting_payment", "deleting"]),
        sql`${onboardingSessions.handle} is not ${excludingHandle}`,
      ),
    )
    .groupBy(onboardingSessions.machineTier)
    .all();
  const counts: Record<MachineTier, number> = { starter: 0, standard: 0, pro: 0 };
  let total = 0;
  let monthlyUsd = 0;
  for (const row of results) {
    counts[row.machine_tier] = row.total;
    total += row.total;
    monthlyUsd += row.total * monthlyPriceUsd(row.machine_tier);
  }
  return { counts, total, monthlyUsd };
}

function serverSpecs(tier: MachineTier) {
  const { maxCpus, maxRamGb } = MACHINE_TIER_SPECS[tier];
  return { cpus: maxCpus, ramGb: maxRamGb };
}

async function availableTeamSlug(db: Database, base: string) {
  const taken = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.slug, base))
    .limit(1)
    .get();
  return taken ? `${base.slice(0, 24)}${crypto.randomUUID().slice(0, 8)}` : base;
}

export async function ensureDefaultTeam(db: Database, email: string): Promise<void> {
  const normalized = normalizeEmail(email);
  const existing = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(
      inArray(
        organizations.id,
        sql`(SELECT id FROM organizations WHERE LOWER(owner_email) = ${normalized} UNION SELECT org_id FROM members WHERE LOWER(email) = ${normalized})`,
      ),
    )
    .limit(1)
    .get();
  if (existing) return;

  const localPart = slugFromLabel(email.split("@")[0] ?? "");
  const slug = await availableTeamSlug(
    db,
    teamSlugError(localPart) ? `team${crypto.randomUUID().slice(0, 8)}` : localPart,
  );

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await db
    .insert(organizations)
    .values({
      id,
      slug,
      name: "Personal",
      kind: "personal",
      ownerEmail: normalizeEmail(email),
      subscriptionStatus: "inactive",
      maxInstances: null,
      defaultMachineTier: "starter",
      createdAt: now,
      updatedAt: now,
    })
    .run();

  await db
    .insert(memberTable)
    .values({
      id: crypto.randomUUID(),
      orgId: id,
      email: normalizeEmail(email),
      role: "owner",
      createdAt: now,
    })
    .onConflictDoNothing()
    .run();
}

async function canAccessInstance(
  db: Database,
  email: string,
  handle: string,
): Promise<InstanceDbRow | null> {
  const normalized = normalizeEmail(email);
  const row = await db
    .select(databaseFields(instanceTable))
    .from(instanceTable)
    .innerJoin(organizations, eq(organizations.id, instanceTable.orgId))
    .leftJoin(memberTable, eq(memberTable.orgId, organizations.id))
    .where(
      and(
        eq(instanceTable.handle, handle),
        ne(instanceTable.status, "deleted"),
        or(
          eq(sql<string>`LOWER(${instanceTable.ownerEmail})`, normalized),
          eq(sql<string>`LOWER(${organizations.ownerEmail})`, normalized),
          eq(sql<string>`LOWER(${memberTable.email})`, normalized),
        ),
      ),
    )
    .limit(1)
    .get();
  return row ?? null;
}

async function canDeleteInstance(db: Database, email: string, handle: string, allowRetry = false) {
  const normalized = normalizeEmail(email);
  const instance = await db
    .select(databaseFields(instanceTable))
    .from(instanceTable)
    .innerJoin(organizations, eq(organizations.id, instanceTable.orgId))
    .leftJoin(
      memberTable,
      and(
        eq(memberTable.orgId, organizations.id),
        eq(sql<string>`LOWER(${memberTable.email})`, normalized),
      ),
    )
    .where(
      and(
        eq(instanceTable.handle, handle),
        or(
          ne(instanceTable.status, "deleted"),
          and(
            sql`${allowRetry ? 1 : 0} = 1`,
            exists(
              db
                .select({ one: sql`1` })
                .from(onboardingSessions)
                .where(
                  and(
                    eq(onboardingSessions.handle, instanceTable.handle),
                    eq(onboardingSessions.status, "deleting"),
                  ),
                ),
            ),
          ),
        ),
        or(
          eq(sql<string>`LOWER(${instanceTable.ownerEmail})`, normalized),
          eq(sql<string>`LOWER(${organizations.ownerEmail})`, normalized),
          inArray(memberTable.role, ["owner", "admin"]),
        ),
      ),
    )
    .limit(1)
    .get();
  if (!instance) return null;

  const team = await db
    .select({
      id: organizations.id,
      slug: organizations.slug,
      name: organizations.name,
      kind: organizations.kind,
      owner_email: organizations.ownerEmail,
      stripe_customer_id: organizations.stripeCustomerId,
      stripe_subscription_id: organizations.stripeSubscriptionId,
      subscription_status: organizations.subscriptionStatus,
      members_can_provision: organizations.membersCanProvision,
      created_at: organizations.createdAt,
    })
    .from(organizations)
    .where(eq(organizations.id, instance.org_id))
    .limit(1)
    .get();
  if (!team) return null;

  return { instance, team };
}

async function transferServer(db: Database, instance: InstanceDbRow, email: string, now: string) {
  await db.batch([
    db
      .update(instanceTable)
      .set({ ownerEmail: email, updatedAt: now })
      .where(eq(instanceTable.id, instance.id)),
    db
      .update(onboardingSessions)
      .set({
        ownerEmail: email,
        accessToken: randomHex(32),
        pairUrl: null,
        mobileAppLink: null,
        pairExpiresAt: null,
        updatedAt: now,
      })
      .where(eq(onboardingSessions.handle, instance.handle)),
  ]);
}

export async function handleDashboardRequest(
  request: Request,
  deps: DashboardDeps,
): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;
  const appHost = resolveAppHost(deps.baseDomain, deps.stage);

  if (pathname.startsWith("/api/operator/")) {
    return handleOperatorRequest(request, deps);
  }

  const forbidden = (error = "This action requires additional permissions.") =>
    jsonWithCors(request, deps.baseDomain, { error }, 403);
  const agentCredential = /^Bearer\s+ts_agent_/i.test(request.headers.get("authorization") ?? "");
  const protectedRoute = /^\/api\/(dashboard$|teams(?:\/|$)|servers\/|billing\/|agent\/)/.test(
    pathname,
  );
  if (agentCredential && !protectedRoute) return forbidden();
  if (pathname === "/api/auth/providers" && request.method === "GET")
    return jsonWithCors(request, deps.baseDomain, { providers: [] });
  if (pathname.startsWith("/api/auth/workos/"))
    return jsonWithCors(request, deps.baseDomain, { error: "Sign in with your email code." }, 410);
  if (pathname === "/api/auth/me" && request.method === "GET") {
    const account = await verifiedAccount(request, deps);
    return jsonWithCors(request, deps.baseDomain, {
      workosConfigured: !!deps.workos,
      workosSession: !!account?.workosSessionId,
      account: account
        ? browserAccount(account, isPlatformOperator(account, deps.operatorEmails))
        : null,
      emailDeliveryConfigured: !!deps.workos && isEmailTransportConfigured(getEmailTransport(deps)),
    });
  }
  if (pathname === "/api/auth/logout" && request.method === "POST") {
    const sessionId = await revokeAccountSession(request, deps.db, deps.stage);
    if (sessionId && deps.workos) {
      await identityClient(deps.workos)
        .userManagement.revokeSession({ sessionId })
        .catch(() => {
          console.warn("WorkOS logout failed after local session removal");
        });
    }
    return withSessionCookies(
      jsonWithCors(request, deps.baseDomain, { ok: true }),
      request,
      null,
      deps.baseDomain,
      deps.stage,
    );
  }

  if (
    request.method === "POST" &&
    (pathname === "/api/auth/request-code" || pathname === "/api/auth/verify-code")
  ) {
    const fail = (error: string, status: number) =>
      jsonWithCors(request, deps.baseDomain, { error }, status);
    if (!deps.workos) return fail("Email sign-in is unavailable. Try again later.", 503);
    try {
      if (pathname === "/api/auth/request-code") {
        const parsed = await parseJson(request, RequestCodePayload);
        if (!parsed.ok) return fail(parsed.error, 400);
        const email = normalizeEmail(parsed.data.email);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254)
          return fail("Enter a valid email address.", 400);
        const expiresAt = await requestEmailCode(deps.workos, request, email, {
          ...getEmailTransport(deps),
          baseDomain: deps.baseDomain,
        });
        deps.scheduleBackground?.(countSignupEvent(deps.db, "auth:started:Email"));
        return jsonWithCors(request, deps.baseDomain, { ok: true, email, expiresAt });
      }
      const parsed = await parseJson(request, VerifyCodePayload);
      if (!parsed.ok) return fail(parsed.error, 400);
      const result = await verifyEmailCode(
        deps,
        request,
        normalizeEmail(parsed.data.email),
        parsed.data.code,
      );
      if (!result) return fail("Try the latest six-digit code in your email.", 401);
      await ensureDefaultTeam(deps.db, result.account.email);
      deps.scheduleBackground?.(countSignupEvent(deps.db, "auth:completed:Email"));
      return withSessionCookies(
        jsonWithCors(request, deps.baseDomain, { ok: true, account: result.account }),
        request,
        result.token,
        deps.baseDomain,
        deps.stage,
      );
    } catch (error) {
      const status = error instanceof Error && "status" in error ? error.status : null;
      if (status === 429) return fail("Too many requests. Wait a minute and try again.", 429);
      if (
        pathname.endsWith("verify-code") &&
        (status === 400 || status === 401 || status === 403 || status === 422)
      )
        return fail("Try the latest six-digit code in your email or request a new one.", 401);
      return fail("Couldn’t complete email sign-in. Try again shortly.", 503);
    }
  }

  if (!protectedRoute) return null;
  const account = await verifiedAccount(request, deps);
  if (!account || (agentCredential && !account.agent))
    return jsonWithCors(request, deps.baseDomain, { error: "Sign in required." }, 401);
  if (account.agent && !agentRouteAllowed(request, account.agent.scopes)) return forbidden();
  if (pathname.startsWith("/api/agent/approvals/")) {
    const result = await handleAgentApproval(request, deps, account, (r) =>
      handleDashboardRequest(r, deps),
    );
    return jsonWithCors(request, deps.baseDomain, result.body, result.status);
  }
  let teams = await teamsFor(deps.db, account);
  if (
    pathname === "/api/dashboard" &&
    !account.agent &&
    !account.workosOrgId &&
    teams.length === 0
  ) {
    await ensureDefaultTeam(deps.db, account.email);
    teams = await teamsFor(deps.db, account);
  }
  if (pathname === "/api/teams" && account.workosOrgId)
    return forbidden("Use email sign-in to create another workspace.");
  const slug = pathname.match(/^\/api\/teams\/([^/]+)/)?.[1];
  if (slug) {
    const team = teams.find((t) => t.slug === slug);
    if (!team) return jsonWithCors(request, deps.baseDomain, { error: "Team not found." }, 404);
    if (accessFor(team, account).locked)
      return forbidden("Sign in with your workspace identity provider.");
    if (pathname === "/api/teams/" + slug + "/credentials") {
      if (request.method !== "GET" && request.headers.get("origin") !== "https://" + appHost)
        return forbidden();
      const result = await workspaceCredentials(request, deps, team, account);
      return jsonWithCors(request, deps.baseDomain, result.body, result.status);
    }
    const keyMatch = /^\/api\/teams\/[^/]+\/keys(?:\/([^/]+))?$/.exec(pathname);
    if (keyMatch) {
      const result = await agentKeys(request, deps.db, team, account, keyMatch[1]);
      return jsonWithCors(request, deps.baseDomain, result.body, result.status);
    }
    if (pathname === "/api/teams/" + slug + "/identity")
      return forbidden("Workspaces are linked automatically. Sign in by email.");
  }
  const accessToServer = (orgId: string, owner: string) => {
    const team = teams.find((t) => t.id === orgId);
    if (!team) return null;
    const access = accessFor(team, account);
    if (access.locked || (!access.canSeeAll && normalizeEmail(owner) !== account.email))
      return null;
    return { team, ...access };
  };
  // --- Authenticated Dashboard, Teams, Servers, Metrics & Billing ---
  if (pathname === "/api/dashboard" && request.method === "GET") {
    const summaryView = url.searchParams.get("view") === "summary";
    const teamStates = teams.map((team) => ({
      team,
      access: accessFor(team, account),
      identity: identityInfo(team, deps, account),
    }));
    const unlocked = teamStates.filter((entry) => !entry.access.locked);
    const unlockedIds = unlocked.map((entry) => entry.team.id);
    const unlockedSlugs = unlocked.map((entry) => entry.team.slug);
    const billedSlugs = unlocked
      .filter(
        ({ team, access }) =>
          access.canSeeAll &&
          team.stripe_subscription_id &&
          team.subscription_status !== "canceled",
      )
      .map(({ team }) => team.slug);

    let listSpritesTimer: ReturnType<typeof setTimeout> | undefined;
    const listSpritesWithTimeout =
      !summaryView && unlockedIds.length > 0 && deps.sprites2ApiToken
        ? Promise.race([
            new Sprites2Client(deps.sprites2ApiToken).listSprites().catch(() => []),
            new Promise<never[]>((resolve) => {
              listSpritesTimer = setTimeout(() => resolve([]), 1200);
            }),
          ])
        : Promise.resolve([]);

    const unlockedIdList = deps.db
      .select({ value: sql<string>`value` })
      .from(sql`json_each(${JSON.stringify(unlockedIds)})`);
    const unlockedSlugList = deps.db
      .select({ value: sql<string>`value` })
      .from(sql`json_each(${JSON.stringify(unlockedSlugs)})`);
    const billedSlugList = deps.db
      .select({ value: sql<string>`value` })
      .from(sql`json_each(${JSON.stringify(billedSlugs)})`);

    const rankedPending = deps.db.$with("ranked_pending").as(
      deps.db
        .select({
          ...databaseFields(onboardingSessions),
          rn: sql<number>`ROW_NUMBER() OVER (PARTITION BY ${onboardingSessions.orgSlug} ORDER BY ${onboardingSessions.createdAt} DESC)`.as(
            "rn",
          ),
        })
        .from(onboardingSessions)
        .where(
          and(
            inArray(onboardingSessions.orgSlug, unlockedSlugList),
            notInArray(onboardingSessions.status, ["ready", "awaiting_payment"]),
          ),
        ),
    );

    const [liveSprites, allInstances, allPending, allMembers, allBilledRows] = await (async () => {
      try {
        return await Promise.all([
          listSpritesWithTimeout,
          !summaryView && unlockedIds.length
            ? deps.db
                .select(databaseFields(instanceTable))
                .from(instanceTable)
                .where(
                  and(
                    inArray(instanceTable.orgId, unlockedIdList),
                    ne(instanceTable.status, "deleted"),
                  ),
                )
                .orderBy(desc(instanceTable.createdAt))
                .all()
            : Promise.resolve([]),
          !summaryView && unlockedSlugs.length
            ? deps.db
                .with(rankedPending)
                .select()
                .from(rankedPending)
                .where(sql`${rankedPending.rn} <= 20`)
                .orderBy(desc(rankedPending.created_at))
                .all()
            : Promise.resolve([]),
          !summaryView && unlockedIds.length
            ? deps.db
                .select(databaseFields(memberTable))
                .from(memberTable)
                .where(inArray(memberTable.orgId, unlockedIdList))
                .orderBy(asc(memberTable.createdAt))
                .all()
            : Promise.resolve([]),
          billedSlugs.length
            ? deps.db
                .select({
                  org_slug: onboardingSessions.orgSlug,
                  machine_tier: onboardingSessions.machineTier,
                  total: rowCount(),
                })
                .from(onboardingSessions)
                .where(
                  and(
                    inArray(onboardingSessions.orgSlug, billedSlugList),
                    isNull(onboardingSessions.promoCode),
                    notInArray(onboardingSessions.status, ["awaiting_payment", "deleting"]),
                  ),
                )
                .groupBy(onboardingSessions.orgSlug, onboardingSessions.machineTier)
                .all()
            : Promise.resolve([]),
        ]);
      } finally {
        if (listSpritesTimer !== undefined) clearTimeout(listSpritesTimer);
      }
    })();

    const liveSpriteMap = new Map(liveSprites.map((item) => [item.name, item]));
    const instancesByOrg = new Map<string, (typeof allInstances)[number][]>();
    for (const inst of allInstances) {
      const list = instancesByOrg.get(inst.org_id);
      if (list) list.push(inst);
      else instancesByOrg.set(inst.org_id, [inst]);
    }
    const pendingBySlug = new Map<string, (typeof allPending)[number][]>();
    for (const sess of allPending) {
      const list = pendingBySlug.get(sess.org_slug);
      if (list) list.push(sess);
      else pendingBySlug.set(sess.org_slug, [sess]);
    }
    const membersByOrg = new Map<string, (typeof allMembers)[number][]>();
    for (const member of allMembers) {
      const list = membersByOrg.get(member.org_id);
      if (list) list.push(member);
      else membersByOrg.set(member.org_id, [member]);
    }
    const billedBySlug = new Map<string, { total: number; monthlyUsd: number }>();
    for (const row of allBilledRows) {
      const prev = billedBySlug.get(row.org_slug) ?? { total: 0, monthlyUsd: 0 };
      prev.total += row.total;
      prev.monthlyUsd += row.total * monthlyPriceUsd(row.machine_tier);
      billedBySlug.set(row.org_slug, prev);
    }

    const withAgentOverlay = <T extends object>(teamView: T) =>
      account.agent
        ? {
            ...teamView,
            agentScopes: account.agent.scopes,
            canProvision: account.agent.scopes.includes("provision"),
            canInvite: account.agent.scopes.includes("members"),
            canDeleteOwn: account.agent.scopes.includes("delete"),
          }
        : teamView;

    const hydratedTeams = teamStates.map(({ team, access, identity }) => {
      if (access.locked) {
        const lockedTeam = {
          id: team.id,
          slug: team.slug,
          name: team.name,
          ...access,
          identity,
          canProvision: false,
          canInvite: false,
          canSeeAll: false,
          canDeleteOwn: false,
          subscriptionStatus: "",
          hasStripeCustomer: false,
          hasStripeSubscription: false,
          billableServers: 0,
          monthlyUsd: 0,
        };
        return summaryView ? lockedTeam : { ...lockedTeam, servers: [], members: [] };
      }

      const billed =
        access.canSeeAll && team.stripe_subscription_id && team.subscription_status !== "canceled"
          ? billedBySlug.get(team.slug)
          : undefined;
      const baseTeam = {
        id: team.id,
        slug: team.slug,
        name: team.name,
        ...access,
        identity,
        subscriptionStatus: team.subscription_status,
        hasStripeCustomer: Boolean(team.stripe_customer_id),
        hasStripeSubscription: Boolean(team.stripe_subscription_id),
        billableServers: billed?.total ?? 0,
        monthlyUsd: billed?.monthlyUsd ?? 0,
      };
      if (summaryView) return withAgentOverlay(baseTeam);

      const instances = instancesByOrg.get(team.id) ?? [];
      const pendingForTeam = pendingBySlug.get(team.slug) ?? [];
      const memberRows = membersByOrg.get(team.id) ?? [];

      const visible = (row: { owner_email: string }) =>
        access.canSeeAll || normalizeEmail(row.owner_email) === account.email;
      const instList = instances.filter(visible);
      const instanceHandles = new Set(instList.map((i) => i.handle));
      const teamPending = pendingForTeam.filter(
        (s) => visible(s) && !instanceHandles.has(s.handle),
      );

      const serverCountByEmail = new Map<string, number>();
      for (const inst of instList) {
        const key = normalizeEmail(inst.owner_email);
        serverCountByEmail.set(key, (serverCountByEmail.get(key) ?? 0) + 1);
      }

      const normalizedOwner = normalizeEmail(team.owner_email);
      const seenEmails = new Set<string>();
      const members = [
        ...(memberRows.some((m) => normalizeEmail(m.email) === normalizedOwner)
          ? []
          : [
              {
                provisionOverride: null,
                workosLinked: false,
                id: `owner-${team.id}`,
                email: normalizedOwner,
                role: "owner" as const,
                serverCount: serverCountByEmail.get(normalizedOwner) ?? 0,
                createdAt: team.created_at,
              },
            ]),
        ...memberRows
          .filter((m) => {
            const key = normalizeEmail(m.email);
            if (seenEmails.has(key)) return false;
            seenEmails.add(key);
            return true;
          })
          .map((m) => {
            const key = normalizeEmail(m.email);
            return {
              id: m.id,
              provisionOverride: m.provision_override == null ? null : !!m.provision_override,
              workosLinked: !!m.workos_user_id,
              email: key,
              role: key === normalizedOwner ? ("owner" as const) : m.role,
              serverCount: serverCountByEmail.get(key) ?? 0,
              createdAt: m.created_at,
            };
          }),
      ];

      const callerRole = access.role;
      return withAgentOverlay({
        ...baseTeam,
        members: access.canSeeAll ? members : members.filter((m) => m.email === account.email),
        servers: [
          ...instList.map((inst) => {
            const live = liveSpriteMap.get(inst.sprite_name);
            const status = live
              ? live.status === "running"
                ? "running"
                : "sleeping"
              : inst.status;
            return {
              id: inst.id,
              handle: inst.handle,
              displayName: inst.display_name,
              ownerEmail: inst.owner_email,
              publicUrl: inst.public_url,
              spriteName: inst.sprite_name,
              status,
              machineTier: inst.machine_tier,
              specs: live
                ? { cpus: live.maxCpus, ramGb: live.maxRamGb }
                : serverSpecs(inst.machine_tier),
              t3Version: inst.t3_version,
              baselineCheckpointId: inst.last_checkpoint_id,
              createdAt: inst.created_at,
            };
          }),
          ...teamPending.map((sess) => ({
            id: sess.id,
            handle: sess.handle,
            displayName: sess.display_name,
            ownerEmail: sess.owner_email,
            publicUrl: `https://${sess.handle}.${appHost}`,
            spriteName: sess.sprite_name,
            status:
              sess.status === "failed" || sess.status === "deleting" ? "error" : "provisioning",
            machineTier: sess.machine_tier,
            specs: serverSpecs(sess.machine_tier),
            t3Version: sess.t3_version,
            baselineCheckpointId: sess.baseline_checkpoint_id,
            ...(sess.status === "deleting"
              ? { deletionPending: true }
              : !account.agent && (callerRole !== "member" || sess.owner_email === account.email)
                ? { onboardingId: sess.id, onboardingToken: sess.access_token }
                : {}),
            createdAt: sess.created_at,
          })),
        ],
      });
    });

    return jsonWithCors(request, deps.baseDomain, {
      account: {
        ...browserAccount(account, isPlatformOperator(account, deps.operatorEmails)),
        workspaceScoped: !!account.workosOrgId,
      },
      checkoutEnabled: checkoutEnabled(deps),
      emailDeliveryConfigured: isEmailTransportConfigured(getEmailTransport(deps)),
      spritesBackend: deps.sprites2ApiToken ? "sprites2" : "sprites1",
      teams: hydratedTeams,
    });
  }

  if (pathname === "/api/teams" && request.method === "POST") {
    const parsed = await parseJson(request, CreateTeamPayload);
    if (!parsed.ok) return jsonWithCors(request, deps.baseDomain, { error: parsed.error }, 400);

    const name = parsed.data.name.trim();
    if (name.length < 2 || name.length > 48) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Team name must be between 2 and 48 characters." },
        400,
      );
    }

    const slug = parsed.data.slug ?? slugFromLabel(name);
    const error = teamSlugError(slug);
    if (error) return jsonWithCors(request, deps.baseDomain, { error }, 400);
    const finalSlug = await availableTeamSlug(deps.db, slug);

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const membersCanProvision = parsed.data.membersCanProvision !== false;
    await deps.db
      .insert(organizations)
      .values({
        id,
        slug: finalSlug,
        name,
        kind: "business",
        ownerEmail: account.email,
        subscriptionStatus: "inactive",
        maxInstances: null,
        defaultMachineTier: "starter",
        membersCanProvision: membersCanProvision ? 1 : 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    await deps.db
      .insert(memberTable)
      .values({
        id: crypto.randomUUID(),
        orgId: id,
        email: account.email,
        role: "owner",
        createdAt: now,
      })
      .onConflictDoNothing()
      .run();

    return jsonWithCors(
      request,
      deps.baseDomain,
      {
        team: {
          id,
          slug: finalSlug,
          name,
          role: "owner",
          membersCanProvision,
          canProvision: true,
          subscriptionStatus: "inactive",
          hasStripeCustomer: false,
          hasStripeSubscription: false,
          members: [
            {
              id: crypto.randomUUID(),
              email: account.email,
              role: "owner",
              serverCount: 0,
              createdAt: now,
            },
          ],
          servers: [],
        },
      },
      201,
    );
  }

  const teamDeleteMatch = /^\/api\/teams\/([^/]+)$/.exec(pathname);
  if (teamDeleteMatch && request.method === "DELETE") {
    const teamSlug = decodeURIComponent(teamDeleteMatch[1] ?? "");
    const team = teams.find((t) => t.slug === teamSlug);
    if (!team) {
      return jsonWithCors(request, deps.baseDomain, { error: "Team not found." }, 404);
    }

    const callerRole = accessFor(team, account).role;
    if (callerRole !== "owner") {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Only the team owner can delete this team." },
        403,
      );
    }

    if (teams.length <= 1) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "You need at least one workspace on your account." },
        400,
      );
    }

    const unlock = await acquireBillingLock(deps.db, team);
    if (!unlock) return billingBusy(request, deps);
    try {
      const activeServers = await deps.db
        .select({ total: rowCount() })
        .from(instanceTable)
        .where(and(eq(instanceTable.orgId, team.id), ne(instanceTable.status, "deleted")))
        .limit(1)
        .get();
      if ((activeServers?.total ?? 0) > 0) {
        const count = activeServers?.total ?? 0;
        return jsonWithCors(
          request,
          deps.baseDomain,
          {
            error: `Spin down this team's ${count} active ${count === 1 ? "server" : "servers"} before deleting it.`,
          },
          409,
        );
      }

      const pending = await deps.db
        .select({ id: onboardingSessions.id })
        .from(onboardingSessions)
        .where(
          and(
            eq(onboardingSessions.orgSlug, team.slug),
            inArray(onboardingSessions.status, [
              "awaiting_payment",
              "creating_sprite",
              "bootstrapping",
              "starting_t3",
              "failed",
              "deleting",
            ]),
          ),
        )
        .limit(1)
        .get();
      if (pending)
        return jsonWithCors(
          request,
          deps.baseDomain,
          {
            error:
              "Finish setup or server removal, or let checkout expire before deleting this workspace.",
          },
          409,
        );
      if (team.stripe_subscription_id && team.subscription_status !== "canceled") {
        try {
          const result = await syncTeamStripeQuantity({
            stripeApiKey: deps.stripeApiKey,
            stripeSubscriptionId: team.stripe_subscription_id,
            nextQuantity: 0,
          });
          if (result.action !== "canceled") throw new Error("Cancellation unavailable.");
        } catch {
          return jsonWithCors(
            request,
            deps.baseDomain,
            {
              error:
                "We couldn’t confirm cancellation. Your workspace was kept. Try again in Billing.",
            },
            502,
          );
        }
      }

      await deps.db
        .delete(onboardingSessions)
        .where(eq(onboardingSessions.orgSlug, team.slug))
        .run();
      await deps.db.delete(memberTable).where(eq(memberTable.orgId, team.id)).run();
      await deps.db.delete(organizations).where(eq(organizations.id, team.id)).run();

      return jsonWithCors(request, deps.baseDomain, {
        ok: true,
        deleted: true,
        slug: team.slug,
      });
    } finally {
      await unlock();
    }
  }

  // --- Team settings & member management ---
  const teamSettingsMatch = /^\/api\/teams\/([^/]+)\/settings$/.exec(pathname);
  if (teamSettingsMatch && request.method === "PATCH") {
    const teamSlug = decodeURIComponent(teamSettingsMatch[1] ?? "");
    const team = teams.find((t) => t.slug === teamSlug);
    if (!team) {
      return jsonWithCors(request, deps.baseDomain, { error: "Team not found." }, 404);
    }

    const role = accessFor(team, account).role;
    if (role !== "owner" && role !== "admin") {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Only team owners and admins can change team settings." },
        403,
      );
    }

    const parsed = await parseJson(request, UpdateTeamSettingsPayload);
    if (!parsed.ok) return jsonWithCors(request, deps.baseDomain, { error: parsed.error }, 400);

    const nextName = parsed.data.name?.trim() || team.name;
    if (nextName.length < 2 || nextName.length > 48) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Team name must be between 2 and 48 characters." },
        400,
      );
    }
    const patch = parsed.data;
    if ((role !== "owner" || account.agent) && Object.keys(patch).some((key) => key !== "name")) {
      return forbidden("Only the workspace owner can change permissions and sign-in.");
    }
    if (patch.loginPolicy && patch.loginPolicy !== "optional") {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Email codes are the only sign-in method." },
        409,
      );
    }
    const flag = (value: boolean | undefined) => (value == null ? undefined : Number(value));
    await deps.db
      .update(organizations)
      .set({
        name: patch.name === undefined ? undefined : nextName,
        membersCanProvision: flag(patch.membersCanProvision),
        membersSeeAll: flag(patch.membersSeeAll),
        membersCanDelete: flag(patch.membersCanDelete),
        adminsCanInvite: flag(patch.adminsCanInvite),
        loginPolicy: patch.loginPolicy,
        loginScope: patch.loginScope,
        loginHours: patch.loginHours,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(organizations.id, team.id))
      .run();
    return jsonWithCors(request, deps.baseDomain, {
      ok: true,
      name: nextName,
      membersCanProvision: patch.membersCanProvision ?? !!team.members_can_provision,
    });
  }

  const teamMembersMatch = /^\/api\/teams\/([^/]+)\/members$/.exec(pathname);
  if (teamMembersMatch && request.method === "POST") {
    const teamSlug = decodeURIComponent(teamMembersMatch[1] ?? "");
    const team = teams.find((t) => t.slug === teamSlug);
    if (!team) {
      return jsonWithCors(request, deps.baseDomain, { error: "Team not found." }, 404);
    }

    const callerRole = accessFor(team, account).role;
    if (!accessFor(team, account).canInvite) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Only team owners and admins can add members." },
        403,
      );
    }

    const parsed = await parseJson(request, AddTeamMemberPayload);
    if (!parsed.ok) return jsonWithCors(request, deps.baseDomain, { error: parsed.error }, 400);

    const email = normalizeEmail(parsed.data.email);
    if (!email.includes("@") || !email.includes(".")) {
      return jsonWithCors(request, deps.baseDomain, { error: "Enter a valid email address." }, 400);
    }

    const nextRole = parsed.data.role ?? "member";
    if (nextRole === "admin" && (account.agent || callerRole !== "owner"))
      return forbidden("Only the owner can add admins.");
    if (await hasTeamMember(deps.db, team, email))
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "This person is already a member." },
        409,
      );
    const now = new Date().toISOString();
    await ensureAccountForEmail(deps.db, email);
    const memberId = crypto.randomUUID();
    const added = await deps.db
      .insert(memberTable)
      .values({ id: memberId, orgId: team.id, email, role: nextRole, createdAt: now })
      .onConflictDoNothing()
      .run();
    if (!added.meta.changes)
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "This person is already a member." },
        409,
      );
    const membersCanProvision = Boolean(team.members_can_provision);
    const shareText = buildTeamInviteMessage({
      teamName: team.name,
      membersCanProvision,
      appHost,
      recipientEmail: email,
    });

    const transport = getEmailTransport(deps);
    let emailed = false;
    let messageId: string | undefined;
    let emailError: string | undefined;
    if (isEmailTransportConfigured(transport)) {
      try {
        const delivered = await sendTeamMemberInviteEmail({
          transport,
          toEmail: email,
          invitedByEmail: account.email,
          teamName: team.name,
          membersCanProvision,
          baseDomain: deps.baseDomain,
          appHost,
        });
        emailed = true;
        messageId = delivered.messageId;
      } catch (err) {
        emailError = operationError(err, "Could not send invite email.");
      }
    }

    const baseInviteBody = {
      ok: true,
      member: {
        id: memberId,
        email,
        role: nextRole,
        serverCount: 0,
        createdAt: now,
      },
      emailed,
      shareText,
    };
    const withMessageId = messageId ? { ...baseInviteBody, messageId } : baseInviteBody;
    const responseBody = emailError ? { ...withMessageId, emailError } : withMessageId;
    return jsonWithCors(request, deps.baseDomain, responseBody, 201);
  }

  const teamMemberItemMatch = /^\/api\/teams\/([^/]+)\/members\/([^/]+)$/.exec(pathname);
  if (teamMemberItemMatch && (request.method === "PATCH" || request.method === "DELETE")) {
    const teamSlug = decodeURIComponent(teamMemberItemMatch[1] ?? "");
    const memberId = decodeURIComponent(teamMemberItemMatch[2] ?? "");
    const team = teams.find((t) => t.slug === teamSlug);
    if (!team) {
      return jsonWithCors(request, deps.baseDomain, { error: "Team not found." }, 404);
    }

    const callerRole = accessFor(team, account).role;
    if (!accessFor(team, account).canInvite) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Only team owners and admins can manage members." },
        403,
      );
    }

    const target = await deps.db
      .select(databaseFields(memberTable))
      .from(memberTable)
      .where(and(eq(memberTable.id, memberId), eq(memberTable.orgId, team.id)))
      .limit(1)
      .get();
    if (!target) {
      return jsonWithCors(request, deps.baseDomain, { error: "Member not found." }, 404);
    }
    if (
      normalizeEmail(target.email) === normalizeEmail(team.owner_email) ||
      target.role === "owner"
    ) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Team owner cannot be modified or removed." },
        400,
      );
    }

    if (
      (account.agent || callerRole !== "owner") &&
      (request.method !== "DELETE" || target.role !== "member")
    )
      return forbidden("Only the owner can change roles and individual permissions.");
    if (request.method === "DELETE") {
      const assigned = await deps.db
        .select({ one: sql`1` })
        .from(instanceTable)
        .where(
          and(
            eq(instanceTable.orgId, team.id),
            eq(sql<string>`LOWER(${instanceTable.ownerEmail})`, normalizeEmail(target.email)),
            ne(instanceTable.status, "deleted"),
          ),
        )
        .unionAll(
          deps.db
            .select({ one: sql`1` })
            .from(onboardingSessions)
            .where(
              and(
                eq(onboardingSessions.orgSlug, team.slug),
                eq(
                  sql<string>`LOWER(${onboardingSessions.ownerEmail})`,
                  normalizeEmail(target.email),
                ),
                ne(onboardingSessions.status, "ready"),
              ),
            ),
        )
        .limit(1)
        .get();
      if (assigned)
        return jsonWithCors(
          request,
          deps.baseDomain,
          {
            error:
              "Reassign or remove this person’s servers and finish any pending checkout first.",
          },
          409,
        );
      await deps.db.delete(memberTable).where(eq(memberTable.id, target.id)).run();
      return jsonWithCors(request, deps.baseDomain, {
        ok: true,
        deleted: true,
        memberId: target.id,
      });
    }

    const parsed = await parseJson(request, UpdateTeamMemberPayload);
    if (!parsed.ok) return jsonWithCors(request, deps.baseDomain, { error: parsed.error }, 400);
    const role = parsed.data.role ?? target.role;
    const override = parsed.data.provisionOverride;
    const nextValue =
      role !== "member" || override === null
        ? null
        : override === undefined
          ? target.provision_override
          : Number(override);
    await deps.db
      .update(memberTable)
      .set({ role, provisionOverride: nextValue })
      .where(and(eq(memberTable.id, target.id), eq(memberTable.orgId, team.id)))
      .run();
    return jsonWithCors(request, deps.baseDomain, {
      ok: true,
      memberId: target.id,
      role,
      provisionOverride: nextValue == null ? null : !!nextValue,
    });
  }

  const teamServerMatch = /^\/api\/teams\/([^/]+)\/servers$/.exec(pathname);
  if (teamServerMatch && request.method === "POST") {
    const teamSlug = decodeURIComponent(teamServerMatch[1] ?? "");
    const team = teams.find((t) => t.slug === teamSlug);
    if (!team) {
      return jsonWithCors(request, deps.baseDomain, { error: "Team not found." }, 404);
    }

    const callerRole = accessFor(team, account).role;
    const isTeamAdmin = callerRole === "owner" || callerRole === "admin";
    if (!accessFor(team, account).canProvision) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        {
          error:
            "Your team admin manages server provisioning. Ask an admin to spin up a server for you.",
        },
        403,
      );
    }

    const parsed = await parseJson(request, CreateTeamServerPayload);
    if (!parsed.ok) return jsonWithCors(request, deps.baseDomain, { error: parsed.error }, 400);

    const rawItems =
      parsed.data.servers && parsed.data.servers.length > 0
        ? parsed.data.servers
        : parsed.data.handle
          ? [
              {
                handle: parsed.data.handle,
                displayName: parsed.data.displayName,
                assigneeEmail: parsed.data.assigneeEmail,
              },
            ]
          : [];

    if (rawItems.length === 0) {
      return jsonWithCors(request, deps.baseDomain, { error: "Add at least one server." }, 400);
    }
    if (rawItems.length > 10) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Spin up at most 10 servers per checkout." },
        400,
      );
    }

    const seenHandles = new Set<string>();
    const validatedItems: Array<{
      readonly handle: string;
      readonly displayName: string;
      readonly ownerEmail: string;
    }> = [];

    for (const item of rawItems) {
      const check = validateHandle(item.handle, account);
      if (!check.ok) {
        if (check.requiresVerification) {
          return jsonWithCors(
            request,
            deps.baseDomain,
            { error: check.reason, requiresVerification: true },
            403,
          );
        }
        return jsonWithCors(request, deps.baseDomain, { error: check.reason }, 400);
      }
      if (seenHandles.has(check.handle)) {
        return jsonWithCors(
          request,
          deps.baseDomain,
          { error: `Duplicate server address: ${check.handle}.${appHost}.` },
          400,
        );
      }
      seenHandles.add(check.handle);

      const [existingInstance, existingRoute, reservation] = await Promise.all([
        deps.db
          .select({ handle: instanceTable.handle })
          .from(instanceTable)
          .where(and(eq(instanceTable.handle, check.handle), ne(instanceTable.status, "deleted")))
          .limit(1)
          .get(),
        deps.kv.get(routeKeyForHandle(check.handle)),
        deps.db
          .select({ org_slug: onboardingSessions.orgSlug, status: onboardingSessions.status })
          .from(onboardingSessions)
          .where(eq(onboardingSessions.handle, check.handle))
          .limit(1)
          .get(),
      ]);
      const canResume =
        !team.stripe_subscription_id &&
        reservation?.org_slug === team.slug &&
        reservation.status === "awaiting_payment";
      if (existingInstance || existingRoute || (reservation && !canResume)) {
        return jsonWithCors(
          request,
          deps.baseDomain,
          { error: `${check.handle}.${appHost} is already taken.` },
          409,
        );
      }

      const rawAssignee = item.assigneeEmail?.trim();
      const targetOwnerEmail = rawAssignee ? normalizeEmail(rawAssignee) : account.email;
      if (rawAssignee && (!targetOwnerEmail.includes("@") || !targetOwnerEmail.includes("."))) {
        return jsonWithCors(
          request,
          deps.baseDomain,
          { error: `Enter a valid email address for ${check.handle}.` },
          400,
        );
      }
      if (!isTeamAdmin && targetOwnerEmail !== account.email) {
        return jsonWithCors(
          request,
          deps.baseDomain,
          { error: "Only team owners and admins can spin up servers for other teammates." },
          403,
        );
      }

      if (
        (!accessFor(team, account).canInvite ||
          (account.agent && !account.agent.scopes.includes("members"))) &&
        !(await hasTeamMember(deps.db, team, targetOwnerEmail))
      )
        return forbidden("You may assign servers to existing members only.");
      validatedItems.push({
        handle: check.handle,
        displayName: item.displayName?.trim() || check.handle,
        ownerEmail: targetOwnerEmail,
      });
    }

    const returnOrigin = `https://${appHost}`;
    const tier = parsed.data.machineTier ?? "starter";
    if (account.agent) {
      const result = await createAgentApproval(
        deps,
        account,
        team,
        tier,
        validatedItems,
        parsed.data.sendInvite,
      );
      return jsonWithCors(request, deps.baseDomain, result.body, result.status);
    }
    if (!team.stripe_subscription_id) {
      if (callerRole !== "owner") {
        return jsonWithCors(
          request,
          deps.baseDomain,
          { error: "Only the workspace owner can start a subscription." },
          403,
        );
      }
      const result = await startCheckout(deps, team, validatedItems, false, tier);
      return jsonWithCors(request, deps.baseDomain, result.body, result.status);
    }
    if (
      !deps.stripeApiKey ||
      !deps.sprites2ApiToken ||
      !priceFor(deps, team.kind, tier) ||
      !parsed.data.confirmProration ||
      !["active", "trialing"].includes(team.subscription_status)
    ) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        {
          error:
            "Check your subscription and confirm the additional monthly charge before adding a server.",
        },
        409,
      );
    }

    const now = new Date().toISOString();
    let proration: StripeProrationResult | undefined;
    const reservations = validatedItems.map((item) => ({
      ...item,
      id: crypto.randomUUID(),
      accessToken: crypto.randomUUID().replaceAll("-", ""),
    }));
    const unlock = await acquireBillingLock(deps.db, team);
    if (!unlock) return billingBusy(request, deps);
    try {
      try {
        await runBatch(
          deps.db,
          reservations.map((item) =>
            deps.db.insert(onboardingSessions).values({
              id: item.id,
              accessToken: item.accessToken,
              handle: item.handle,
              displayName: item.displayName,
              ownerEmail: item.ownerEmail,
              orgSlug: team.slug,
              plan: team.kind,
              machineTier: tier,
              status: "awaiting_payment",
              createdAt: now,
              updatedAt: now,
            }),
          ),
        );
      } catch {
        return jsonWithCors(
          request,
          deps.baseDomain,
          {
            error: "We couldn’t reserve these addresses. Check availability and try again.",
          },
          409,
        );
      }
      const release = () =>
        runBatch(
          deps.db,
          reservations.map(({ id }) =>
            deps.db
              .delete(onboardingSessions)
              .where(
                and(
                  eq(onboardingSessions.id, id),
                  eq(onboardingSessions.status, "awaiting_payment"),
                ),
              ),
          ),
        );
      try {
        const billed = await billableServers(deps.db, team.slug);
        proration = await syncTeamStripeQuantity({
          stripeApiKey: deps.stripeApiKey,
          stripeSubscriptionId: team.stripe_subscription_id,
          nextQuantity: billed.total + reservations.length,
          requireActive: true,
          line: {
            priceId: priceFor(deps, team.kind, tier),
            quantity: billed.counts[tier] + reservations.length,
          },
        });
      } catch {
        await release();
        return jsonWithCors(
          request,
          deps.baseDomain,
          {
            error: "We couldn’t confirm the billing update. Check Billing before retrying.",
          },
          502,
        );
      }
      await runBatch(
        deps.db,
        reservations.map(({ id }) =>
          deps.db
            .update(onboardingSessions)
            .set({ status: "creating_sprite" })
            .where(
              and(eq(onboardingSessions.id, id), eq(onboardingSessions.status, "awaiting_payment")),
            ),
        ),
      );
    } finally {
      await unlock();
    }
    const createdSessions: Array<{
      readonly id: string;
      readonly accessToken: string;
      readonly handle: string;
      readonly ownerEmail: string;
      readonly publicUrl: string;
      readonly onboardingUrl: string;
      readonly shouldInvite: boolean;
      readonly shareText?: string;
    }> = [];

    for (const item of reservations) {
      const { id, accessToken } = item;
      const onboardingUrl = `${returnOrigin}/onboarding?id=${encodeURIComponent(id)}&token=${encodeURIComponent(accessToken)}`;
      const publicUrl = `https://${item.handle}.${appHost}`;
      const shouldInvite = parsed.data.sendInvite === true || item.ownerEmail !== account.email;

      if (item.ownerEmail !== account.email) {
        await ensureAccountForEmail(deps.db, item.ownerEmail);
        await deps.db
          .insert(memberTable)
          .values({
            id: crypto.randomUUID(),
            orgId: team.id,
            email: item.ownerEmail,
            role: "member",
            createdAt: now,
          })
          .onConflictDoNothing()
          .run();
      }

      const connectUrl = buildServerConnectUrl({
        appHost,
        handle: item.handle,
        recipientEmail: item.ownerEmail,
      });

      createdSessions.push({
        id,
        accessToken,
        handle: item.handle,
        ownerEmail: item.ownerEmail,
        publicUrl,
        onboardingUrl,
        shouldInvite,
        shareText: shouldInvite
          ? buildTeammateShareMessage({
              teamName: team.name,
              publicUrl,
              connectUrl,
              appHost,
            })
          : undefined,
      });
    }

    const first = createdSessions[0]!;

    const transport = getEmailTransport(deps);
    const emailReady = isEmailTransportConfigured(transport);
    const provisioning = Promise.all(
      createdSessions.map(async (sess) => {
        const finished = await runFullProvisioning(sess.id, deps);
        if (sess.shouldInvite && emailReady && finished.status === "ready") {
          try {
            const delivered = await sendServerReadyEmail({
              transport,
              toEmail: sess.ownerEmail,
              invitedByEmail: account.email,
              teamName: team.name,
              handle: sess.handle,
              publicUrl: sess.publicUrl,
              baseDomain: deps.baseDomain,
              appHost,
            });
            await recordEmailTelemetry(
              deps.db,
              sess.handle,
              true,
              `Invite email sent to ${sess.ownerEmail}${delivered.messageId ? ` (${delivered.messageId})` : ""}`,
            );
          } catch (err) {
            const detail = operationError(err);
            await recordEmailTelemetry(
              deps.db,
              sess.handle,
              false,
              `Invite email failed for ${sess.ownerEmail}: ${detail}`,
            );
          }
        }
      }),
    );

    if (deps.scheduleBackground) {
      deps.scheduleBackground(provisioning);
    } else {
      await provisioning;
    }

    const teammateShares = createdSessions.filter((s) => s.shareText);
    const combinedShareText =
      teammateShares.length === 1
        ? teammateShares[0]!.shareText
        : teammateShares.length > 1
          ? teammateShares.map((s) => `${s.ownerEmail}\n${s.shareText}`).join("\n\n---\n\n")
          : undefined;

    const baseProrationBody = {
      mode: "prorated",
      count: createdSessions.length,
      onboardingId: first.id,
      accessToken: first.accessToken,
      onboardingUrl: first.onboardingUrl,
      assigneeEmail: first.ownerEmail,
      inviteEmailQueued: Boolean(teammateShares.length > 0 && emailReady),
      servers: createdSessions,
    };
    const withProration = proration ? { ...baseProrationBody, proration } : baseProrationBody;
    const responseBody = combinedShareText
      ? { ...withProration, shareText: combinedShareText }
      : withProration;
    return jsonWithCors(request, deps.baseDomain, responseBody, 201);
  }

  const serverActionMatch = /^\/api\/servers\/([a-z0-9-]+)\/(actions|connections)$/.exec(pathname);
  if (serverActionMatch && request.method === "POST") {
    const handle = serverActionMatch[1]!;
    const instance = await canAccessInstance(deps.db, account.email, handle);
    if (!instance) {
      return jsonWithCors(request, deps.baseDomain, { error: "Server not found." }, 404);
    }

    const access = accessToServer(instance.org_id, instance.owner_email);
    if (!access) return forbidden();
    const billing = await deps.db
      .select({
        stripe_subscription_id: organizations.stripeSubscriptionId,
        subscription_status: organizations.subscriptionStatus,
      })
      .from(organizations)
      .where(
        and(
          eq(organizations.id, instance.org_id),
          notExists(
            deps.db
              .select({ one: sql`1` })
              .from(onboardingSessions)
              .where(
                and(
                  eq(onboardingSessions.handle, instance.handle),
                  isNotNull(onboardingSessions.promoCode),
                ),
              ),
          ),
        ),
      )
      .limit(1)
      .get();
    if (
      billing?.stripe_subscription_id &&
      !["active", "trialing"].includes(billing.subscription_status)
    ) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Update your subscription in Billing to resume access." },
        402,
      );
    }
    if (serverActionMatch[2] === "connections") {
      if (
        account.agent ||
        request.headers.get("origin") !== "https://" + appHost ||
        (access.role === "member" && normalizeEmail(instance.owner_email) !== account.email)
      )
        return forbidden();
      const input = await parseJson(request, ConnectionsRequest);
      if (!input.ok || (input.data.revoke && input.data.revokeAll))
        return jsonWithCors(request, deps.baseDomain, { error: "Invalid access check." }, 400);
      if (input.data.serverId !== instance.id)
        return jsonWithCors(
          request,
          deps.baseDomain,
          { error: "This server changed. Reload the dashboard." },
          409,
        );
      try {
        const sprites = await privateServerClient(deps, access.team.slug, instance);
        if (!sprites)
          return forbidden("Couldn’t verify this server’s workspace. Reload and try again.");
        const [snapshot, recentActivity] = await Promise.all([
          checkConnections(sprites, instance.sprite_name, input.data),
          listRecentEdgeConnections(deps.db, handle),
        ]);
        const connections = snapshot && {
          ...snapshot,
          origins: await connectionOrigins(deps.db, instance, snapshot, {
            id: account.id,
            canSeeAll: access.canSeeAll,
          }),
        };
        const shouldExpireSetup = Boolean(
          input.data.revoke?.expireSetup || input.data.revokeAll?.expireSetup,
        );
        if (connections && shouldExpireSetup) {
          const rotated = await deps.db
            .update(onboardingSessions)
            .set({
              accessToken: randomHex(32),
              pairUrl: null,
              mobileAppLink: null,
              pairExpiresAt: null,
              updatedAt: new Date().toISOString(),
            })
            .where(
              and(
                eq(onboardingSessions.handle, handle),
                eq(onboardingSessions.orgSlug, access.team.slug),
                eq(onboardingSessions.spriteName, instance.sprite_name),
                eq(onboardingSessions.status, "ready"),
              ),
            )
            .run();
          return jsonWithCors(request, deps.baseDomain, {
            connections: { ...connections, setupLinksExpired: !!rotated.meta.changes },
            recentActivity,
          });
        }
        return jsonWithCors(request, deps.baseDomain, { connections, recentActivity });
      } catch {
        const error =
          input.data.revoke || input.data.revokeAll
            ? "Couldn’t confirm the change. Check connections again before retrying."
            : "Couldn’t check access on this server. Try again when T3 Code is ready.";
        return jsonWithCors(request, deps.baseDomain, { error }, 502);
      }
    }
    const parsed = await parseJson(request, ServerActionPayload);
    if (!parsed.ok) return jsonWithCors(request, deps.baseDomain, { error: parsed.error }, 400);

    if (
      account.agent &&
      !["start", "suspend", "restart", "update", "metrics", "health"].includes(parsed.data.action)
    )
      return forbidden();
    if (parsed.data.action === "invite" && !access.canInvite) return forbidden();
    const startedAt = Date.now();
    const getSprites = () =>
      instance.provider === "fly-sprite" && deps.flyApiToken
        ? new WorkerSpritesClient(deps.flyApiToken, deps.flyOrg)
        : getActiveSpritesClient(deps);

    try {
      if (parsed.data.action === "pair") {
        if (request.headers.get("origin") !== "https://" + appHost) return forbidden();
        const sprites = await privateServerClient(deps, access.team.slug, instance);
        if (!sprites)
          return forbidden("Couldn’t verify this server’s workspace. Reload and try again.");
        const label = "Turbostart dashboard · " + randomHex(8);
        const execRes = await sprites.exec({
          name: instance.sprite_name,
          cmd: [
            "bash",
            "-c",
            `export HOME=/home/sprite PATH="$HOME/.local/bin:$PATH"; t3 auth pairing create --base-url ${shellQuote(instance.public_url)} --ttl 30m --label ${shellQuote(label)} --json`,
          ],
        });
        if (execRes.exitCode !== 0) {
          throw new Error("T3 Code couldn’t create the pairing link.");
        }
        const decoded = Schema.decodeUnknownOption(DashboardPairingOutput)(
          JSON.parse(execRes.stdout.trim()),
        );
        if (Option.isNone(decoded)) {
          throw new Error("Unexpected pairing output from T3 Code.");
        }
        const data = decoded.value;
        await deps.db
          .insert(originTable)
          .values({
            instanceId: instance.id,
            orgId: instance.org_id,
            fingerprint: await sha256Hex(data.id),
            source: "link",
            accountId: account.id,
            role: access.role,
            recordedBy: account.id,
          })
          .run();
        const pairUrl = data.pairUrl ?? buildDirectPairUrl(instance.public_url, data.credential);
        return jsonWithCors(request, deps.baseDomain, {
          ok: true,
          message: "Minted a fresh 30-minute pairing link.",
          latencyMs: Date.now() - startedAt,
          pairing: { pairUrl, mobileAppLink: T3_ADD_ENVIRONMENT_URL, expiresAt: data.expiresAt },
        });
      }

      if (parsed.data.action === "metrics") {
        const sprites = getSprites();
        const [spriteInfo, usage] = await Promise.all([
          sprites.getSprite(instance.sprite_name).catch(() => undefined),
          sprites instanceof Sprites2Client
            ? sprites.getUsage(instance.sprite_name).catch(() => undefined)
            : Promise.resolve(undefined),
        ]);
        const metrics = await collectSpriteLiveMetrics(
          (cmd) => sprites.exec(cmd),
          instance.sprite_name,
          { spriteStatus: spriteInfo?.status, usage },
        );
        return jsonWithCors(request, deps.baseDomain, {
          ok: true,
          message: `${metrics.cpus} vCPU · ${metrics.memUsedMb}/${metrics.memTotalMb} MB RAM · T3 ${metrics.t3RssMb} MB`,
          latencyMs: Date.now() - startedAt,
          metrics,
        });
      }

      if (parsed.data.action === "health") {
        const sprites = getSprites();
        const probe = await sprites.exec({
          name: instance.sprite_name,
          cmd: [
            "bash",
            "-c",
            `curl -fsS --max-time 3 http://127.0.0.1:${T3_LOCAL_PORT}${T3_HEALTH_PATH} >/dev/null && echo ok`,
          ],
        });
        const ok = probe.exitCode === 0;
        const latencyMs = Date.now() - startedAt;
        return jsonWithCors(request, deps.baseDomain, {
          ok,
          message: ok
            ? `T3 Code answered healthy in ${latencyMs} ms.`
            : "T3 Code did not answer. Try restarting it.",
          latencyMs,
        });
      }

      if (parsed.data.action === "restart") {
        const sprites = getSprites();
        await sprites.restartService(instance.sprite_name, T3_SERVICE_NAME);
        const latencyMs = Date.now() - startedAt;
        return jsonWithCors(request, deps.baseDomain, {
          ok: true,
          message: `Restarted T3 Code in ${latencyMs} ms.`,
          latencyMs,
        });
      }

      if (parsed.data.action === "update") {
        if (access.role === "member" && normalizeEmail(instance.owner_email) !== account.email)
          return forbidden();
        if (
          (parsed.data.serverId !== undefined && parsed.data.serverId !== instance.id) ||
          (parsed.data.targetVersion !== undefined && parsed.data.targetVersion !== T3_RELEASE)
        )
          return jsonWithCors(
            request,
            deps.baseDomain,
            { error: "The server or update changed. Reload and try again." },
            409,
          );
        const sprites = await privateServerClient(deps, access.team.slug, instance);
        if (!sprites) return forbidden("Couldn’t verify this server’s workspace.");
        const result = await updateInstance(deps.db, sprites, instance, serverUpdate);
        if (result.status !== "verified")
          return jsonWithCors(
            request,
            deps.baseDomain,
            { error: result.reason },
            result.status === "busy" ? 409 : 502,
          );
        return jsonWithCors(request, deps.baseDomain, {
          ok: true,
          message: "Running " + result.version + ".",
          latencyMs: Date.now() - startedAt,
          t3Version: result.version,
        });
      }

      if (parsed.data.action === "start") {
        const sprites = getSprites();
        if (sprites instanceof Sprites2Client) {
          await sprites.startSprite(instance.sprite_name);
        } else {
          await sprites.restartService(instance.sprite_name, T3_SERVICE_NAME);
        }
        await deps.db
          .update(instanceTable)
          .set({ status: "running", updatedAt: new Date().toISOString() })
          .where(eq(instanceTable.id, instance.id))
          .run();
        return jsonWithCors(request, deps.baseDomain, {
          ok: true,
          status: "running",
          message: `Server started in ${Date.now() - startedAt} ms.`,
          latencyMs: Date.now() - startedAt,
        });
      }

      if (parsed.data.action === "suspend") {
        const sprites = getSprites();
        if (!(sprites instanceof Sprites2Client)) {
          return jsonWithCors(
            request,
            deps.baseDomain,
            { error: "Manual suspend is only supported on Sprites 2 servers." },
            400,
          );
        }
        await sprites.suspendSprite(instance.sprite_name);
        await deps.db
          .update(instanceTable)
          .set({ status: "sleeping", updatedAt: new Date().toISOString() })
          .where(eq(instanceTable.id, instance.id))
          .run();
        return jsonWithCors(request, deps.baseDomain, {
          ok: true,
          status: "sleeping",
          message: "Server paused. Your disk is preserved and wakes automatically on next connect.",
          latencyMs: Date.now() - startedAt,
        });
      }

      if (parsed.data.action === "invite") {
        const rawRecipient = parsed.data.recipientEmail?.trim();
        const recipientEmail = rawRecipient ? normalizeEmail(rawRecipient) : instance.owner_email;
        if (rawRecipient && (!recipientEmail.includes("@") || !recipientEmail.includes("."))) {
          return jsonWithCors(
            request,
            deps.baseDomain,
            { error: "Enter a valid teammate email address." },
            400,
          );
        }

        const nowIso = new Date().toISOString();
        if (rawRecipient && recipientEmail !== account.email) {
          await ensureAccountForEmail(deps.db, recipientEmail);
          await deps.db
            .insert(memberTable)
            .values({
              id: crypto.randomUUID(),
              orgId: instance.org_id,
              email: recipientEmail,
              role: "member",
              createdAt: nowIso,
            })
            .onConflictDoNothing()
            .run();
        }

        let transferred = false;
        let accessRevoked: boolean | undefined;
        if (
          parsed.data.transferOwnership &&
          rawRecipient &&
          recipientEmail !== instance.owner_email
        ) {
          await transferServer(deps.db, instance, recipientEmail, nowIso);
          transferred = true;
          if (parsed.data.revokeExistingAccess) {
            const sprites = await privateServerClient(deps, access.team.slug, instance);
            accessRevoked = sprites
              ? await revokeAllConnections(sprites, instance.sprite_name)
                  .then(() => true)
                  .catch(() => false)
              : false;
          }
        }

        const teamRow = await deps.db
          .select({ name: organizations.name })
          .from(organizations)
          .where(eq(organizations.id, instance.org_id))
          .limit(1)
          .get();
        const teamName = teamRow?.name ?? "turbostart";
        const connectUrl = buildServerConnectUrl({
          appHost,
          handle: instance.handle,
          recipientEmail,
        });
        const shareText = buildTeammateShareMessage({
          teamName,
          publicUrl: instance.public_url,
          connectUrl,
          appHost,
        });

        const transport = getEmailTransport(deps);
        let emailed = false;
        let messageId: string | undefined;
        let emailError: string | undefined;
        if (isEmailTransportConfigured(transport)) {
          try {
            const delivered = await sendServerReadyEmail({
              transport,
              toEmail: recipientEmail,
              invitedByEmail: account.email,
              teamName,
              handle: instance.handle,
              publicUrl: instance.public_url,
              baseDomain: deps.baseDomain,
              appHost,
            });
            emailed = true;
            messageId = delivered.messageId;
            await recordEmailTelemetry(
              deps.db,
              instance.handle,
              true,
              `Invite email sent to ${recipientEmail}${messageId ? ` (${messageId})` : ""}`,
            );
          } catch (err) {
            emailError = operationError(err, "Could not send invite email.");
            await recordEmailTelemetry(
              deps.db,
              instance.handle,
              false,
              `Invite email failed for ${recipientEmail}: ${emailError}`,
            );
          }
        }

        const baseInvite = {
          recipientEmail,
          emailed,
          transferred,
          connectUrl,
          shareText,
        };
        const withMessageId = messageId ? { ...baseInvite, messageId } : baseInvite;
        const withEmailError = emailError ? { ...withMessageId, emailError } : withMessageId;
        const invite =
          accessRevoked !== undefined ? { ...withEmailError, accessRevoked } : withEmailError;
        return jsonWithCors(request, deps.baseDomain, {
          ok: true,
          message: emailed
            ? `${transferred ? "Assigned server and emailed" : "Emailed"} sign-in link to ${recipientEmail}.`
            : emailError
              ? `${transferred ? `Assigned server to ${recipientEmail}, but email failed` : "Email failed"}: ${emailError}`
              : `${transferred ? `Assigned server to ${recipientEmail} and prepared` : "Prepared"} sign-in link.`,
          latencyMs: Date.now() - startedAt,
          invite,
        });
      }

      // rollback
      if (!instance.last_checkpoint_id) {
        return jsonWithCors(
          request,
          deps.baseDomain,
          { error: "No baseline snapshot recorded for this server yet." },
          400,
        );
      }
      const sprites = getSprites();
      await sprites.restoreCheckpoint(instance.sprite_name, instance.last_checkpoint_id);
      if (!(await syncPrivateServer(deps, instance.handle, instance.sprite_name, true)))
        await sprites.restartService(instance.sprite_name, T3_SERVICE_NAME);
      return jsonWithCors(request, deps.baseDomain, {
        ok: true,
        message: `Rewound disk to ${instance.last_checkpoint_id} in ${Date.now() - startedAt} ms.`,
        latencyMs: Date.now() - startedAt,
      });
    } catch (error) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: operationError(error, "Action failed.") },
        500,
      );
    }
  }

  const serverItemMatch = /^\/api\/servers\/([a-z0-9-]+)$/.exec(pathname);
  if (serverItemMatch && request.method === "PATCH") {
    const handle = serverItemMatch[1]!;
    const target = await canDeleteInstance(deps.db, account.email, handle);
    if (!target) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Server not found or you do not have permission to reassign it." },
        404,
      );
    }

    const access = accessToServer(target.team.id, target.instance.owner_email);
    if (!access || access.role === "member") return forbidden("Only admins can reassign servers.");
    const parsed = await parseJson(request, UpdateServerPayload);
    if (!parsed.ok) return jsonWithCors(request, deps.baseDomain, { error: parsed.error }, 400);

    const nextOwner = normalizeEmail(parsed.data.ownerEmail);
    if (!nextOwner.includes("@") || !nextOwner.includes(".")) {
      return jsonWithCors(request, deps.baseDomain, { error: "Enter a valid email address." }, 400);
    }

    const now = new Date().toISOString();
    if (!access.canInvite && !(await hasTeamMember(deps.db, access.team, nextOwner)))
      return forbidden("Only existing members can be assigned.");
    await ensureAccountForEmail(deps.db, nextOwner);
    await deps.db
      .insert(memberTable)
      .values({
        id: crypto.randomUUID(),
        orgId: target.team.id,
        email: nextOwner,
        role: "member",
        createdAt: now,
      })
      .onConflictDoNothing()
      .run();
    await transferServer(deps.db, target.instance, nextOwner, now);
    let accessRevoked: boolean | undefined;
    if (parsed.data.revokeExistingAccess) {
      const sprites = await privateServerClient(deps, access.team.slug, target.instance);
      accessRevoked = sprites
        ? await revokeAllConnections(sprites, target.instance.sprite_name)
            .then(() => true)
            .catch(() => false)
        : false;
    }

    const baseResponse = {
      ok: true,
      handle: target.instance.handle,
      ownerEmail: nextOwner,
    };
    return jsonWithCors(
      request,
      deps.baseDomain,
      accessRevoked !== undefined ? { ...baseResponse, accessRevoked } : baseResponse,
    );
  }

  const serverDeleteMatch = /^\/api\/servers\/([a-z0-9-]+)$/.exec(pathname);
  if (serverDeleteMatch && request.method === "DELETE") {
    const handle = serverDeleteMatch[1]!;
    const target = await canDeleteInstance(deps.db, account.email, handle, true);
    // Provisioning can fail after a charge but before an instance exists.
    const team =
      target?.team ??
      (await deps.db
        .select(databaseFields(organizations))
        .from(organizations)
        .innerJoin(onboardingSessions, eq(onboardingSessions.orgSlug, organizations.slug))
        .leftJoin(
          memberTable,
          and(
            eq(memberTable.orgId, organizations.id),
            eq(sql<string>`LOWER(${memberTable.email})`, account.email),
          ),
        )
        .where(
          and(
            eq(onboardingSessions.handle, handle),
            inArray(onboardingSessions.status, ["failed", "deleting"]),
            or(
              eq(sql<string>`LOWER(${organizations.ownerEmail})`, account.email),
              inArray(memberTable.role, ["owner", "admin"]),
              and(
                isNotNull(memberTable.id),
                eq(sql<string>`LOWER(${onboardingSessions.ownerEmail})`, account.email),
              ),
            ),
            notExists(
              deps.db
                .select({ one: sql`1` })
                .from(instanceTable)
                .where(eq(instanceTable.handle, onboardingSessions.handle)),
            ),
          ),
        )
        .limit(1)
        .get());
    if (!team) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Server not found or you do not have permission to spin it down." },
        404,
      );
    }

    const access = accessToServer(team.id, target?.instance.owner_email ?? account.email);
    if (!access || !access.canDeleteOwn)
      return forbidden("Your workspace doesn’t allow you to delete this server.");
    const unlock = await acquireBillingLock(deps.db, team);
    if (!unlock) return billingBusy(request, deps);
    try {
      const instance = target?.instance;
      const setup = await deps.db
        .select(databaseFields(onboardingSessions))
        .from(onboardingSessions)
        .where(
          and(eq(onboardingSessions.orgSlug, team.slug), eq(onboardingSessions.handle, handle)),
        )
        .limit(1)
        .get();
      if (instance) {
        const current = await deps.db
          .select({ id: instanceTable.id })
          .from(instanceTable)
          .where(and(eq(instanceTable.id, instance.id), eq(instanceTable.handle, handle)))
          .limit(1)
          .get();
        if (!current) return billingBusy(request, deps);
      } else if (setup?.status !== "failed" && setup?.status !== "deleting") {
        return billingBusy(request, deps);
      }

      const spriteName = instance?.sprite_name ?? setup?.sprite_name;
      const providerReady = Match.value(instance?.provider).pipe(
        Match.when("fly-sprite-v2", () => deps.sprites2ApiToken),
        Match.when("fly-sprite", () => deps.flyApiToken),
        Match.orElse(() => deps.sprites2ApiToken || deps.flyApiToken),
      );
      if (spriteName && !providerReady) {
        return jsonWithCors(
          request,
          deps.baseDomain,
          {
            error: "Server removal is temporarily unavailable. Try again later.",
          },
          503,
        );
      }

      // Compute the target before touching the VM. Stripe failures leave a retryable server.
      const billed = await billableServers(deps.db, team.slug, handle);
      let proration: StripeProrationResult;
      try {
        if (
          !setup ||
          setup.promo_code ||
          setup.status === "deleting" ||
          !team.stripe_subscription_id ||
          team.subscription_status === "canceled"
        ) {
          proration = {
            action: "skipped",
            quantity: billed.total,
            detail: "No subscription change was needed.",
          };
        } else {
          proration = await syncTeamStripeQuantity({
            stripeApiKey: deps.stripeApiKey,
            stripeSubscriptionId: team.stripe_subscription_id,
            nextQuantity: billed.total,
            line: {
              priceId: priceFor(deps, team.kind, setup.machine_tier),
              quantity: billed.counts[setup.machine_tier],
            },
          });
        }
      } catch {
        return jsonWithCors(
          request,
          deps.baseDomain,
          {
            error:
              "Stripe couldn’t confirm the billing update. Your server was kept. Try deleting it again.",
          },
          502,
        );
      }

      // Once billing has changed, stop access and keep the address reserved until
      // the provider confirms removal. Retries must not touch a new subscription.
      const now = new Date().toISOString();
      const changes: BatchItem<"sqlite">[] = [];
      if (setup && setup.status !== "deleting") {
        changes.push(
          deps.db
            .update(onboardingSessions)
            .set({
              status: "deleting",
              accessToken: crypto.randomUUID(),
              ownerEmail: instance?.owner_email ?? setup.owner_email,
              pairUrl: null,
              mobileAppLink: null,
              pairExpiresAt: null,
              updatedAt: now,
            })
            .where(eq(onboardingSessions.id, setup.id)),
          deps.db
            .update(instanceTable)
            .set({ status: "deleted", updatedAt: now })
            .where(and(eq(instanceTable.orgId, team.id), eq(instanceTable.handle, handle))),
        );
      }
      if (
        proration.action === "canceled" ||
        (team.subscription_status === "canceled" && billed.total === 0)
      ) {
        changes.push(
          deps.db
            .update(organizations)
            .set({ subscriptionStatus: "canceled", stripeSubscriptionId: null, updatedAt: now })
            .where(
              and(
                eq(organizations.id, team.id),
                eq(organizations.stripeSubscriptionId, sql`${team.stripe_subscription_id}`),
              ),
            ),
        );
      }
      await runBatch(deps.db, changes);
      await deps.kv.delete(routeKeyForHandle(handle));

      if (spriteName) {
        const sprites =
          instance?.provider === "fly-sprite" && deps.flyApiToken
            ? new WorkerSpritesClient(deps.flyApiToken, deps.flyOrg)
            : getActiveSpritesClient(deps);
        try {
          await sprites.deleteSprite(spriteName);
        } catch {
          return jsonWithCors(
            request,
            deps.baseDomain,
            {
              error:
                "Billing was updated but the server couldn’t be removed. Try deleting it again.",
            },
            502,
          );
        }
      }

      await deps.db.batch([
        deps.db
          .delete(instanceTable)
          .where(and(eq(instanceTable.orgId, team.id), eq(instanceTable.handle, handle))),
        deps.db
          .delete(onboardingSessions)
          .where(
            and(eq(onboardingSessions.orgSlug, team.slug), eq(onboardingSessions.handle, handle)),
          ),
        deps.db.insert(healthEvents).values({
          id: crypto.randomUUID(),
          instanceHandle: handle,
          eventType: "teardown",
          statusCode: 200,
          latencyMs: 0,
          detail: `Spun down by ${account.email}`,
          createdAt: now,
        }),
      ]);
      await clearEdgeConnectionEvents(deps.db, handle);
      const remaining = await deps.db
        .select({ total: rowCount() })
        .from(instanceTable)
        .where(and(eq(instanceTable.orgId, team.id), ne(instanceTable.status, "deleted")))
        .limit(1)
        .get();

      return jsonWithCors(request, deps.baseDomain, {
        ok: true,
        deleted: true,
        handle,
        remainingServers: remaining?.total ?? 0,
        proration,
      });
    } finally {
      await unlock();
    }
  }

  if (pathname === "/api/billing/checkout-complete" && request.method === "POST") {
    if (!deps.stripeApiKey) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Stripe checkout is not configured on this environment." },
        400,
      );
    }

    const parsed = await parseJson(request, CompleteCheckoutPayload);
    if (!parsed.ok) return jsonWithCors(request, deps.baseDomain, { error: parsed.error }, 400);

    try {
      const result = await fulfillCheckout(deps, parsed.data.sessionId, {
        email: account.email,
        teams,
      });
      if (!result)
        return jsonWithCors(
          request,
          deps.baseDomain,
          {
            error:
              "Payment hasn’t been confirmed for this account. Check your dashboard before paying again.",
          },
          402,
        );
      return jsonWithCors(request, deps.baseDomain, { ok: true, ...result });
    } catch {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "We couldn’t confirm your payment yet. Refresh your dashboard in a moment." },
        502,
      );
    }
  }

  if (pathname === "/api/billing/portal" && request.method === "POST") {
    if (!deps.stripeApiKey) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Billing portal is not enabled on this environment yet." },
        400,
      );
    }

    const parsed = await parseJson(request, BillingPortalPayload);
    if (!parsed.ok) return jsonWithCors(request, deps.baseDomain, { error: parsed.error }, 400);

    const team = teams.find((t) => t.slug === parsed.data.teamSlug);
    if (!team) {
      return jsonWithCors(request, deps.baseDomain, { error: "Team not found." }, 404);
    }
    if (team.owner_email !== account.email) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Only the workspace owner can manage billing." },
        403,
      );
    }
    if (!team.stripe_customer_id || !deps.stripePortalConfigId) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "No Stripe billing profile is attached to this team yet." },
        400,
      );
    }

    const res = await fetch("https://api.stripe.com/v1/billing_portal/sessions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${deps.stripeApiKey}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: deps.commerce
        ? deps.commerce.portal(team.stripe_customer_id, deps.stripePortalConfigId ?? "")
        : new URLSearchParams({
            customer: team.stripe_customer_id,
            configuration: deps.stripePortalConfigId,
            return_url: `https://${appHost}/dashboard`,
          }),
    });
    if (!res.ok) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Could not open Stripe billing. Please try again." },
        502,
      );
    }
    const data = Schema.decodeUnknownOption(BillingPortalSession)(await res.json());
    if (Option.isNone(data)) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Stripe did not return a billing portal URL." },
        502,
      );
    }
    return jsonWithCors(request, deps.baseDomain, { url: data.value.url });
  }

  return null;
}
