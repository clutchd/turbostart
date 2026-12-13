import {
  dashboardReturnPath,
  MACHINE_TIERS,
  SOCIAL_PROVIDERS,
  type SocialProvider,
} from "@turbostart/core";
import { WorkOS } from "@workos-inc/node/worker";
import {
  buildSessionCookie,
  countSignupEvent,
  createAccountSession,
  normalizeEmail,
  parseCookieHeader,
  resolveAppHost,
  resolveAuthenticatedAccount,
  sha256Hex,
  type AuthenticatedAccount,
} from "./auth.ts";
import type { DashboardDeps } from "./dashboard-api.ts";
import { accessFor, teamsFor, type TeamRow } from "./team-access.ts";

export interface WorkOSConfig {
  clientId: string;
  apiKey: string;
  enterpriseOrgs: readonly string[];
}

const cookieName = "__Host-turbostart_workos";
const verifierCookie = (verifier: string) =>
  `${cookieName}=${encodeURIComponent(verifier)}; Max-Age=${verifier ? 600 : 0}; Path=/; SameSite=Lax; HttpOnly; Secure`;
const dashboard = (deps: DashboardDeps) =>
  `https://${resolveAppHost(deps.baseDomain, deps.stage)}/dashboard`;
export const callbackUri = (deps: DashboardDeps) =>
  `https://api.${resolveAppHost(deps.baseDomain, deps.stage)}/api/auth/workos/callback`;
const identityClient = (config: WorkOSConfig) =>
  new WorkOS(config.apiKey, {
    clientId: config.clientId,
    fetchFn: ((url, init) =>
      fetch(url, { ...init, signal: AbortSignal.timeout(10000) })) as typeof fetch,
  });

const signInHosts: Record<SocialProvider, string> = {
  Google: "accounts.google.com",
  GitHub: "github.com",
  Apple: "appleid.apple.com",
  Microsoft: "login.microsoftonline.com",
};

// WorkOS returns 404 for unconfigured providers. Only cache provider names, never
// a redirect, cookie or verifier. The probes stop before contacting any provider.
export async function socialProviders(deps: DashboardDeps): Promise<SocialProvider[]> {
  if (!deps.workos) return [];
  const key = "auth:providers:" + deps.workos.clientId;
  const cached = await deps.kv.get<SocialProvider[]>(key, "json").catch(() => null);
  if (Array.isArray(cached)) return SOCIAL_PROVIDERS.filter((name) => cached.includes(name));
  const client = identityClient(deps.workos);
  const checks = await Promise.allSettled(
    SOCIAL_PROVIDERS.map(async (name) => {
      const { url } = await client.userManagement.getAuthorizationUrlWithPKCE({
        provider: `${name}OAuth`,
        redirectUri: callbackUri(deps),
      });
      const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(3000) });
      if (response.status === 404) return false;
      const location = response.headers.get("location");
      if (!location || response.status < 300 || response.status >= 400) throw new Error();
      return new URL(location).origin === "https://" + signInHosts[name];
    }),
  );
  const providers = SOCIAL_PROVIDERS.filter((_, i) => {
    const check = checks[i];
    return check?.status === "fulfilled" && check.value;
  });
  const expirationTtl = checks.some((check) => check.status === "rejected") ? 60 : 600;
  await deps.kv.put(key, JSON.stringify(providers), { expirationTtl }).catch(() => undefined);
  return providers;
}

interface SignInRequest {
  slug?: unknown;
  provider?: unknown;
  next?: unknown;
  signup?: { tier?: unknown; handle?: unknown };
}

function personalReturnPath(input: SignInRequest) {
  const tier = MACHINE_TIERS.find((value) => value === input.signup?.tier);
  const handle = input.signup?.handle;
  if (tier && typeof handle === "string" && /^[a-z0-9]{0,32}$/.test(handle))
    return `/?start=1&tier=${tier}&handle=${handle}`;
  return dashboardReturnPath(input.next) ?? "/dashboard";
}

export function identityInfo(team: TeamRow, deps: DashboardDeps, account: AuthenticatedAccount) {
  return {
    configured: !!deps.workos,
    linked: !!team.workos_org_id,
    verified: !!team.workos_verified_at,
    ssoVerified: !!team.sso_verified_at,
    enterpriseEnabled:
      !!deps.workos &&
      (deps.stage === "staging" ||
        deps.stage === "canary" ||
        deps.workos.enterpriseOrgs.includes(team.id)),
    method: account.workosMethod ?? null,
  };
}

