import { WorkOS } from "@workos-inc/node/worker";
import {
  buildSessionCookie,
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
  if (!deps.workos) return unavailable;
  const input = (await request.json().catch(() => null)) as { slug?: unknown } | null;
  if (typeof input?.slug !== "string" || !/^[a-z0-9]{2,32}$/.test(input.slug)) return unavailable;
  const account = await verifiedAccount(request, deps);
  if (account?.agent || request.headers.has("authorization")) return unavailable;
  const team = await deps.db
    .prepare("SELECT * FROM organizations WHERE slug=? AND workos_org_id IS NOT NULL")
    .bind(input.slug)
    .first<TeamRow>();
  if (!team?.workos_org_id) return unavailable;
  try {
    const client = identityClient(deps.workos);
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
  const redirect = (result: string) => {
    headers.set("Location", dashboard(deps) + "?" + result);
    return new Response(null, { status: 303, headers });
  };
  const failure = () => redirect("workos=failed");
  const state = url.searchParams.get("state"),
    code = url.searchParams.get("code");
  const verifier = parseCookieHeader(request.headers.get("cookie"))[cookieName];
  if (
    !deps.workos ||
    url.origin + url.pathname !== callbackUri(deps) ||
    !state ||
    !code ||
    !verifier
  )
    return failure();
  try {
    const attempt = await deps.db
      .prepare(
        "DELETE FROM workos_login_attempts WHERE state_hash=? AND expires_at>unixepoch() RETURNING org_id,session_id",
      )
      .bind(await sha256Hex(state + "." + verifier))
      .first<{ org_id: string; session_id: string | null }>();
    if (!attempt) return failure();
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
      !organizationId ||
      !method ||
      result.impersonator ||
      method === "Impersonation" ||
      !user.emailVerified ||
      !user.id
    )
      return failure();
    const email = normalizeEmail(user.email);
    if (previous && previous.email !== email) return failure();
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
    if (access.locked) return redirect("workos=required");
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
    if (previous)
      await deps.db
        .prepare("DELETE FROM account_sessions WHERE id=?")
        .bind(previous.sessionId)
        .run();
    headers.append(
      "Set-Cookie",
      buildSessionCookie(request, login.token, deps.baseDomain, deps.stage),
    );
    return redirect(
      "workos=success&" +
        (access.role === "owner" ? "identity=" : "workspace=") +
        encodeURIComponent(team.slug),
    );
  } catch {
    return failure();
  }
}
