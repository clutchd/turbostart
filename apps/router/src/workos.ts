import { members, organizations } from "@turbostart/core/schema";
import type { WorkOS } from "@workos-inc/node/worker";
import { and, asc, eq, sql } from "drizzle-orm";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  createAccountSession,
  deliverEmail,
  ensureAccountForEmail,
  isEmailTransportConfigured,
  normalizeEmail,
  resolveAuthenticatedAccount,
  type AuthenticatedAccount,
  type EmailTransport,
} from "./auth.ts";
import type { DashboardDeps } from "./dashboard-api.ts";
import { signInEmail } from "./emails.tsx";
import type { TeamRow } from "./team-access.ts";
import { identityClient, linkAccount, type WorkOSConfig } from "./workos-sync.ts";

export type { WorkOSConfig } from "./workos-sync.ts";

const PendingOrgSelection = Schema.Struct({
  code: Schema.Literal("organization_selection_required"),
  pending_authentication_token: Schema.NonEmptyString,
  user: Schema.Struct({
    id: Schema.NonEmptyString,
    email: Schema.String,
    email_verified: Schema.Literal(true),
  }),
  organizations: Schema.Array(Schema.Struct({ id: Schema.String })),
});

const AccessTokenClaims = Schema.Struct({
  sid: Schema.NonEmptyString,
  sub: Schema.String,
});

export function identityInfo(team: TeamRow, deps: DashboardDeps, account: AuthenticatedAccount) {
  return {
    configured: !!deps.workos,
    linked: !!team.workos_org_id,
    verified: !!team.workos_verified_at,
    ssoVerified: !!team.sso_verified_at,
    enterpriseEnabled: false,
    method: account.workosMethod ?? null,
  };
}

function requestDetails(request: Request) {
  return {
    ipAddress: request.headers.get("cf-connecting-ip") ?? undefined,
    userAgent: request.headers.get("user-agent") ?? undefined,
  };
}

export async function requestEmailCode(
  config: WorkOSConfig,
  request: Request,
  email: string,
  transport: EmailTransport & { baseDomain: string },
) {
  if (!isEmailTransportConfigured(transport)) throw new Error("Email delivery is unavailable.");
  const challenge = await identityClient(config).userManagement.createMagicAuth({
    email,
    ...requestDetails(request),
  });
  if (normalizeEmail(challenge.email) !== email) throw new Error("Sign-in recipient mismatch.");
  await deliverEmail(transport, {
    fromLocal: "login",
    baseDomain: transport.baseDomain,
    toEmail: challenge.email,
    ...(await signInEmail(transport.baseDomain, challenge.code, challenge.expiresAt)),
  });
  return challenge.expiresAt.toISOString();
}

async function authenticate(
  client: WorkOS,
  deps: DashboardDeps,
  request: Request,
  email: string,
  code: string,
) {
  const details = requestDetails(request);
  try {
    return await client.userManagement.authenticateWithMagicAuth({ email, code, ...details });
  } catch (error) {
    // WorkOS requires a selection when more than one workspace is available.
    // Use only a verified identity's linked workspace. The dashboard checks each
    // additional membership independently before returning it.
    if (!(error instanceof Error) || !("rawData" in error)) throw error;
    const decoded = Schema.decodeUnknownOption(PendingOrgSelection)(error.rawData);
    if (Option.isNone(decoded) || normalizeEmail(decoded.value.user.email) !== email) throw error;
    const pending = decoded.value;
    const results = await deps.db
      .select({ workos_org_id: organizations.workosOrgId })
      .from(organizations)
      .innerJoin(members, eq(members.orgId, organizations.id))
      .where(
        and(
          eq(sql<string>`LOWER(${members.email})`, email),
          eq(members.workosUserId, pending.user.id),
        ),
      )
      .orderBy(asc(organizations.createdAt), asc(organizations.id))
      .all();
    const org = results.find((row) =>
      pending.organizations.some((o) => o.id === row.workos_org_id),
    );
    if (!org?.workos_org_id) throw error;
    const result = await client.userManagement.authenticateWithOrganizationSelection({
      organizationId: org.workos_org_id,
      pendingAuthenticationToken: pending.pending_authentication_token,
      ...details,
    });
    if (result.organizationId !== org.workos_org_id || result.user.id !== pending.user.id)
      throw new Error("Organization mismatch");
    return result;
  }
}