export async function verifiedAccount(request: Request, deps: DashboardDeps) {
  const account = await resolveAuthenticatedAccount(request, deps.db, deps.stage);
  if (!account?.workosOrgId) return account;
  if (!deps.workos || !account.workosUserId) return null;
  try {
    const { data } = await identityClient(deps.workos).userManagement.listOrganizationMemberships({
      userId: account.workosUserId,
      organizationId: account.workosOrgId,
      statuses: ["active"],
    });
    if (
      data.some(
        (m) =>
          m.status === "active" &&
          m.userId === account.workosUserId &&
          m.organizationId === account.workosOrgId,
      )
    )
      return account;
  } catch {
    return null;
  }
  return null;
}

export async function manageIdentity(
  request: Request,
  deps: DashboardDeps,
  team: TeamRow,
  account: AuthenticatedAccount,
) {
  if (account.agent || normalizeEmail(team.owner_email) !== account.email)
    return { status: 403, body: { error: "Only the workspace owner can manage sign-in." } };
  if (!deps.workos)
    return { status: 503, body: { error: "WorkOS is not configured for this environment." } };
  const client = identityClient(deps.workos);
  const payload = (await request.json().catch(() => null)) as { action?: string } | null;
  try {
    if (payload?.action === "connect") {
      if (!team.workos_org_id) {
        const externalId = `turbostart:${deps.stage}:${team.id}`;
        const organization = await client.organizations.createOrganization(
          { name: team.name, externalId },
          { idempotencyKey: externalId },
        );
        if (!organization.id || organization.externalId !== externalId) throw new Error();
        await deps.db
          .prepare("UPDATE organizations SET workos_org_id=? WHERE id=? AND workos_org_id IS NULL")
          .bind(organization.id, team.id)
          .run();
      }
      return { status: 200, body: { ok: true } };
    }
    if (
      team.workos_org_id &&
      (payload?.action === "sso" || payload?.action === "domain_verification")
    ) {
      if (payload.action === "sso" && !identityInfo(team, deps, account).enterpriseEnabled)
        return {
          status: 403,
          body: { error: "Enterprise SSO is not enabled for this workspace." },
        };
      const returnUrl = dashboard(deps) + "?identity=" + encodeURIComponent(team.slug);
      const { link } = await client.adminPortal.generateLink({
        organization: team.workos_org_id,
        intent: payload.action,
        returnUrl,
        successUrl: returnUrl,
      });
      return { status: 200, body: { url: link } };
    }
    return { status: 400, body: { error: "Connect this workspace to WorkOS first." } };
  } catch {
    return {
      status: 502,
      body: {
        error: "WorkOS couldn’t complete setup. Try again or check your organization settings.",
      },
    };
  }
}

// Enroll only an existing teammate who already proved control of the address.
// Never reactivate a membership disabled by the organization's identity administrator.
async function enroll(
  deps: DashboardDeps,
  client: WorkOS,
  team: TeamRow,
  account: AuthenticatedAccount,
) {
  const organizationId = team.workos_org_id;
  if (!organizationId) throw new Error();
  const { data } = await client.userManagement.listUsers({ email: account.email });
  const match = data.find((u) => normalizeEmail(u.email) === account.email);
  const previous = await deps.db
    .prepare("SELECT workos_user_id FROM members WHERE org_id=? AND lower(email)=?")
    .bind(team.id, account.email)
    .first<{ workos_user_id: string | null }>();
  if (previous?.workos_user_id && previous.workos_user_id !== match?.id) throw new Error();
  const user = match ?? (await client.userManagement.createUser({ email: account.email }));
  const { data: members } = await client.userManagement.listOrganizationMemberships({
    organizationId,
    userId: user.id,
    statuses: ["active", "pending", "inactive"],
  });
  if (!members.length && !previous?.workos_user_id) {
    await client.userManagement.createOrganizationMembership({ organizationId, userId: user.id });
  } else if (
    !members.some(
      (m) => m.status === "active" && m.organizationId === organizationId && m.userId === user.id,
    )
  )
    throw new Error();
  if (!previous && normalizeEmail(team.owner_email) === account.email) {
    await deps.db
      .prepare(
        "INSERT OR IGNORE INTO members (id,org_id,email,role,created_at) VALUES (?,?,?,'owner',?)",
      )
      .bind(crypto.randomUUID(), team.id, account.email, new Date().toISOString())
      .run();
  }
  await deps.db
    .prepare(
      "UPDATE members SET workos_user_id=? WHERE org_id=? AND lower(email)=? AND workos_user_id IS NULL",
    )
    .bind(user.id, team.id, account.email)
    .run();
}

