import type * as cf from "@cloudflare/workers-types";
import { normalizeHandle, routeKeyForHandle, validateHandle } from "@turbostart/core";
import * as Schema from "effect/Schema";
import {
  type EmailTransport,
  buildClearSessionCookie,
  buildServerConnectUrl,
  buildSessionCookie,
  buildTeamInviteMessage,
  buildTeammateShareMessage,
  createLoginCodeRecord,
  ensureAccountForEmail,
  isEmailTransportConfigured,
  normalizeEmail,
  resolveAppHost,
  resolveAuthenticatedAccount,
  revokeAccountSession,
  sendLoginCodeEmail,
  sendTeamMemberInviteEmail,
  sendTeammateOnboardingEmail,
  verifyLoginCode,
} from "./auth.ts";
import {
  T3_HEALTH_PATH,
  T3_SERVICE_NAME,
  T3_SERVICE_PORT,
  buildDirectPairUrl,
  buildMobileAppPairLink,
  shellQuote,
} from "./blueprint.ts";
import {
  type OnboardingDeps,
  type OnboardingSessionRow,
  createStripeCheckoutSession,
  getActiveSpritesClient,
  inspectStripeCheckoutSession,
  runFullProvisioning,
} from "./onboarding.ts";
import { WorkerSpritesClient } from "./sprites-worker.ts";
import { Sprites2Client, collectSpriteLiveMetrics } from "./sprites2-worker.ts";
import { syncTeamStripeQuantity } from "./stripe-billing.ts";

export interface DashboardDeps extends OnboardingDeps {
  readonly sendEmailBinding?: cf.SendEmail;
  readonly emailSendingDomain?: string;
  readonly resendApiKey?: string;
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
  db: cf.D1Database,
  handle: string,
  ok: boolean,
  detail: string,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO health_events (id, instance_handle, event_type, status_code, latency_ms, detail, created_at)
       VALUES (?, ?, 'provision', ?, 0, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      handle,
      ok ? 200 : 502,
      detail.slice(0, 240),
      new Date().toISOString(),
    )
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
  name: Schema.optional(Schema.String),
  membersCanProvision: Schema.optional(Schema.Boolean),
});

const AddTeamMemberPayload = Schema.Struct({
  email: Schema.String,
  role: Schema.optional(Schema.Literals(["admin", "member"])),
});

const UpdateTeamMemberPayload = Schema.Struct({
  role: Schema.Literals(["admin", "member"]),
});

const UpdateServerPayload = Schema.Struct({
  ownerEmail: Schema.String,
});

const ServerRequestItem = Schema.Struct({
  handle: Schema.String,
  displayName: Schema.optional(Schema.String),
  assigneeEmail: Schema.optional(Schema.String),
});

const CreateTeamServerPayload = Schema.Struct({
  handle: Schema.optional(Schema.String),
  displayName: Schema.optional(Schema.String),
  assigneeEmail: Schema.optional(Schema.String),
  servers: Schema.optional(Schema.Array(ServerRequestItem)),
  sendInvite: Schema.optional(Schema.Boolean),
  promoCode: Schema.optional(Schema.String),
  confirmProration: Schema.optional(Schema.Boolean),
  returnOrigin: Schema.optional(Schema.String),
});

const CompleteCheckoutPayload = Schema.Struct({
  sessionId: Schema.String,
  returnOrigin: Schema.optional(Schema.String),
});

const ServerActionPayload = Schema.Struct({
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
});

const BillingPortalPayload = Schema.Struct({
  teamSlug: Schema.String,
  returnUrl: Schema.String,
});

export function corsHeadersForRequest(
  request: Request,
  baseDomain: string,
): Record<string, string> {
  const origin = request.headers.get("origin");
  const normalizedBase = baseDomain.toLowerCase();
  let allowOrigin = `https://${normalizedBase}`;

  if (origin) {
    try {
      const parsed = new URL(origin);
      const host = parsed.hostname.toLowerCase();
      const allowed =
        host === normalizedBase ||
        host.endsWith(`.${normalizedBase}`) ||
        host.endsWith(".workers.dev") ||
        host === "localhost" ||
        host === "127.0.0.1";
      if (allowed) {
        allowOrigin = parsed.origin;
      }
    } catch {
      // Keep default allowOrigin
    }
  }

  return {
    "access-control-allow-origin": allowOrigin,
    "access-control-allow-credentials": "true",
    "access-control-allow-methods": "GET,POST,PATCH,PUT,DELETE,OPTIONS",
    "access-control-allow-headers": "content-type,authorization",
    vary: "Origin",
  };
}

