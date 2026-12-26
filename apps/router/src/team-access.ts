import { AGENT_SCOPES, teamPermissions, type TeamPolicy, type TeamRole } from "@turbostart/core";
import { databaseFields } from "@turbostart/core/fields";
import { agentKeys as keyTable, members, organizations } from "@turbostart/core/schema";
import { and, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { normalizeEmail, randomHex, sha256Hex, type AuthenticatedAccount } from "./auth.ts";
import type { DashboardDeps } from "./dashboard-api.ts";
import type { Database } from "./database.ts";

const CreateAgentKeyPayload = Schema.Struct({
  name: Schema.String,
  days: Schema.Literals([1, 7, 30, 90]),
  scopes: Schema.Array(Schema.Literals(AGENT_SCOPES)),
});

export type TeamRow = Awaited<ReturnType<typeof teamsFor>>[number];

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

export async function teamsFor(db: Database, account: AuthenticatedAccount) {
  const results = await db
    .select({
      ...databaseFields(organizations),
      caller_role: members.role,
      linked_user_id: members.workosUserId,
      provision_override: members.provisionOverride,
    })
    .from(organizations)
    .leftJoin(
      members,
      and(
        eq(members.orgId, organizations.id),
        eq(sql<string>`LOWER(${members.email})`, account.email),
      ),
    )
    .where(
      and(
        inArray(
          organizations.id,
          sql`(SELECT id FROM organizations WHERE LOWER(owner_email) = ${account.email} UNION SELECT org_id FROM members WHERE LOWER(email) = ${account.email})`,
        ),
        account.agent ? eq(organizations.id, account.agent.teamId) : undefined,
        account.workosOrgId != null
          ? eq(organizations.workosOrgId, account.workosOrgId)
          : undefined,
      ),
    )
    .orderBy(organizations.createdAt)
    .all();
  const active = account.activeOrgIds;
  if (!active) return results;
  return results.filter((team) =>
    team.workos_org_id
      ? active.has(team.workos_org_id) && team.linked_user_id === account.workosUserId
      : normalizeEmail(team.owner_email) === account.email,
  );
}

export async function hasTeamMember(db: Database, team: TeamRow, email: string) {
  if (normalizeEmail(team.owner_email) === email) return true;
  return !!(await db
    .select({ id: members.id })
    .from(members)
    .where(and(eq(members.orgId, team.id), eq(sql<string>`LOWER(${members.email})`, email)))
    .limit(1)
    .get());
}

export async function authorizeSetup(
  deps: DashboardDeps,
  resolve: () => Promise<AuthenticatedAccount | null>,
  session: { org_slug: string; owner_email: string; handle: string },
) {
  const account = await resolve();
  if (!account || account.agent) return false;
  const team = await deps.db
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.slug, session.org_slug))
    .limit(1)
    .get();
  if (!team) return normalizeEmail(session.owner_email) === account.email;
  const current = (await teamsFor(deps.db, account)).find((t) => t.id === team.id);
  if (!current) return false;
  const access = accessFor(current, account);
  return (
    !access.locked &&
    (access.role !== "member" || normalizeEmail(session.owner_email) === account.email)
  );
}

export async function agentKeys(
  request: Request,
  db: Database,
  team: TeamRow,
  account: AuthenticatedAccount,
  keyId?: string,
) {
  if (account.agent || account.email !== normalizeEmail(team.owner_email))
    return { status: 403, body: { error: "Only the workspace owner can manage agent keys." } };
  if (request.method === "GET" && !keyId) {
    const results = await db
      .select({
        id: keyTable.id,
        name: keyTable.name,
        suffix: keyTable.suffix,
        scopes: keyTable.scopes,
        created_at: keyTable.createdAt,
        expires_at: keyTable.expiresAt,
        last_used_at: keyTable.lastUsedAt,
      })
      .from(keyTable)
      .where(
        and(
          eq(keyTable.orgId, team.id),
          isNull(keyTable.revokedAt),
          gt(keyTable.expiresAt, sql`UNIXEPOCH()`),
        ),
      )
      .orderBy(desc(keyTable.createdAt))
      .all();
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
      .update(keyTable)
      .set({ revokedAt: sql`UNIXEPOCH()` })
      .where(and(eq(keyTable.id, keyId), eq(keyTable.orgId, team.id)))
      .run();
    return { status: 200, body: { ok: true } };
  }
  if (request.method !== "POST" || keyId)
    return { status: 405, body: { error: "Unsupported operation." } };
  const decoded = Schema.decodeUnknownOption(CreateAgentKeyPayload)(
    await request.json().catch(() => null),
  );
  if (Option.isNone(decoded))
    return { status: 400, body: { error: "Choose a key name, expiry, and valid permissions." } };
  const name = decoded.value.name.trim();
  const { days, scopes } = decoded.value;
  if (!name || name.length > 48)
    return { status: 400, body: { error: "Choose a key name, expiry, and valid permissions." } };
  const token = "ts_agent_" + randomHex(32);
  const id = crypto.randomUUID();
  await db
    .insert(keyTable)
    .values({
      id,
      orgId: team.id,
      accountId: account.id,
      name,
      tokenHash: await sha256Hex(token),
      suffix: token.slice(-6),
      scopes: JSON.stringify([...new Set(["read", ...scopes])]),
      createdAt: sql`UNIXEPOCH()`,
      expiresAt: sql<number>`UNIXEPOCH() + ${days * 86400}`,
    })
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