export async function beginWorkOS(request: Request, deps: DashboardDeps) {
  const unavailable = {
    status: 400,
    body: { error: "Check the workspace address or sign in with email to link your account." },
    cookie: "",
  };
  if (!deps.workos || request.headers.has("authorization")) return unavailable;
  const input = (await request.json().catch(() => null)) as SignInRequest | null;
  if (!input) return unavailable;
  const account = await verifiedAccount(request, deps);
  const client = identityClient(deps.workos);
  if (input.provider !== undefined) {
    const provider = SOCIAL_PROVIDERS.find((name) => name === input.provider);
    if (!provider || input.slug !== undefined) return unavailable;
    try {
      if (!(await socialProviders(deps)).includes(provider)) throw new Error();
      const { url, state, codeVerifier } = await client.userManagement.getAuthorizationUrlWithPKCE({
        provider: `${provider}OAuth`,
        redirectUri: callbackUri(deps),
      });
      const hash = await sha256Hex(state + "." + codeVerifier);
      await deps.db.batch([
        deps.db.prepare("DELETE FROM social_login_attempts WHERE expires_at<=unixepoch()"),
        deps.db
          .prepare(
            "INSERT INTO social_login_attempts (state_hash,provider,return_path,session_id,expires_at) VALUES(?,?,?,?,unixepoch()+600)",
          )
          .bind(hash, provider, personalReturnPath(input), account?.sessionId ?? null),
      ]);
      deps.scheduleBackground?.(countSignupEvent(deps.db, `auth:started:${provider}`));
      return { status: 200, body: { url }, cookie: verifierCookie(codeVerifier) };
    } catch {
      return {
        status: 503,
        body: { error: `${provider} sign-in is unavailable. Use email or try again later.` },
        cookie: "",
      };
    }
  }
  if (typeof input.slug !== "string" || !/^[a-z0-9]{2,32}$/.test(input.slug)) return unavailable;
  const team = await deps.db
    .prepare("SELECT * FROM organizations WHERE slug=? AND workos_org_id IS NOT NULL")
    .bind(input.slug)
    .first<TeamRow>();
  if (!team?.workos_org_id) return unavailable;
  try {
    if (account) {
      const allowed = (await teamsFor(deps.db, account)).find((t) => t.id === team.id);
      if (!allowed) return unavailable;
      if (!account.workosOrgId) await enroll(deps, client, team, account);
    }
    const { url, state, codeVerifier } = await client.userManagement.getAuthorizationUrlWithPKCE({
      provider: "authkit",
      organizationId: team.workos_org_id,
      redirectUri: callbackUri(deps),
      loginHint: account?.email,
    });
    const hash = await sha256Hex(state + "." + codeVerifier);
    await deps.db.batch([
      deps.db.prepare("DELETE FROM workos_login_attempts WHERE expires_at<=unixepoch()"),
      deps.db
        .prepare(
          "INSERT INTO workos_login_attempts (state_hash,org_id,session_id,expires_at) VALUES(?,?,?,unixepoch()+600)",
        )
        .bind(hash, team.id, account?.sessionId ?? null),
    ]);
    return { status: 200, body: { url }, cookie: verifierCookie(codeVerifier) };
  } catch {
    return {
      status: 502,
      body: {
        error: "Couldn’t start WorkOS sign-in. Check your membership with the workspace owner.",
      },
      cookie: "",
    };
  }
}

