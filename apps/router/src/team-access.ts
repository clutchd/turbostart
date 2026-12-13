import type { D1Database } from "@cloudflare/workers-types";
import { AGENT_SCOPES, teamPermissions, type TeamPolicy, type TeamRole } from "@turbostart/core";
import { normalizeEmail, randomHex, sha256Hex, type AuthenticatedAccount } from "./auth.ts";
import type { DashboardDeps } from "./dashboard-api.ts";

export interface TeamRow {
  id: string;
  slug: string;
  name: string;
  kind: string;
  owner_email: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  subscription_status: string;
  members_can_provision: number;
  members_see_all: number;
  members_can_delete: number;
  admins_can_invite: number;
  workos_org_id: string | null;
  workos_verified_at: string | null;
  sso_verified_at: string | null;
  login_policy: TeamPolicy["loginPolicy"];
  login_scope: TeamPolicy["loginScope"];
  login_hours: TeamPolicy["loginHours"];
  created_at: string;
  linked_user_id?: string | null;
  caller_role: TeamRole | null;
  provision_override: number | null;
}

export function policyFor(team: TeamRow): TeamPolicy {
  return {
    membersCanProvision: !!team.members_can_provision,
    membersSeeAll: !!team.members_see_all,
    membersCanDelete: !!team.members_can_delete,
    adminsCanInvite: !!team.admins_can_invite,
    loginPolicy: team.login_policy,
    loginScope: team.login_scope,
    loginHours: team.login_hours,
  };
}

export function accessFor(team: TeamRow, account: AuthenticatedAccount) {
  const role: TeamRole =
    normalizeEmail(team.owner_email) === account.email
      ? "owner"
      : team.caller_role === "admin"
        ? "admin"
        : "member";
  const policy = policyFor(team);
  const perms = teamPermissions(
    policy,
    role,
    team.provision_override == null ? null : !!team.provision_override,
  );
  const locked =
    perms.requiresLogin &&
    (!account.workosOrgId ||
      account.workosOrgId !== team.workos_org_id ||
      (policy.loginPolicy === "sso" && account.workosMethod !== "SSO"));
  return { ...policy, ...perms, role, locked };
}

export async function teamsFor(db: D1Database, account: AuthenticatedAccount) {
  const { results } = await db
    .prepare(`SELECT o.*,m.role AS caller_role,m.workos_user_id AS linked_user_id,m.provision_override FROM organizations o
 LEFT JOIN members m ON m.org_id=o.id AND lower(m.email)=?
 WHERE (lower(o.owner_email)=? OR m.id IS NOT NULL)
 AND (? IS NULL OR o.id=?) AND (? IS NULL OR o.workos_org_id=?)
 ORDER BY o.created_at ASC`)
    .bind(
      account.email,
      account.email,
      account.agent?.teamId ?? null,
      account.agent?.teamId ?? null,
      account.workosOrgId ?? null,
      account.workosOrgId ?? null,
    )
    .all<TeamRow>();
  const active = account.activeOrgIds;
  if (!active) return results;
  return results.filter((team) =>
    team.workos_org_id
      ? active.has(team.workos_org_id) && team.linked_user_id === account.workosUserId
      : normalizeEmail(team.owner_email) === account.email,
  );
}

export async function hasTeamMember(db: D1Database, team: TeamRow, email: string) {
  if (normalizeEmail(team.owner_email) === email) return true;
  return !!(await db
    .prepare("SELECT id FROM members WHERE org_id=? AND lower(email)=?")
    .bind(team.id, email)
    .first());
}

export async function authorizeSetup(
  deps: DashboardDeps,
  resolve: () => Promise<AuthenticatedAccount | null>,
  session: { org_slug: string; owner_email: string; handle: string },
) {
  const db = deps.db;
  const team = await db
    .prepare(
      "SELECT id,login_policy,EXISTS(SELECT 1 FROM workspace_credentials c WHERE c.org_id=organizations.id) AS managed FROM organizations WHERE slug=?",
    )
    .bind(session.org_slug)
    .first<{ id: string; managed: number; login_policy: string }>();
  if (!team || (!team.managed && team.login_policy === "optional")) return true;
  const account = await resolve();
  if (!account || account.agent) return false;
  const current = (await teamsFor(db, account)).find((t) => t.id === team.id);
  if (!current) return false;
  const access = accessFor(current, account);
  return (
    !access.locked &&
    (access.role !== "member" || normalizeEmail(session.owner_email) === account.email)
  );
}

