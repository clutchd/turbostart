import type * as cf from "@cloudflare/workers-types";
import { normalizeHandle, routeKeyForHandle, validateHandle } from "@turbostart/core";
import * as Schema from "effect/Schema";
import {
  buildClearSessionCookie,
  buildSessionCookie,
  buildTeammateShareMessage,
  createLoginCodeRecord,
  ensureAccountForEmail,
  normalizeEmail,
  resolveAuthenticatedAccount,
  revokeAccountSession,
  sendLoginCodeEmail,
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
  runFullProvisioning,
} from "./onboarding.ts";
import { WorkerSpritesClient } from "./sprites-worker.ts";
import { Sprites2Client, collectSpriteLiveMetrics } from "./sprites2-worker.ts";
import { syncTeamStripeQuantity } from "./stripe-billing.ts";

export interface DashboardDeps extends OnboardingDeps {
  readonly resendApiKey?: string;
  readonly stage: string;
  readonly scheduleBackground?: (task: Promise<unknown>) => void;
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
});

const CreateTeamServerPayload = Schema.Struct({
  handle: Schema.String,
  displayName: Schema.optional(Schema.String),
  assigneeEmail: Schema.optional(Schema.String),
  promoCode: Schema.optional(Schema.String),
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
      `SELECT DISTINCT o.id, o.slug, o.name, o.kind, o.owner_email, o.stripe_customer_id, o.stripe_subscription_id, o.subscription_status, o.created_at
       FROM organizations o
       LEFT JOIN members m ON m.org_id = o.id
       WHERE lower(o.owner_email) = ? OR lower(m.email) = ?
       ORDER BY o.created_at ASC`,
    )
    .bind(normalized, normalized)
    .all<TeamRow>();
  return rows.results ?? [];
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
      `SELECT id, slug, name, kind, owner_email, stripe_customer_id, stripe_subscription_id, subscription_status, created_at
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

  // --- Passwordless Email Sign-In ---
  if (pathname === "/api/auth/me" && request.method === "GET") {
    const account = await resolveAuthenticatedAccount(request, deps.db);
    return jsonWithCors(request, deps.baseDomain, {
      account: account ? { id: account.id, email: account.email } : null,
      emailDeliveryConfigured: Boolean(deps.resendApiKey?.trim()),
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

    if (!deps.resendApiKey || deps.resendApiKey.trim().length === 0) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        {
          error:
            "Email delivery is not configured on this environment yet. Use `bun run turbostart auth code` or configure RESEND_API_KEY.",
        },
        503,
      );
    }

    try {
      await sendLoginCodeEmail({
        resendApiKey: deps.resendApiKey,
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
      "set-cookie": buildSessionCookie(request, result.token, deps.baseDomain),
    });
  }

  if (pathname === "/api/auth/logout" && request.method === "POST") {
    await revokeAccountSession(request, deps.db);
    return jsonWithCors(request, deps.baseDomain, { ok: true }, 200, {
      "set-cookie": buildClearSessionCookie(request, deps.baseDomain),
    });
  }

  // --- Authenticated Dashboard, Teams, Servers, Metrics & Billing ---
  if (pathname === "/api/dashboard" && request.method === "GET") {
    const account = await resolveAuthenticatedAccount(request, deps.db);
    if (!account) {
      return jsonWithCors(request, deps.baseDomain, { error: "Sign in required." }, 401);
    }

    await ensureDefaultTeam(deps.db, account.email);
    const teams = await loadTeamsForEmail(deps.db, account.email);

    const hydratedTeams = await Promise.all(
      teams.map(async (team) => {
        const [instances, pendingForTeam] = await Promise.all([
          deps.db
            .prepare(
              "SELECT * FROM instances WHERE org_id = ? AND status != 'deleted' ORDER BY created_at DESC",
            )
            .bind(team.id)
            .all<InstanceDbRow>(),
          deps.db
            .prepare(
              `SELECT * FROM onboarding_sessions
               WHERE org_slug = ? AND status != 'ready'
               ORDER BY created_at DESC LIMIT 20`,
            )
            .bind(team.slug)
            .all<OnboardingSessionRow>(),
        ]);

        const instanceHandles = new Set((instances.results ?? []).map((i) => i.handle));
        const teamPending = (pendingForTeam.results ?? []).filter(
          (s) => !instanceHandles.has(s.handle),
        );

        return {
          id: team.id,
          slug: team.slug,
          name: team.name,
          subscriptionStatus: team.subscription_status,
          hasStripeCustomer: Boolean(team.stripe_customer_id),
          hasStripeSubscription: Boolean(team.stripe_subscription_id),
          servers: [
            ...(instances.results ?? []).map((inst) => ({
              id: inst.id,
              handle: inst.handle,
              displayName: inst.display_name,
              ownerEmail: inst.owner_email,
              publicUrl: inst.public_url,
              spriteName: inst.sprite_name,
              status: inst.status,
              t3Version: inst.t3_version,
              baselineCheckpointId: inst.last_checkpoint_id,
              createdAt: inst.created_at,
            })),
            ...teamPending.map((sess) => ({
              id: sess.id,
              handle: sess.handle,
              displayName: sess.display_name,
              ownerEmail: sess.owner_email,
              publicUrl: `https://${sess.handle}.${deps.baseDomain}`,
              spriteName: sess.sprite_name,
              status: sess.status === "failed" ? "error" : "provisioning",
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
      emailDeliveryConfigured: Boolean(deps.resendApiKey?.trim()),
      spritesBackend: deps.sprites2ApiToken ? "sprites2" : "sprites1",
      teams: hydratedTeams,
    });
  }

  if (pathname === "/api/teams" && request.method === "POST") {
    const account = await resolveAuthenticatedAccount(request, deps.db);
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
    await deps.db
      .prepare(
        `INSERT INTO organizations
          (id, slug, name, kind, owner_email, subscription_status, max_instances, default_machine_tier, created_at, updated_at)
         VALUES (?, ?, ?, 'business', ?, 'active', NULL, 'starter', ?, ?)`,
      )
      .bind(id, finalSlug, name, account.email, now, now)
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
          subscriptionStatus: "active",
          hasStripeCustomer: false,
          hasStripeSubscription: false,
          servers: [],
        },
      },
      201,
    );
  }

  const teamServerMatch = /^\/api\/teams\/([^/]+)\/servers$/.exec(pathname);
  if (teamServerMatch && request.method === "POST") {
    const account = await resolveAuthenticatedAccount(request, deps.db);
    if (!account) {
      return jsonWithCors(request, deps.baseDomain, { error: "Sign in required." }, 401);
    }

    const teamSlug = decodeURIComponent(teamServerMatch[1] ?? "");
    const teams = await loadTeamsForEmail(deps.db, account.email);
    const team = teams.find((t) => t.slug === teamSlug);
    if (!team) {
      return jsonWithCors(request, deps.baseDomain, { error: "Team not found." }, 404);
    }

    const parsed = await parseJson(request, CreateTeamServerPayload);
    if (!parsed.ok) return jsonWithCors(request, deps.baseDomain, { error: parsed.error }, 400);

    const check = validateHandle(parsed.data.handle);
    if (!check.ok) {
      return jsonWithCors(request, deps.baseDomain, { error: check.reason }, 400);
    }

    const existingInstance = await deps.db
      .prepare("SELECT handle FROM instances WHERE handle = ? AND status != 'deleted'")
      .bind(check.handle)
      .first();
    if (existingInstance) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: `${check.handle}.${deps.baseDomain} is already taken.` },
        409,
      );
    }

    const rawAssignee = parsed.data.assigneeEmail?.trim();
    const targetOwnerEmail = rawAssignee ? normalizeEmail(rawAssignee) : account.email;
    if (rawAssignee && (!targetOwnerEmail.includes("@") || !targetOwnerEmail.includes("."))) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Enter a valid teammate email address." },
        400,
      );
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
      if (promo.max_redemptions !== null && promo.redeemed_count >= promo.max_redemptions) {
        return jsonWithCors(
          request,
          deps.baseDomain,
          { error: "Invite code has reached its redemption limit." },
          400,
        );
      }
      if (promo.percent_off >= 100) {
        const updated = await deps.db
          .prepare(
            "UPDATE promo_codes SET redeemed_count = redeemed_count + 1 WHERE code = ? AND (max_redemptions IS NULL OR redeemed_count < max_redemptions)",
          )
          .bind(promo.code)
          .run();
        if ((updated.meta?.changes ?? 0) === 0) {
          return jsonWithCors(
            request,
            deps.baseDomain,
            { error: "Invite code was already redeemed." },
            409,
          );
        }
        isComped = true;
      }
    }

    const canProrateExistingSub = Boolean(
      !isComped && deps.stripeApiKey && team.stripe_subscription_id,
    );

    if (!isComped && !deps.stripeApiKey) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "Enter an invite code to spin up a new server during private beta." },
        403,
      );
    }

    const id = crypto.randomUUID();
    const accessToken = crypto.randomUUID().replaceAll("-", "");
    const now = new Date().toISOString();
    const displayName = parsed.data.displayName?.trim() || check.handle;
    const isImmediate = isComped || canProrateExistingSub;
    const initialStatus = isImmediate ? "creating_sprite" : "awaiting_payment";

    if (targetOwnerEmail !== account.email) {
      await ensureAccountForEmail(deps.db, targetOwnerEmail);
      await deps.db
        .prepare(
          `INSERT OR IGNORE INTO members (id, org_id, email, role, created_at)
           VALUES (?, ?, ?, 'member', ?)`,
        )
        .bind(crypto.randomUUID(), team.id, targetOwnerEmail, now)
        .run();
    }

    let proration: Awaited<ReturnType<typeof syncTeamStripeQuantity>> | undefined;
    if (canProrateExistingSub) {
      const countRow = await deps.db
        .prepare("SELECT COUNT(*) AS total FROM instances WHERE org_id = ? AND status != 'deleted'")
        .bind(team.id)
        .first<{ readonly total: number }>();
      const nextQuantity = (countRow?.total ?? 0) + 1;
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
          { error: err instanceof Error ? err.message : "Stripe proration failed." },
          502,
        );
      }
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
        check.handle,
        displayName,
        targetOwnerEmail,
        team.slug,
        promoCode,
        initialStatus,
        now,
        now,
      )
      .run();

    const returnOrigin = parsed.data.returnOrigin?.trim() || `https://${deps.baseDomain}`;
    const onboardingUrl = `${returnOrigin}/onboarding?id=${encodeURIComponent(id)}&token=${encodeURIComponent(accessToken)}`;
    const publicUrl = `https://${check.handle}.${deps.baseDomain}`;

    if (isImmediate) {
      const runAndNotify = async () => {
        const finished = await runFullProvisioning(id, deps);
        if (
          targetOwnerEmail !== account.email &&
          deps.resendApiKey?.trim() &&
          finished.status === "ready"
        ) {
          await sendTeammateOnboardingEmail({
            resendApiKey: deps.resendApiKey,
            toEmail: targetOwnerEmail,
            invitedByEmail: account.email,
            teamName: team.name,
            handle: check.handle,
            publicUrl,
            pairUrl: finished.pair_url ?? undefined,
            setupUrl: onboardingUrl,
            baseDomain: deps.baseDomain,
          }).catch(() => undefined);
        }
      };

      if (deps.scheduleBackground) {
        deps.scheduleBackground(runAndNotify());
      } else {
        await runAndNotify();
      }

      const shareText =
        targetOwnerEmail !== account.email
          ? buildTeammateShareMessage({
              teamName: team.name,
              publicUrl,
              setupUrl: onboardingUrl,
              baseDomain: deps.baseDomain,
            })
          : undefined;

      return jsonWithCors(
        request,
        deps.baseDomain,
        {
          mode: canProrateExistingSub ? "prorated" : "comp",
          onboardingId: id,
          accessToken,
          onboardingUrl,
          assigneeEmail: targetOwnerEmail,
          inviteEmailQueued: Boolean(
            targetOwnerEmail !== account.email && deps.resendApiKey?.trim(),
          ),
          ...(proration ? { proration } : {}),
          ...(shareText ? { shareText } : {}),
        },
        201,
      );
    }

    const checkout = await createStripeCheckoutSession({
      stripeApiKey: deps.stripeApiKey!,
      stripePriceId: deps.stripePriceId,
      onboardingId: id,
      accessToken,
      handle: check.handle,
      orgSlug: team.slug,
      ownerEmail: targetOwnerEmail,
      returnOrigin,
    });

    await deps.db
      .prepare("UPDATE onboarding_sessions SET stripe_session_id = ?, updated_at = ? WHERE id = ?")
      .bind(checkout.sessionId, new Date().toISOString(), id)
      .run();

    return jsonWithCors(
      request,
      deps.baseDomain,
      { mode: "checkout", onboardingId: id, checkoutUrl: checkout.checkoutUrl },
      201,
    );
  }

  const serverActionMatch = /^\/api\/servers\/([^/]+)\/actions$/.exec(pathname);
  if (serverActionMatch && request.method === "POST") {
    const account = await resolveAuthenticatedAccount(request, deps.db);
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
    const sprites =
      instance.provider === "fly-sprite" && deps.flyApiToken
        ? new WorkerSpritesClient(deps.flyApiToken, deps.flyOrg)
        : getActiveSpritesClient(deps);

    try {
      if (parsed.data.action === "pair") {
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
        await sprites.restartService(instance.sprite_name, T3_SERVICE_NAME);
        const latencyMs = Date.now() - startedAt;
        return jsonWithCors(request, deps.baseDomain, {
          ok: true,
          message: `Restarted T3 Code in ${latencyMs} ms.`,
          latencyMs,
        });
      }

      if (parsed.data.action === "update") {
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
          message: "Suspended to $0 compute. Disk is preserved and wakes on next request.",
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

        const execRes = await sprites.exec({
          name: instance.sprite_name,
          cmd: [
            "bash",
            "-c",
            `export HOME=/home/sprite PATH="$HOME/.local/bin:$PATH"; t3 auth pairing create --base-url ${shellQuote(instance.public_url)} --ttl 30m --label ${shellQuote(`turbostart invite (${recipientEmail})`)} --json`,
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

        const teamRow = await deps.db
          .prepare("SELECT name FROM organizations WHERE id = ?")
          .bind(instance.org_id)
          .first<{ readonly name: string }>();
        const teamName = teamRow?.name ?? "turbostart";
        const shareText = buildTeammateShareMessage({
          teamName,
          publicUrl: instance.public_url,
          pairUrl,
          baseDomain: deps.baseDomain,
        });

        let emailed = false;
        if (deps.resendApiKey?.trim()) {
          await sendTeammateOnboardingEmail({
            resendApiKey: deps.resendApiKey,
            toEmail: recipientEmail,
            invitedByEmail: account.email,
            teamName,
            handle: instance.handle,
            publicUrl: instance.public_url,
            pairUrl,
            baseDomain: deps.baseDomain,
          });
          emailed = true;
        }

        return jsonWithCors(request, deps.baseDomain, {
          ok: true,
          message: emailed
            ? `Emailed setup instructions and a 30-minute pair link to ${recipientEmail}.`
            : `Generated a 30-minute invite link for ${recipientEmail}. Copy and send it below.`,
          latencyMs: Date.now() - startedAt,
          pairing: { pairUrl, mobileAppLink, expiresAt: data.expiresAt },
          invite: { recipientEmail, emailed, shareText },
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

  const serverDeleteMatch = /^\/api\/servers\/([^/]+)$/.exec(pathname);
  if (serverDeleteMatch && request.method === "DELETE") {
    const account = await resolveAuthenticatedAccount(request, deps.db);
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

  if (pathname === "/api/billing/portal" && request.method === "POST") {
    const account = await resolveAuthenticatedAccount(request, deps.db);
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