export async function workOSCallback(request: Request, deps: DashboardDeps) {
  const url = new URL(request.url);
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "Set-Cookie": verifierCookie(""),
  });
  const redirect = (path: string) => {
    headers.set("Location", "https://" + resolveAppHost(deps.baseDomain, deps.stage) + path);
    return new Response(null, { status: 303, headers });
  };
  let failurePath = "/dashboard?workos=failed";
  const failure = () => redirect(failurePath);
  const state = url.searchParams.get("state"),
    code = url.searchParams.get("code");
  const verifier = parseCookieHeader(request.headers.get("cookie"))[cookieName];
  if (
    !deps.workos ||
    url.origin + url.pathname !== callbackUri(deps) ||
    !state ||
    request.headers.has("authorization") ||
    !verifier
  )
    return failure();
  try {
    const hash = await sha256Hex(state + "." + verifier);
    const attempt =
      (await deps.db
        .prepare(
          "DELETE FROM workos_login_attempts WHERE state_hash=? AND expires_at>unixepoch() RETURNING org_id,session_id",
        )
        .bind(hash)
        .first<{ org_id: string; session_id: string | null }>()) ??
      (await deps.db
        .prepare(
          "DELETE FROM social_login_attempts WHERE state_hash=? AND expires_at>unixepoch() RETURNING provider,return_path,session_id",
        )
        .bind(hash)
        .first<{ provider: SocialProvider; return_path: string; session_id: string | null }>());
    if (!attempt) return failure();
    if ("provider" in attempt) {
      failurePath = attempt.return_path.startsWith("/?")
        ? attempt.return_path + "&social=failed"
        : "/login?social=failed&next=" + encodeURIComponent(attempt.return_path);
    }
    if (!code || url.searchParams.has("error")) return failure();
    const previous = await resolveAuthenticatedAccount(request, deps.db, deps.stage);
    if ((previous?.sessionId ?? null) !== attempt.session_id || previous?.agent) return failure();
    const client = identityClient(deps.workos);
    const result = await client.userManagement.authenticateWithCode({
      clientId: deps.workos.clientId,
      code,
      codeVerifier: verifier,
    });
    const { user, organizationId, authenticationMethod: method } = result;
    if (
      !method ||
      result.impersonator ||
      method === "Impersonation" ||
      !user.emailVerified ||
      !user.id
    )
      return failure();
    const email = normalizeEmail(user.email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || (previous && previous.email !== email))
      return failure();
    const finish = async (token: string, path: string) => {
      if (previous)
        await deps.db
          .prepare("DELETE FROM account_sessions WHERE id=?")
          .bind(previous.sessionId)
          .run();
      headers.append("Set-Cookie", buildSessionCookie(request, token, deps.baseDomain, deps.stage));
      return redirect(path);
    };
    if ("provider" in attempt) {
      // An OAuth result may include a default organization. It proves only the
      // email here. Workspace login policies still require a separate sign-in.
      if (method !== `${attempt.provider}OAuth`) return failure();
      const login = await createAccountSession(deps.db, email);
      const path = attempt.return_path;
      const response = await finish(
        login.token,
        path.startsWith("/?") ? path + "&social=success" : path,
      );
      deps.scheduleBackground?.(countSignupEvent(deps.db, `auth:completed:${attempt.provider}`));
      return response;
    }
    if (!organizationId) return failure();
    const team = await deps.db
      .prepare(`SELECT o.*,m.role AS caller_role,m.provision_override FROM organizations o
 JOIN members m ON m.org_id=o.id AND lower(m.email)=? AND m.workos_user_id=? WHERE o.id=? AND o.workos_org_id=?`)
      .bind(email, user.id, attempt.org_id, organizationId)
      .first<TeamRow>();
    if (!team) return failure();
    const { data } = await client.userManagement.listOrganizationMemberships({
      userId: user.id,
      organizationId,
      statuses: ["active"],
    });
    if (
      !data.some(
        (m) => m.status === "active" && m.userId === user.id && m.organizationId === organizationId,
      )
    )
      return failure();
    const access = accessFor(team, {
      id: "",
      sessionId: "",
      email,
      workosOrgId: organizationId,
      workosMethod: method,
    });
    if (access.locked) return redirect("/dashboard?workos=required");
    if (access.role === "owner") {
      const now = new Date().toISOString();
      await deps.db
        .prepare(
          "UPDATE organizations SET workos_verified_at=?, sso_verified_at=CASE WHEN ?='SSO' THEN ? ELSE sso_verified_at END WHERE id=? AND workos_org_id=?",
        )
        .bind(now, method, now, team.id, organizationId)
        .run();
    }
    const login = await createAccountSession(deps.db, email, {
      orgId: organizationId,
      userId: user.id,
      method,
      hours: team.login_hours,
    });
    return await finish(
      login.token,
      "/dashboard?workos=success&" +
        (access.role === "owner" ? "identity=" : "workspace=") +
        encodeURIComponent(team.slug),
    );
  } catch {
    return failure();
  }
}