export async function agentKeys(
  request: Request,
  db: D1Database,
  team: TeamRow,
  account: AuthenticatedAccount,
  keyId?: string,
) {
  if (account.agent || account.email !== normalizeEmail(team.owner_email))
    return { status: 403, body: { error: "Only the workspace owner can manage agent keys." } };
  if (request.method === "GET" && !keyId) {
    const { results } = await db
      .prepare(
        "SELECT id,name,suffix,scopes,created_at,expires_at,last_used_at FROM agent_keys WHERE org_id=? AND revoked_at IS NULL AND expires_at>unixepoch() ORDER BY created_at DESC",
      )
      .bind(team.id)
      .all<{
        id: string;
        name: string;
        suffix: string;
        scopes: string;
        created_at: number;
        expires_at: number;
        last_used_at: number | null;
      }>();
    return {
      status: 200,
      body: {
        keys: results.map((k) => ({
          id: k.id,
          name: k.name,
          suffix: k.suffix,
          scopes: JSON.parse(k.scopes),
          expiresAt: k.expires_at,
          lastUsedAt: k.last_used_at,
        })),
      },
    };
  }
  if (request.method === "DELETE" && keyId) {
    await db
      .prepare("UPDATE agent_keys SET revoked_at=unixepoch() WHERE id=? AND org_id=?")
      .bind(keyId, team.id)
      .run();
    return { status: 200, body: { ok: true } };
  }
  if (request.method !== "POST" || keyId)
    return { status: 405, body: { error: "Unsupported operation." } };
  const payload = (await request.json().catch(() => null)) as {
    name?: unknown;
    scopes?: unknown;
    days?: unknown;
  } | null;
  const name = typeof payload?.name === "string" ? payload.name.trim() : "";
  const days = payload?.days;
  const scopes = payload?.scopes;
  if (
    !name ||
    name.length > 48 ||
    typeof days !== "number" ||
    ![1, 7, 30, 90].includes(days) ||
    !Array.isArray(scopes) ||
    scopes.some((s) => !AGENT_SCOPES.includes(s))
  )
    return { status: 400, body: { error: "Choose a key name, expiry, and valid permissions." } };
  const token = "ts_agent_" + randomHex(32);
  const id = crypto.randomUUID();
  await db
    .prepare(
      "INSERT INTO agent_keys (id,org_id,account_id,name,token_hash,suffix,scopes,created_at,expires_at) VALUES(?,?,?,?,?,?,?,unixepoch(),unixepoch()+?)",
    )
    .bind(
      id,
      team.id,
      account.id,
      name,
      await sha256Hex(token),
      token.slice(-6),
      JSON.stringify([...new Set(["read", ...scopes])]),
      days * 86400,
    )
    .run();
  return { status: 201, body: { id, token } };
}

export function agentRouteAllowed(request: Request, scopes: readonly string[]) {
  const path = new URL(request.url).pathname;
  const method = request.method;
  if (method === "GET" && path === "/api/dashboard") return scopes.includes("read");
  if (method === "GET" && /^\/api\/agent\/approvals\/[^/]+$/.test(path))
    return scopes.includes("provision");
  if (method === "POST" && /^\/api\/teams\/[^/]+\/servers$/.test(path))
    return scopes.includes("provision");
  if (method === "POST" && /^\/api\/servers\/[^/]+\/actions$/.test(path))
    return scopes.includes("operate");
  if (/^\/api\/servers\/[^/]+$/.test(path)) {
    if (method === "PATCH") return scopes.includes("operate") && scopes.includes("members");
    if (method === "DELETE") return scopes.includes("delete");
  }
  if (!scopes.includes("members")) return false;
  return (
    (method === "POST" && /^\/api\/teams\/[^/]+\/members$/.test(path)) ||
    (method === "DELETE" && /^\/api\/teams\/[^/]+\/members\/[^/]+$/.test(path)) ||
    (method === "PATCH" && /^\/api\/teams\/[^/]+\/settings$/.test(path))
  );
}