const WORKOS_PAGE_LIMIT = 100;

async function activeSession(client: WorkOS, userId: string, sessionId: string) {
  let after: string | undefined;
  const seenCursors = new Set<string>();
  for (;;) {
    const page = await client.userManagement.listSessions(userId, {
      limit: WORKOS_PAGE_LIMIT,
      order: "desc",
      after,
    });
    const next = page.listMetadata.after ?? undefined;
    if (next && seenCursors.has(next)) throw new Error("Repeated WorkOS pagination cursor");
    const match = page.data.find(
      (s) =>
        s.id === sessionId &&
        s.status === "active" &&
        s.authMethod === "magic_code" &&
        s.userId === userId &&
        !s.impersonator &&
        s.expiresAt.getTime() > Date.now(),
    );
    if (match) return match;
    if (!next) return undefined;
    seenCursors.add(next);
    after = next;
  }
}

async function activeOrganizationIds(client: WorkOS, userId: string, organizationId?: string) {
  const activeOrgIds = new Set<string>();
  let after: string | undefined;
  const seenCursors = new Set<string>();
  for (;;) {
    const page = await client.userManagement.listOrganizationMemberships({
      userId,
      organizationId,
      statuses: ["active"],
      limit: WORKOS_PAGE_LIMIT,
      after,
    });
    for (const m of page.data) {
      if (m.userId === userId && m.status === "active") {
        if (!organizationId || m.organizationId === organizationId) {
          activeOrgIds.add(m.organizationId);
        }
      }
    }
    const next = page.listMetadata.after ?? undefined;
    if (!next) return activeOrgIds;
    if (seenCursors.has(next)) throw new Error("Repeated WorkOS pagination cursor");
    seenCursors.add(next);
    after = next;
  }
}

export async function verifyEmailCode(
  deps: DashboardDeps,
  request: Request,
  email: string,
  code: string,
) {
  if (!deps.workos || !/^\d{6}$/.test(code)) return null;
  const client = identityClient(deps.workos);
  const result = await authenticate(client, deps, request, email, code);
  const { user } = result;
  if (
    result.impersonator ||
    result.authenticationMethod !== "MagicAuth" ||
    !user.id ||
    !user.emailVerified ||
    normalizeEmail(user.email) !== email
  )
    return null;
  // Only decode the provider response, never a browser-supplied token. Confirm
  // the session with WorkOS before minting an opaque browser handle.
  const encoded = result.accessToken.split(".")[1];
  if (!encoded) return null;
  const claims = Schema.decodeUnknownOption(AccessTokenClaims)(
    JSON.parse(atob(encoded.replaceAll("-", "+").replaceAll("_", "/"))),
  );
  if (Option.isNone(claims) || claims.value.sub !== user.id) return null;
  const session = await activeSession(client, user.id, claims.value.sid);
  if (!session) return null;
  const account = await ensureAccountForEmail(deps.db, email);
  if (!(await linkAccount({ db: deps.db, stage: deps.stage, client }, account.id, user)))
    return null;
  return createAccountSession(deps.db, account, {
    sessionId: session.id,
    userId: user.id,
    expiresAt: session.expiresAt,
  });
}

export async function verifiedAccount(request: Request, deps: DashboardDeps) {
  const account = await resolveAuthenticatedAccount(request, deps.db, deps.stage);
  if (!account || account.agent) return account;
  // Legacy email sessions keep their original expiry and follow membership
  // changes as soon as their account is linked.
  if (!account.workosUserId && !account.workosSessionId && !account.workosOrgId) return account;
  if (!deps.workos || !account.workosUserId) return null;
  const client = identityClient(deps.workos);
  const userId = account.workosUserId;
  try {
    const [session, user, activeOrgIds] = await Promise.all([
      account.workosSessionId ? activeSession(client, userId, account.workosSessionId) : undefined,
      client.userManagement.getUser(userId),
      activeOrganizationIds(client, userId, account.workosOrgId),
    ]);
    if (
      user.id !== userId ||
      normalizeEmail(user.email) !== account.email ||
      (account.workosSessionId && (!session || !user.emailVerified))
    )
      return null;
    if (account.workosOrgId && !activeOrgIds.has(account.workosOrgId)) return null;
    return { ...account, activeOrgIds };
  } catch {
    return null;
  }
}