function jsonWithCors(
  request: Request,
  baseDomain: string,
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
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

interface TeamRow {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly kind: string;
  readonly owner_email: string;
  readonly stripe_customer_id: string | null;
  readonly stripe_subscription_id: string | null;
  readonly subscription_status: string;
  readonly members_can_provision: number;
  readonly created_at: string;
}

interface MemberDbRow {
  readonly id: string;
  readonly org_id: string;
  readonly email: string;
  readonly role: "owner" | "admin" | "member";
  readonly created_at: string;
}

interface InstanceDbRow {
  readonly id: string;
  readonly org_id: string;
  readonly owner_email: string;
  readonly handle: string;
  readonly display_name: string;
  readonly provider: string;
  readonly sprite_name: string;
  readonly sprite_url: string;
  readonly public_url: string;
  readonly status: string;
  readonly last_checkpoint_id: string | null;
  readonly t3_version: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

async function loadTeamsForEmail(
  db: cf.D1Database,
  email: string,
): Promise<ReadonlyArray<TeamRow>> {
  const normalized = normalizeEmail(email);
  const rows = await db
    .prepare(
      `SELECT DISTINCT o.id, o.slug, o.name, o.kind, o.owner_email, o.stripe_customer_id, o.stripe_subscription_id, o.subscription_status, o.members_can_provision, o.created_at
       FROM organizations o
       LEFT JOIN members m ON m.org_id = o.id
       WHERE lower(o.owner_email) = ? OR lower(m.email) = ?
       ORDER BY o.created_at ASC`,
    )
    .bind(normalized, normalized)
    .all<TeamRow>();
  return rows.results ?? [];
}

async function resolveCallerRole(
  db: cf.D1Database,
  team: TeamRow,
  email: string,
): Promise<"owner" | "admin" | "member"> {
  const normalized = normalizeEmail(email);
  if (normalizeEmail(team.owner_email) === normalized) return "owner";
  const member = await db
    .prepare("SELECT role FROM members WHERE org_id = ? AND lower(email) = ? LIMIT 1")
    .bind(team.id, normalized)
    .first<{ readonly role: "owner" | "admin" | "member" }>();
  return member?.role ?? "member";
}

async function ensureDefaultTeam(db: cf.D1Database, email: string): Promise<TeamRow> {
  const existing = await loadTeamsForEmail(db, email);
  if (existing.length > 0) return existing[0]!;

  const localPart = normalizeHandle(email.split("@")[0] ?? "workspace");
  const baseSlug = localPart.length >= 3 ? localPart : `team-${localPart || "home"}`;
  let slug = baseSlug;
  const taken = await db.prepare("SELECT id FROM organizations WHERE slug = ?").bind(slug).first();
  if (taken) {
    slug = `${baseSlug.slice(0, 24)}-${crypto.randomUUID().slice(0, 6)}`;
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO organizations
        (id, slug, name, kind, owner_email, subscription_status, max_instances, default_machine_tier, created_at, updated_at)
       VALUES (?, ?, ?, 'personal', ?, 'inactive', NULL, 'starter', ?, ?)`,
    )
    .bind(id, slug, "Personal", normalizeEmail(email), now, now)
    .run();

  await db
    .prepare(
      `INSERT OR IGNORE INTO members (id, org_id, email, role, created_at)
       VALUES (?, ?, ?, 'owner', ?)`,
    )
    .bind(crypto.randomUUID(), id, normalizeEmail(email), now)
    .run();

  return {
    id,
    slug,
    name: "Personal",
    kind: "personal",
    owner_email: normalizeEmail(email),
    stripe_customer_id: null,
    stripe_subscription_id: null,
    subscription_status: "inactive",
    members_can_provision: 1,
    created_at: now,
  };
}

async function canAccessInstance(
  db: cf.D1Database,
  email: string,
  handle: string,
): Promise<InstanceDbRow | null> {
  const normalized = normalizeEmail(email);
  const row = await db
    .prepare(
      `SELECT i.*
       FROM instances i
       JOIN organizations o ON o.id = i.org_id
       LEFT JOIN members m ON m.org_id = o.id
       WHERE i.handle = ? AND i.status != 'deleted'
         AND (lower(i.owner_email) = ? OR lower(o.owner_email) = ? OR lower(m.email) = ?)
       LIMIT 1`,
    )
    .bind(handle, normalized, normalized, normalized)
    .first<InstanceDbRow>();
  return row ?? null;
}

async function canDeleteInstance(
  db: cf.D1Database,
  email: string,
  handle: string,
): Promise<{ readonly instance: InstanceDbRow; readonly team: TeamRow } | null> {
  const normalized = normalizeEmail(email);
  const instance = await db
    .prepare(
      `SELECT i.*
       FROM instances i
       JOIN organizations o ON o.id = i.org_id
       LEFT JOIN members m ON m.org_id = o.id AND lower(m.email) = ?
       WHERE i.handle = ? AND i.status != 'deleted'
         AND (lower(i.owner_email) = ? OR lower(o.owner_email) = ? OR m.role IN ('owner', 'admin'))
       LIMIT 1`,
    )
    .bind(normalized, handle, normalized, normalized)
    .first<InstanceDbRow>();
  if (!instance) return null;

  const team = await db
    .prepare(
      `SELECT id, slug, name, kind, owner_email, stripe_customer_id, stripe_subscription_id, subscription_status, members_can_provision, created_at
       FROM organizations WHERE id = ?`,
    )
    .bind(instance.org_id)
    .first<TeamRow>();
  if (!team) return null;

  return { instance, team };
}

export async function handleDashboardRequest(
  request: Request,
  deps: DashboardDeps,
): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;
  const appHost = resolveAppHost(deps.baseDomain, deps.stage);

  // --- Passwordless Email Sign-In ---
  if (pathname === "/api/auth/me" && request.method === "GET") {
    const account = await resolveAuthenticatedAccount(request, deps.db, deps.stage);
    return jsonWithCors(request, deps.baseDomain, {
      account: account ? { id: account.id, email: account.email } : null,
      emailDeliveryConfigured: isEmailTransportConfigured(getEmailTransport(deps)),
    });
  }

  if (pathname === "/api/auth/request-code" && request.method === "POST") {
    const parsed = await parseJson(request, RequestCodePayload);
    if (!parsed.ok) return jsonWithCors(request, deps.baseDomain, { error: parsed.error }, 400);

    const email = normalizeEmail(parsed.data.email);
    if (!email.includes("@") || !email.includes(".")) {
      return jsonWithCors(request, deps.baseDomain, { error: "Enter a valid email address." }, 400);
    }

    const { code, expiresAt } = await createLoginCodeRecord(deps.db, email);
    const transport = getEmailTransport(deps);

    if (!isEmailTransportConfigured(transport)) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        {
          error:
            "Email delivery is not enabled yet. Enable Cloudflare Email Sending via Alchemy or run `bun run turbostart auth code`.",
        },
        503,
      );
    }

    try {
      await sendLoginCodeEmail({
        transport,
        toEmail: email,
        code,
        baseDomain: deps.baseDomain,
      });
    } catch (error) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: error instanceof Error ? error.message : "Could not send login email." },
        502,
      );
    }

    return jsonWithCors(request, deps.baseDomain, {
      ok: true,
      email,
      expiresAt,
    });
  }

  if (pathname === "/api/auth/verify-code" && request.method === "POST") {
    const parsed = await parseJson(request, VerifyCodePayload);
    if (!parsed.ok) return jsonWithCors(request, deps.baseDomain, { error: parsed.error }, 400);

    const result = await verifyLoginCode(deps.db, parsed.data.email, parsed.data.code);
    if (!result.ok) {
      return jsonWithCors(request, deps.baseDomain, { error: result.reason }, 401);
    }

    await ensureDefaultTeam(deps.db, result.account.email);

    return jsonWithCors(request, deps.baseDomain, { ok: true, account: result.account }, 200, {
      "set-cookie": buildSessionCookie(request, result.token, deps.baseDomain, deps.stage),
    });
  }

  if (pathname === "/api/auth/logout" && request.method === "POST") {
    await revokeAccountSession(request, deps.db, deps.stage);
    return jsonWithCors(request, deps.baseDomain, { ok: true }, 200, {
      "set-cookie": buildClearSessionCookie(request, deps.baseDomain, deps.stage),
    });
  }

  // --- Authenticated Dashboard, Teams, Servers, Metrics & Billing ---
  if (pathname === "/api/dashboard" && request.method === "GET") {
    const account = await resolveAuthenticatedAccount(request, deps.db, deps.stage);
    if (!account) {
      return jsonWithCors(request, deps.baseDomain, { error: "Sign in required." }, 401);
    }

    await ensureDefaultTeam(deps.db, account.email);
    const listSpritesWithTimeout = deps.sprites2ApiToken
      ? Promise.race([
          new Sprites2Client(deps.sprites2ApiToken).listSprites().catch(() => []),
          new Promise<never[]>((resolve) => setTimeout(() => resolve([]), 1200)),
        ])
      : Promise.resolve([]);
    const [teams, liveSprites] = await Promise.all([
      loadTeamsForEmail(deps.db, account.email),
      listSpritesWithTimeout,
    ]);
    const liveSpriteMap = new Map(liveSprites.map((item) => [item.name, item]));

    const hydratedTeams = await Promise.all(
      teams.map(async (team) => {
        const [instances, pendingForTeam, memberRows] = await Promise.all([
          deps.db
            .prepare(
              "SELECT * FROM instances WHERE org_id = ? AND status != 'deleted' ORDER BY created_at DESC",
            )
            .bind(team.id)
            .all<InstanceDbRow>(),
          deps.db
            .prepare(
              `SELECT * FROM onboarding_sessions
               WHERE org_slug = ? AND status NOT IN ('ready', 'awaiting_payment')
               ORDER BY created_at DESC LIMIT 20`,
            )
            .bind(team.slug)
            .all<OnboardingSessionRow>(),
          deps.db
            .prepare("SELECT * FROM members WHERE org_id = ? ORDER BY created_at ASC")
            .bind(team.id)
            .all<MemberDbRow>(),
        ]);

        const instList = instances.results ?? [];
        const instanceHandles = new Set(instList.map((i) => i.handle));
        const teamPending = (pendingForTeam.results ?? []).filter(
          (s) => !instanceHandles.has(s.handle),
        );

        const serverCountByEmail = new Map<string, number>();
        for (const inst of instList) {
          const key = normalizeEmail(inst.owner_email);
          serverCountByEmail.set(key, (serverCountByEmail.get(key) ?? 0) + 1);
        }

        const normalizedOwner = normalizeEmail(team.owner_email);
        const rawMembers = memberRows.results ?? [];
        const seenEmails = new Set<string>();
        const members = [
          ...(rawMembers.some((m) => normalizeEmail(m.email) === normalizedOwner)
            ? []
            : [
                {
                  id: `owner-${team.id}`,
                  email: normalizedOwner,
                  role: "owner" as const,
                  serverCount: serverCountByEmail.get(normalizedOwner) ?? 0,
                  createdAt: team.created_at,
                },
              ]),
          ...rawMembers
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
                email: key,
                role: key === normalizedOwner ? ("owner" as const) : m.role,
                serverCount: serverCountByEmail.get(key) ?? 0,
                createdAt: m.created_at,
              };
            }),
        ];

        const callerRole =
          normalizeEmail(account.email) === normalizedOwner
            ? ("owner" as const)
            : (members.find((m) => m.email === normalizeEmail(account.email))?.role ?? "member");
        const membersCanProvision = Boolean(team.members_can_provision);
        const canProvision =
          callerRole === "owner" || callerRole === "admin" || membersCanProvision;

        return {
          id: team.id,
          slug: team.slug,
          name: team.name,
          role: callerRole,
          membersCanProvision,
          canProvision,
          subscriptionStatus: team.subscription_status,
          hasStripeCustomer: Boolean(team.stripe_customer_id),
          hasStripeSubscription: Boolean(team.stripe_subscription_id),
          members,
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
                specs: {
                  cpus: live?.maxCpus ?? 8,
                  ramGb: live?.maxRamGb ?? 4,
                },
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
              publicUrl: `https://${sess.handle}.${deps.baseDomain}`,
              spriteName: sess.sprite_name,
              status: sess.status === "failed" ? "error" : "provisioning",
              specs: { cpus: 8, ramGb: 4 },
              t3Version: sess.t3_version,
              baselineCheckpointId: sess.baseline_checkpoint_id,
              onboardingId: sess.id,
              onboardingToken: sess.access_token,
              createdAt: sess.created_at,
            })),
          ],
        };
      }),
    );

    return jsonWithCors(request, deps.baseDomain, {
      account: { id: account.id, email: account.email },
      checkoutEnabled: Boolean(deps.stripeApiKey),
      emailDeliveryConfigured: isEmailTransportConfigured(getEmailTransport(deps)),
      spritesBackend: deps.sprites2ApiToken ? "sprites2" : "sprites1",
      teams: hydratedTeams,
    });
  }

  if (pathname === "/api/teams" && request.method === "POST") {
    const account = await resolveAuthenticatedAccount(request, deps.db, deps.stage);
    if (!account) {
      return jsonWithCors(request, deps.baseDomain, { error: "Sign in required." }, 401);
    }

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

    const rawSlug = parsed.data.slug?.trim() || name;
    const slug = normalizeHandle(rawSlug);
    if (slug.length < 2) {
      return jsonWithCors(request, deps.baseDomain, { error: "Choose a valid team name." }, 400);
    }

    const existing = await deps.db
      .prepare("SELECT id FROM organizations WHERE slug = ?")
      .bind(slug)
      .first();
    const finalSlug = existing ? `${slug.slice(0, 24)}-${crypto.randomUUID().slice(0, 6)}` : slug;

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const membersCanProvision = parsed.data.membersCanProvision !== false;
    await deps.db
      .prepare(
        `INSERT INTO organizations
          (id, slug, name, kind, owner_email, subscription_status, max_instances, default_machine_tier, members_can_provision, created_at, updated_at)
         VALUES (?, ?, ?, 'business', ?, 'inactive', NULL, 'starter', ?, ?, ?)`,
      )
      .bind(id, finalSlug, name, account.email, membersCanProvision ? 1 : 0, now, now)
      .run();

    await deps.db
      .prepare(
        `INSERT OR IGNORE INTO members (id, org_id, email, role, created_at)
         VALUES (?, ?, ?, 'owner', ?)`,
      )
      .bind(crypto.randomUUID(), id, account.email, now)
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
    const account = await resolveAuthenticatedAccount(request, deps.db, deps.stage);
    if (!account) {
      return jsonWithCors(request, deps.baseDomain, { error: "Sign in required." }, 401);
    }

    const teamSlug = decodeURIComponent(teamDeleteMatch[1] ?? "");
    const teams = await loadTeamsForEmail(deps.db, account.email);
    const team = teams.find((t) => t.slug === teamSlug);
    if (!team) {
      return jsonWithCors(request, deps.baseDomain, { error: "Team not found." }, 404);
    }

    const callerRole = await resolveCallerRole(deps.db, team, account.email);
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

    const activeServers = await deps.db
      .prepare("SELECT COUNT(*) AS total FROM instances WHERE org_id = ? AND status != 'deleted'")
      .bind(team.id)
      .first<{ readonly total: number }>();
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

    if (team.stripe_subscription_id && deps.stripeApiKey) {
      await syncTeamStripeQuantity({
        stripeApiKey: deps.stripeApiKey,
        stripeSubscriptionId: team.stripe_subscription_id,
        nextQuantity: 0,
      }).catch(() => undefined);
    }

    await deps.db
      .prepare("DELETE FROM onboarding_sessions WHERE org_slug = ?")
      .bind(team.slug)
      .run();
    await deps.db.prepare("DELETE FROM members WHERE org_id = ?").bind(team.id).run();
    await deps.db.prepare("DELETE FROM organizations WHERE id = ?").bind(team.id).run();

    return jsonWithCors(request, deps.baseDomain, {
      ok: true,
      deleted: true,
      slug: team.slug,
    });
  }

  // --- Team settings & member management ---
  const teamSettingsMatch = /^\/api\/teams\/([^/]+)\/settings$/.exec(pathname);
  if (teamSettingsMatch && request.method === "PATCH") {
    const account = await resolveAuthenticatedAccount(request, deps.db, deps.stage);
    if (!account) {
      return jsonWithCors(request, deps.baseDomain, { error: "Sign in required." }, 401);
    }

    const teamSlug = decodeURIComponent(teamSettingsMatch[1] ?? "");
    const teams = await loadTeamsForEmail(deps.db, account.email);
    const team = teams.find((t) => t.slug === teamSlug);
    if (!team) {
      return jsonWithCors(request, deps.baseDomain, { error: "Team not found." }, 404);
    }

    const role = await resolveCallerRole(deps.db, team, account.email);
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
    const nextMembersCanProvision =
      parsed.data.membersCanProvision !== undefined
        ? parsed.data.membersCanProvision
        : Boolean(team.members_can_provision);

    await deps.db
      .prepare(
        "UPDATE organizations SET name = ?, members_can_provision = ?, updated_at = ? WHERE id = ?",
      )
      .bind(nextName, nextMembersCanProvision ? 1 : 0, new Date().toISOString(), team.id)
      .run();

    return jsonWithCors(request, deps.baseDomain, {
      ok: true,
      name: nextName,
      membersCanProvision: nextMembersCanProvision,
    });
  }

  const teamMembersMatch = /^\/api\/teams\/([^/]+)\/members$/.exec(pathname);
  if (teamMembersMatch && request.method === "POST") {
    const account = await resolveAuthenticatedAccount(request, deps.db, deps.stage);
    if (!account) {
      return jsonWithCors(request, deps.baseDomain, { error: "Sign in required." }, 401);
    }

    const teamSlug = decodeURIComponent(teamMembersMatch[1] ?? "");
    const teams = await loadTeamsForEmail(deps.db, account.email);
    const team = teams.find((t) => t.slug === teamSlug);
    if (!team) {
      return jsonWithCors(request, deps.baseDomain, { error: "Team not found." }, 404);
    }

    const callerRole = await resolveCallerRole(deps.db, team, account.email);
    if (callerRole !== "owner" && callerRole !== "admin") {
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
    const now = new Date().toISOString();
    await ensureAccountForEmail(deps.db, email);

    const existing = await deps.db
      .prepare("SELECT * FROM members WHERE org_id = ? AND lower(email) = ? LIMIT 1")
      .bind(team.id, email)
      .first<MemberDbRow>();

    let memberId = existing?.id ?? crypto.randomUUID();
    if (existing) {
      if (existing.role !== "owner") {
        await deps.db
          .prepare("UPDATE members SET role = ? WHERE id = ?")
          .bind(nextRole, existing.id)
          .run();
      }
    } else {
      await deps.db
        .prepare("INSERT INTO members (id, org_id, email, role, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(memberId, team.id, email, nextRole, now)
        .run();
    }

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
        emailError = err instanceof Error ? err.message : "Could not send invite email.";
      }
    }

    return jsonWithCors(
      request,
      deps.baseDomain,
      {
        ok: true,
        member: {
          id: memberId,
          email,
          role: existing?.role === "owner" ? "owner" : nextRole,
          serverCount: 0,
          createdAt: existing?.created_at ?? now,
        },
        emailed,
        ...(messageId ? { messageId } : {}),
        ...(emailError ? { emailError } : {}),
        shareText,
      },
      201,
    );
  }

  const teamMemberItemMatch = /^\/api\/teams\/([^/]+)\/members\/([^/]+)$/.exec(pathname);
  if (teamMemberItemMatch && (request.method === "PATCH" || request.method === "DELETE")) {
    const account = await resolveAuthenticatedAccount(request, deps.db, deps.stage);
    if (!account) {
      return jsonWithCors(request, deps.baseDomain, { error: "Sign in required." }, 401);
    }

    const teamSlug = decodeURIComponent(teamMemberItemMatch[1] ?? "");
    const memberId = decodeURIComponent(teamMemberItemMatch[2] ?? "");
    const teams = await loadTeamsForEmail(deps.db, account.email);
    const team = teams.find((t) => t.slug === teamSlug);
    if (!team) {
      return jsonWithCors(request, deps.baseDomain, { error: "Team not found." }, 404);
    }

    const callerRole = await resolveCallerRole(deps.db, team, account.email);
    if (callerRole !== "owner" && callerRole !== "admin") {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Only team owners and admins can manage members." },
        403,
      );
    }

    const target = await deps.db
      .prepare("SELECT * FROM members WHERE id = ? AND org_id = ? LIMIT 1")
      .bind(memberId, team.id)
      .first<MemberDbRow>();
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

    if (request.method === "DELETE") {
      await deps.db.prepare("DELETE FROM members WHERE id = ?").bind(target.id).run();
      return jsonWithCors(request, deps.baseDomain, {
        ok: true,
        deleted: true,
        memberId: target.id,
      });
    }

    const parsed = await parseJson(request, UpdateTeamMemberPayload);
    if (!parsed.ok) return jsonWithCors(request, deps.baseDomain, { error: parsed.error }, 400);
    await deps.db
      .prepare("UPDATE members SET role = ? WHERE id = ?")
      .bind(parsed.data.role, target.id)
      .run();
    return jsonWithCors(request, deps.baseDomain, {
      ok: true,
      memberId: target.id,
      role: parsed.data.role,
    });
  }

  const teamServerMatch = /^\/api\/teams\/([^/]+)\/servers$/.exec(pathname);
  if (teamServerMatch && request.method === "POST") {
    const account = await resolveAuthenticatedAccount(request, deps.db, deps.stage);
    if (!account) {
      return jsonWithCors(request, deps.baseDomain, { error: "Sign in required." }, 401);
    }

    const teamSlug = decodeURIComponent(teamServerMatch[1] ?? "");
    const teams = await loadTeamsForEmail(deps.db, account.email);
    const team = teams.find((t) => t.slug === teamSlug);
    if (!team) {
      return jsonWithCors(request, deps.baseDomain, { error: "Team not found." }, 404);
    }

    const callerRole = await resolveCallerRole(deps.db, team, account.email);
    const isTeamAdmin = callerRole === "owner" || callerRole === "admin";
    if (!isTeamAdmin && !team.members_can_provision) {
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
      const check = validateHandle(item.handle);
      if (!check.ok) {
        return jsonWithCors(request, deps.baseDomain, { error: check.reason }, 400);
      }
      if (seenHandles.has(check.handle)) {
        return jsonWithCors(
          request,
          deps.baseDomain,
          { error: `Duplicate server address: ${check.handle}.${deps.baseDomain}.` },
          400,
        );
      }
      seenHandles.add(check.handle);

      const [existingInstance, existingRoute] = await Promise.all([
        deps.db
          .prepare("SELECT handle FROM instances WHERE handle = ? AND status != 'deleted'")
          .bind(check.handle)
          .first(),
        deps.kv.get(routeKeyForHandle(check.handle)),
      ]);
      if (existingInstance || existingRoute) {
        return jsonWithCors(
          request,
          deps.baseDomain,
          { error: `${check.handle}.${deps.baseDomain} is already taken.` },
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

      validatedItems.push({
        handle: check.handle,
        displayName: item.displayName?.trim() || check.handle,
        ownerEmail: targetOwnerEmail,
      });
    }

    const promoCode = parsed.data.promoCode?.trim().toUpperCase() || null;
    let isComped = false;
    if (promoCode) {
      const promo = await deps.db
        .prepare("SELECT * FROM promo_codes WHERE code = ?")
        .bind(promoCode)
        .first<{
          readonly code: string;
          readonly percent_off: number;
          readonly max_redemptions: number | null;
          readonly redeemed_count: number;
          readonly expires_at: string | null;
        }>();
      if (!promo) {
        return jsonWithCors(request, deps.baseDomain, { error: "Invalid invite code." }, 400);
      }
      if (promo.expires_at && Date.parse(promo.expires_at) < Date.now()) {
        return jsonWithCors(request, deps.baseDomain, { error: "Invite code expired." }, 400);
      }
      if (
        promo.max_redemptions !== null &&
        promo.redeemed_count + validatedItems.length > promo.max_redemptions
      ) {
        const remaining = Math.max(0, promo.max_redemptions - promo.redeemed_count);
        return jsonWithCors(
          request,
          deps.baseDomain,
          {
            error:
              remaining === 0
                ? "Invite code has reached its redemption limit."
                : `Invite code only has ${remaining} ${remaining === 1 ? "use" : "uses"} left.`,
          },
          400,
        );
      }
      if (promo.percent_off >= 100) {
        const updated = await deps.db
          .prepare(
            "UPDATE promo_codes SET redeemed_count = redeemed_count + ? WHERE code = ? AND (max_redemptions IS NULL OR redeemed_count + ? <= max_redemptions)",
          )
          .bind(validatedItems.length, promo.code, validatedItems.length)
          .run();
        if ((updated.meta?.changes ?? 0) === 0) {
          return jsonWithCors(
            request,
            deps.baseDomain,
            { error: "Invite code does not have enough remaining redemptions." },
            409,
          );
        }
        isComped = true;
      }
    }

    const canProrateExistingSub = Boolean(
      !isComped &&
      deps.stripeApiKey &&
      team.stripe_subscription_id &&
      parsed.data.confirmProration !== false,
    );

    if (!isComped && !deps.stripeApiKey) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        {
          error:
            "Payment is required before spinning up a server. Enter a valid invite code during private beta, or use Stripe Checkout once live billing is enabled.",
        },
        403,
      );
    }

    const now = new Date().toISOString();
    const isImmediate = isComped || canProrateExistingSub;
    const initialStatus = isImmediate ? "creating_sprite" : "awaiting_payment";
    const returnOrigin = parsed.data.returnOrigin?.trim() || `https://${deps.baseDomain}`;

    let proration: Awaited<ReturnType<typeof syncTeamStripeQuantity>> | undefined;
    if (canProrateExistingSub) {
      const countRow = await deps.db
        .prepare("SELECT COUNT(*) AS total FROM instances WHERE org_id = ? AND status != 'deleted'")
        .bind(team.id)
        .first<{ readonly total: number }>();
      const nextQuantity = (countRow?.total ?? 0) + validatedItems.length;
      try {
        proration = await syncTeamStripeQuantity({
          stripeApiKey: deps.stripeApiKey,
          stripeSubscriptionId: team.stripe_subscription_id,
          nextQuantity,
        });
      } catch (err) {
        return jsonWithCors(
          request,
          deps.baseDomain,
          { error: err instanceof Error ? err.message : "Stripe payment update failed." },
          502,
        );
      }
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

    for (const item of validatedItems) {
      const id = crypto.randomUUID();
      const accessToken = crypto.randomUUID().replaceAll("-", "");
      const onboardingUrl = `${returnOrigin}/onboarding?id=${encodeURIComponent(id)}&token=${encodeURIComponent(accessToken)}`;
      const publicUrl = `https://${item.handle}.${deps.baseDomain}`;
      const shouldInvite = parsed.data.sendInvite === true || item.ownerEmail !== account.email;

      if (isImmediate && item.ownerEmail !== account.email) {
        await ensureAccountForEmail(deps.db, item.ownerEmail);
        await deps.db
          .prepare(
            `INSERT OR IGNORE INTO members (id, org_id, email, role, created_at)
             VALUES (?, ?, ?, 'member', ?)`,
          )
          .bind(crypto.randomUUID(), team.id, item.ownerEmail, now)
          .run();
      }

      await deps.db
        .prepare(
          `INSERT INTO onboarding_sessions
            (id, access_token, handle, display_name, owner_email, org_slug, plan, promo_code, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'business', ?, ?, ?, ?)`,
        )
        .bind(
          id,
          accessToken,
          item.handle,
          item.displayName,
          item.ownerEmail,
          team.slug,
          promoCode,
          initialStatus,
          now,
          now,
        )
        .run();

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

    if (isImmediate) {
      const transport = getEmailTransport(deps);
      const emailReady = isEmailTransportConfigured(transport);
      const runBatch = Promise.all(
        createdSessions.map(async (sess) => {
          const finished = await runFullProvisioning(sess.id, deps);
          if (sess.shouldInvite && emailReady && finished.status === "ready") {
            try {
              const delivered = await sendTeammateOnboardingEmail({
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
              const detail = err instanceof Error ? err.message : String(err);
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
        deps.scheduleBackground(runBatch);
      } else {
        await runBatch;
      }

      const teammateShares = createdSessions.filter((s) => s.shareText);
      const combinedShareText =
        teammateShares.length === 1
          ? teammateShares[0]!.shareText
          : teammateShares.length > 1
            ? teammateShares.map((s) => `${s.ownerEmail}\n${s.shareText}`).join("\n\n---\n\n")
            : undefined;

      return jsonWithCors(
        request,
        deps.baseDomain,
        {
          mode: canProrateExistingSub ? "prorated" : "comp",
          count: createdSessions.length,
          onboardingId: first.id,
          accessToken: first.accessToken,
          onboardingUrl: first.onboardingUrl,
          assigneeEmail: first.ownerEmail,
          inviteEmailQueued: Boolean(teammateShares.length > 0 && emailReady),
          servers: createdSessions,
          ...(proration ? { proration } : {}),
          ...(combinedShareText ? { shareText: combinedShareText } : {}),
        },
        201,
      );
    }

    const returnToDashboard =
      createdSessions.length > 1 || createdSessions.some((s) => s.ownerEmail !== account.email);
    const checkout = await createStripeCheckoutSession({
      stripeApiKey: deps.stripeApiKey!,
      stripePriceId: deps.stripePriceId,
      onboardingId: first.id,
      accessToken: first.accessToken,
      handle: first.handle,
      orgSlug: team.slug,
      ownerEmail: account.email,
      returnOrigin,
      quantity: createdSessions.length,
      customerId: team.stripe_customer_id,
      ...(returnToDashboard
        ? {
            successUrl: `${returnOrigin}/dashboard?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
            cancelUrl: `${returnOrigin}/dashboard?canceled=1`,
          }
        : {
            cancelUrl: `${returnOrigin}/dashboard?canceled=1`,
          }),
    });

    const stamp = new Date().toISOString();
    for (const sess of createdSessions) {
      await deps.db
        .prepare(
          "UPDATE onboarding_sessions SET stripe_session_id = ?, updated_at = ? WHERE id = ?",
        )
        .bind(checkout.sessionId, stamp, sess.id)
        .run();
    }

    return jsonWithCors(
      request,
      deps.baseDomain,
      {
        mode: "checkout",
        count: createdSessions.length,
        onboardingId: first.id,
        checkoutUrl: checkout.checkoutUrl,
      },
      201,
    );
  }

  const serverActionMatch = /^\/api\/servers\/([^/]+)\/actions$/.exec(pathname);
  if (serverActionMatch && request.method === "POST") {
    const account = await resolveAuthenticatedAccount(request, deps.db, deps.stage);
    if (!account) {
      return jsonWithCors(request, deps.baseDomain, { error: "Sign in required." }, 401);
    }

    const handle = normalizeHandle(decodeURIComponent(serverActionMatch[1] ?? ""));
    const instance = await canAccessInstance(deps.db, account.email, handle);
    if (!instance) {
      return jsonWithCors(request, deps.baseDomain, { error: "Server not found." }, 404);
    }

    const parsed = await parseJson(request, ServerActionPayload);
    if (!parsed.ok) return jsonWithCors(request, deps.baseDomain, { error: parsed.error }, 400);

    const startedAt = Date.now();
    const getSprites = () =>
      instance.provider === "fly-sprite" && deps.flyApiToken
        ? new WorkerSpritesClient(deps.flyApiToken, deps.flyOrg)
        : getActiveSpritesClient(deps);

    try {
      if (parsed.data.action === "pair") {
        const sprites = getSprites();
        const execRes = await sprites.exec({
          name: instance.sprite_name,
          cmd: [
            "bash",
            "-c",
            `export HOME=/home/sprite PATH="$HOME/.local/bin:$PATH"; t3 auth pairing create --base-url ${shellQuote(instance.public_url)} --ttl 30m --label ${shellQuote("turbostart dashboard")} --json`,
          ],
        });
        if (execRes.exitCode !== 0) {
          throw new Error(
            `Pairing create failed (${execRes.exitCode}): ${(execRes.stderr || execRes.stdout).slice(0, 200)}`,
          );
        }
        const data = JSON.parse(execRes.stdout.trim()) as {
          readonly credential?: string;
          readonly pairUrl?: string;
          readonly expiresAt?: string;
        };
        if (!data.credential || !data.expiresAt) {
          throw new Error("Unexpected pairing output from T3 Code.");
        }
        const pairUrl = data.pairUrl ?? buildDirectPairUrl(instance.public_url, data.credential);
        const mobileAppLink = buildMobileAppPairLink(pairUrl);
        return jsonWithCors(request, deps.baseDomain, {
          ok: true,
          message: "Minted a fresh 30-minute pairing link.",
          latencyMs: Date.now() - startedAt,
          pairing: { pairUrl, mobileAppLink, expiresAt: data.expiresAt },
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
            `curl -fsS --max-time 3 http://127.0.0.1:${T3_SERVICE_PORT}${T3_HEALTH_PATH} >/dev/null && echo ok`,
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
        const sprites = getSprites();
        const updateRes = await sprites.exec({
          name: instance.sprite_name,
          cmd: [
            "bash",
            "-c",
            'export HOME=/home/sprite PATH="$HOME/.local/bin:$PATH"; t3 update --yes && t3 --version',
          ],
        });
        if (updateRes.exitCode !== 0) {
          throw new Error(
            `t3 update failed: ${(updateRes.stderr || updateRes.stdout).slice(0, 240)}`,
          );
        }
        await sprites.restartService(instance.sprite_name, T3_SERVICE_NAME);
        const version = updateRes.stdout.trim().split("\n").at(-1) ?? instance.t3_version ?? "t3";
        await deps.db
          .prepare("UPDATE instances SET t3_version = ?, updated_at = ? WHERE id = ?")
          .bind(version, new Date().toISOString(), instance.id)
          .run();
        return jsonWithCors(request, deps.baseDomain, {
          ok: true,
          message: `Updated to ${version}.`,
          latencyMs: Date.now() - startedAt,
          t3Version: version,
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
          .prepare("UPDATE instances SET status = 'running', updated_at = ? WHERE id = ?")
          .bind(new Date().toISOString(), instance.id)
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
          .prepare("UPDATE instances SET status = 'sleeping', updated_at = ? WHERE id = ?")
          .bind(new Date().toISOString(), instance.id)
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
            .prepare(
              `INSERT OR IGNORE INTO members (id, org_id, email, role, created_at)
               VALUES (?, ?, ?, 'member', ?)`,
            )
            .bind(crypto.randomUUID(), instance.org_id, recipientEmail, nowIso)
            .run();
        }

        let transferred = false;
        if (
          parsed.data.transferOwnership &&
          rawRecipient &&
          recipientEmail !== instance.owner_email
        ) {
          const teamForServer = await deps.db
            .prepare(
              `SELECT id, slug, name, kind, owner_email, stripe_customer_id, stripe_subscription_id, subscription_status, members_can_provision, created_at
               FROM organizations WHERE id = ?`,
            )
            .bind(instance.org_id)
            .first<TeamRow>();
          const callerRole = teamForServer
            ? await resolveCallerRole(deps.db, teamForServer, account.email)
            : "member";
          if (
            callerRole === "owner" ||
            callerRole === "admin" ||
            normalizeEmail(instance.owner_email) === account.email
          ) {
            await deps.db
              .prepare("UPDATE instances SET owner_email = ?, updated_at = ? WHERE id = ?")
              .bind(recipientEmail, nowIso, instance.id)
              .run();
            transferred = true;
          }
        }

        const teamRow = await deps.db
          .prepare("SELECT name FROM organizations WHERE id = ?")
          .bind(instance.org_id)
          .first<{ readonly name: string }>();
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
            const delivered = await sendTeammateOnboardingEmail({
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
            emailError = err instanceof Error ? err.message : "Could not send invite email.";
            await recordEmailTelemetry(
              deps.db,
              instance.handle,
              false,
              `Invite email failed for ${recipientEmail}: ${emailError}`,
            );
          }
        }

        return jsonWithCors(request, deps.baseDomain, {
          ok: true,
          message: emailed
            ? `${transferred ? "Assigned server and emailed" : "Emailed"} sign-in link to ${recipientEmail}.`
            : emailError
              ? `${transferred ? `Assigned server to ${recipientEmail}, but email failed` : "Email failed"}: ${emailError}`
              : `${transferred ? `Assigned server to ${recipientEmail} and prepared` : "Prepared"} sign-in link.`,
          latencyMs: Date.now() - startedAt,
          invite: {
            recipientEmail,
            emailed,
            ...(messageId ? { messageId } : {}),
            ...(emailError ? { emailError } : {}),
            transferred,
            connectUrl,
            shareText,
          },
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
        { error: error instanceof Error ? error.message : "Action failed." },
        500,
      );
    }
  }

  const serverItemMatch = /^\/api\/servers\/([^/]+)$/.exec(pathname);
  if (serverItemMatch && request.method === "PATCH") {
    const account = await resolveAuthenticatedAccount(request, deps.db, deps.stage);
    if (!account) {
      return jsonWithCors(request, deps.baseDomain, { error: "Sign in required." }, 401);
    }

    const handle = normalizeHandle(decodeURIComponent(serverItemMatch[1] ?? ""));
    const target = await canDeleteInstance(deps.db, account.email, handle);
    if (!target) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Server not found or you do not have permission to reassign it." },
        404,
      );
    }

    const parsed = await parseJson(request, UpdateServerPayload);
    if (!parsed.ok) return jsonWithCors(request, deps.baseDomain, { error: parsed.error }, 400);

    const nextOwner = normalizeEmail(parsed.data.ownerEmail);
    if (!nextOwner.includes("@") || !nextOwner.includes(".")) {
      return jsonWithCors(request, deps.baseDomain, { error: "Enter a valid email address." }, 400);
    }

    const now = new Date().toISOString();
    await ensureAccountForEmail(deps.db, nextOwner);
    await deps.db
      .prepare(
        "INSERT OR IGNORE INTO members (id, org_id, email, role, created_at) VALUES (?, ?, ?, 'member', ?)",
      )
      .bind(crypto.randomUUID(), target.team.id, nextOwner, now)
      .run();
    await deps.db
      .prepare("UPDATE instances SET owner_email = ?, updated_at = ? WHERE id = ?")
      .bind(nextOwner, now, target.instance.id)
      .run();

    return jsonWithCors(request, deps.baseDomain, {
      ok: true,
      handle: target.instance.handle,
      ownerEmail: nextOwner,
    });
  }

  const serverDeleteMatch = /^\/api\/servers\/([^/]+)$/.exec(pathname);
  if (serverDeleteMatch && request.method === "DELETE") {
    const account = await resolveAuthenticatedAccount(request, deps.db, deps.stage);
    if (!account) {
      return jsonWithCors(request, deps.baseDomain, { error: "Sign in required." }, 401);
    }

    const handle = normalizeHandle(decodeURIComponent(serverDeleteMatch[1] ?? ""));
    const target = await canDeleteInstance(deps.db, account.email, handle);
    if (!target) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Server not found or you do not have permission to spin it down." },
        404,
      );
    }

    const { instance, team } = target;
    if (deps.sprites2ApiToken || deps.flyApiToken) {
      const sprites =
        instance.provider === "fly-sprite" && deps.flyApiToken
          ? new WorkerSpritesClient(deps.flyApiToken, deps.flyOrg)
          : getActiveSpritesClient(deps);
      try {
        await sprites.deleteSprite(instance.sprite_name);
      } catch (err) {
        return jsonWithCors(
          request,
          deps.baseDomain,
          { error: err instanceof Error ? err.message : "Could not delete Fly Sprite." },
          502,
        );
      }
    }

    const now = new Date().toISOString();
    await deps.kv.delete(routeKeyForHandle(instance.handle));
    await deps.db.prepare("DELETE FROM instances WHERE id = ?").bind(instance.id).run();
    await deps.db
      .prepare("DELETE FROM onboarding_sessions WHERE handle = ?")
      .bind(instance.handle)
      .run();
    await deps.db
      .prepare(
        `INSERT INTO health_events (id, instance_handle, event_type, status_code, latency_ms, detail, created_at)
         VALUES (?, ?, 'teardown', 200, 0, ?, ?)`,
      )
      .bind(crypto.randomUUID(), instance.handle, `Spun down by ${account.email}`, now)
      .run();

    const remainingRow = await deps.db
      .prepare("SELECT COUNT(*) AS total FROM instances WHERE org_id = ? AND status != 'deleted'")
      .bind(team.id)
      .first<{ readonly total: number }>();
    const remainingCount = remainingRow?.total ?? 0;

    let proration: Awaited<ReturnType<typeof syncTeamStripeQuantity>>;
    try {
      proration = await syncTeamStripeQuantity({
        stripeApiKey: deps.stripeApiKey,
        stripeSubscriptionId: team.stripe_subscription_id,
        nextQuantity: remainingCount,
      });
      if (proration.action === "canceled") {
        await deps.db
          .prepare(
            "UPDATE organizations SET subscription_status = 'canceled', stripe_subscription_id = NULL, updated_at = ? WHERE id = ?",
          )
          .bind(now, team.id)
          .run();
      }
    } catch (err) {
      proration = {
        action: "skipped",
        quantity: remainingCount,
        detail:
          err instanceof Error
            ? `Server deleted, but Stripe proration failed: ${err.message}`
            : "Server deleted, but Stripe proration failed.",
      };
    }

    return jsonWithCors(request, deps.baseDomain, {
      ok: true,
      deleted: true,
      handle: instance.handle,
      remainingServers: remainingCount,
      proration,
    });
  }

  if (pathname === "/api/billing/checkout-complete" && request.method === "POST") {
    const account = await resolveAuthenticatedAccount(request, deps.db, deps.stage);
    if (!account) {
      return jsonWithCors(request, deps.baseDomain, { error: "Sign in required." }, 401);
    }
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

    const checkoutInfo = await inspectStripeCheckoutSession(
      deps.stripeApiKey,
      parsed.data.sessionId,
    );
    if (!checkoutInfo.paid) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Stripe payment has not completed yet." },
        402,
      );
    }

    const sessionsResult = await deps.db
      .prepare(
        "SELECT * FROM onboarding_sessions WHERE stripe_session_id = ? ORDER BY created_at ASC",
      )
      .bind(parsed.data.sessionId)
      .all<OnboardingSessionRow>();
    const sessions = sessionsResult.results ?? [];
    if (sessions.length === 0) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "No pending servers found for this checkout session." },
        404,
      );
    }

    const orgSlug = sessions[0]!.org_slug;
    const teams = await loadTeamsForEmail(deps.db, account.email);
    const team = teams.find((t) => t.slug === orgSlug);
    if (!team) {
      return jsonWithCors(request, deps.baseDomain, { error: "Team access denied." }, 403);
    }

    const now = new Date().toISOString();
    await deps.db
      .prepare(
        `UPDATE organizations
         SET subscription_status = 'active',
             stripe_customer_id = COALESCE(?, stripe_customer_id),
             stripe_subscription_id = COALESCE(?, stripe_subscription_id),
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(checkoutInfo.customerId, checkoutInfo.subscriptionId, now, team.id)
      .run();

    const transport = getEmailTransport(deps);
    const emailReady = isEmailTransportConfigured(transport);

    const launched: OnboardingSessionRow[] = [];
    for (const sess of sessions) {
      if (normalizeEmail(sess.owner_email) !== account.email) {
        await ensureAccountForEmail(deps.db, sess.owner_email);
        await deps.db
          .prepare(
            "INSERT OR IGNORE INTO members (id, org_id, email, role, created_at) VALUES (?, ?, ?, 'member', ?)",
          )
          .bind(crypto.randomUUID(), team.id, normalizeEmail(sess.owner_email), now)
          .run();
      }

      const claimed = await deps.db
        .prepare(
          "UPDATE onboarding_sessions SET status = 'creating_sprite', updated_at = ? WHERE id = ? AND status = 'awaiting_payment'",
        )
        .bind(now, sess.id)
        .run();
      if ((claimed.meta?.changes ?? 0) > 0) {
        launched.push(sess);
      }
    }

    if (launched.length > 0 && (deps.sprites2ApiToken || deps.flyApiToken)) {
      const runBatch = Promise.all(
        launched.map(async (sess) => {
          const finished = await runFullProvisioning(sess.id, deps);
          const targetEmail = normalizeEmail(sess.owner_email);
          if (targetEmail !== account.email && emailReady && finished.status === "ready") {
            const publicUrl = `https://${sess.handle}.${deps.baseDomain}`;
            try {
              const delivered = await sendTeammateOnboardingEmail({
                transport,
                toEmail: targetEmail,
                invitedByEmail: account.email,
                teamName: team.name,
                handle: sess.handle,
                publicUrl,
                baseDomain: deps.baseDomain,
                appHost,
              });
              await recordEmailTelemetry(
                deps.db,
                sess.handle,
                true,
                `Invite email sent to ${targetEmail}${delivered.messageId ? ` (${delivered.messageId})` : ""}`,
              );
            } catch (err) {
              const detail = err instanceof Error ? err.message : String(err);
              await recordEmailTelemetry(
                deps.db,
                sess.handle,
                false,
                `Invite email failed for ${targetEmail}: ${detail}`,
              );
            }
          }
        }),
      );
      if (deps.scheduleBackground) {
        deps.scheduleBackground(runBatch);
      } else {
        await runBatch;
      }
    }

    return jsonWithCors(request, deps.baseDomain, {
      ok: true,
      count: sessions.length,
      handles: sessions.map((s) => s.handle),
      teamSlug: team.slug,
    });
  }

  if (pathname === "/api/billing/portal" && request.method === "POST") {
    const account = await resolveAuthenticatedAccount(request, deps.db, deps.stage);
    if (!account) {
      return jsonWithCors(request, deps.baseDomain, { error: "Sign in required." }, 401);
    }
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

    const teams = await loadTeamsForEmail(deps.db, account.email);
    const team = teams.find((t) => t.slug === parsed.data.teamSlug);
    if (!team) {
      return jsonWithCors(request, deps.baseDomain, { error: "Team not found." }, 404);
    }
    if (!team.stripe_customer_id) {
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
      body: new URLSearchParams({
        customer: team.stripe_customer_id,
        return_url: parsed.data.returnUrl,
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: `Could not open Stripe billing portal (${res.status}): ${text.slice(0, 160)}` },
        502,
      );
    }
    const data = (await res.json()) as { readonly url?: string };
    if (!data.url) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Stripe did not return a billing portal URL." },
        502,
      );
    }
    return jsonWithCors(request, deps.baseDomain, { url: data.url });
  }

  return null;
}
