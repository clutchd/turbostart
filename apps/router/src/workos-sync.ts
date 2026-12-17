import { accounts, members, organizations, workosSync } from "@turbostart/core/schema";
import { WorkOS, type User } from "@workos-inc/node/worker";
import { and, asc, eq, inArray, isNull, lte, notExists, or, sql } from "drizzle-orm";
import { ensureAccountForEmail, normalizeEmail } from "./auth.ts";
import type { Database } from "./database.ts";

export interface WorkOSConfig {
  clientId: string;
  apiKey: string;
}

export function identityClient(config: WorkOSConfig) {
  const fetchWithTimeout = Object.assign(
    (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      fetch(url, { ...init, signal: AbortSignal.timeout(10000) }),
    { preconnect: fetch.preconnect },
  );
  return new WorkOS(config.apiKey, {
    clientId: config.clientId,
    fetchFn: fetchWithTimeout,
  });
}

interface SyncContext {
  db: Database;
  client: WorkOS;
  stage: string;
}

export async function linkAccount(ctx: SyncContext, accountId: string, verified?: User) {
  const { db, client, stage } = ctx;
  const account = await db
    .select({ email: accounts.email, workos_user_id: accounts.workosUserId })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .limit(1)
    .get();
  if (!account) return null;
  const email = normalizeEmail(account.email);
  const externalId = `turbostart:${stage}:account:${accountId}`;
  const users = client.userManagement;
  const user =
    verified ??
    (account.workos_user_id
      ? await users.getUser(account.workos_user_id)
      : ((await users.listUsers({ email })).data.find((u) => normalizeEmail(u.email) === email) ??
        (await users.createUser({ email, externalId, emailVerified: false }))));
  // An email match must never replace an established identity in either system.
  if (
    !user.id ||
    normalizeEmail(user.email) !== email ||
    (user.externalId && user.externalId !== externalId) ||
    (account.workos_user_id && user.id !== account.workos_user_id)
  )
    throw new Error("Account identity mismatch");
  if (!user.externalId) await users.updateUser({ userId: user.id, externalId });
  if (!account.workos_user_id) {
    const pin = await db
      .update(accounts)
      .set({ workosUserId: user.id })
      .where(
        and(
          eq(accounts.id, accountId),
          eq(sql<string>`LOWER(${accounts.email})`, email),
          or(isNull(accounts.workosUserId), eq(accounts.workosUserId, user.id)),
        ),
      )
      .returning({ id: accounts.id })
      .get();
    if (!pin) throw new Error("Account changed during sync");
  }
  return user.id;
}

async function linkOrganization(ctx: SyncContext, id: string) {
  const { db, client, stage } = ctx;
  const org = await db
    .select({
      name: organizations.name,
      owner_email: organizations.ownerEmail,
      workos_org_id: organizations.workosOrgId,
    })
    .from(organizations)
    .where(eq(organizations.id, id))
    .limit(1)
    .get();
  if (!org) return;
  const externalId = `turbostart:${stage}:${id}`;
  const api = client.organizations;
  let remote;
  if (org.workos_org_id) {
    remote = await api.getOrganization(org.workos_org_id);
  } else {
    try {
      remote = await api.getOrganizationByExternalId(externalId);
    } catch (err) {
      if (err instanceof Error && "status" in err && err.status === 404) {
        remote = await api.createOrganization(
          { name: org.name, externalId },
          { idempotencyKey: externalId },
        );
      } else {
        throw err;
      }
    }
  }
  if (
    !remote.id ||
    remote.externalId !== externalId ||
    (org.workos_org_id && org.workos_org_id !== remote.id)
  )
    throw new Error("Workspace identity mismatch");
  if (remote.name !== org.name)
    await api.updateOrganization({ organization: remote.id, name: org.name });
  if (org.workos_org_id) return;

  // Keep the owner's workspace available until WorkOS can authorize them.
  await db
    .insert(members)
    .select(
      db
        .select({
          id: sql`${crypto.randomUUID()}`.as("id"),
          orgId: organizations.id,
          email: sql`lower(${organizations.ownerEmail})`.as("email"),
          provisionOverride: sql`null`.as("provision_override"),
          workosUserId: sql`null`.as("workos_user_id"),
          role: sql`'owner'`.as("role"),
          createdAt: sql`${new Date().toISOString()}`.as("created_at"),
        })
        .from(organizations)
        .where(
          and(
            eq(organizations.id, id),
            notExists(
              db
                .select({ id: members.id })
                .from(members)
                .where(
                  and(
                    eq(members.orgId, id),
                    eq(sql`lower(${members.email})`, sql`lower(${org.owner_email})`),
                  ),
                ),
            ),
          ),
        ),
    )
    .onConflictDoNothing()
    .run();
  const owner = await db
    .select({ id: members.id })
    .from(members)
    .where(
      and(
        eq(members.orgId, id),
        eq(sql<string>`LOWER(${members.email})`, sql<string>`LOWER(${org.owner_email})`),
      ),
    )
    .limit(1)
    .get();
  if (!owner) throw new Error("Workspace owner missing");
  await linkMember(ctx, owner.id, remote.id);
  await db
    .update(organizations)
    .set({ workosOrgId: remote.id })
    .where(and(eq(organizations.id, id), isNull(organizations.workosOrgId)))
    .run();
}

async function linkMember(ctx: SyncContext, id: string, pendingOrgId?: string) {
  const { db, client } = ctx;
  const member = await db
    .select({
      email: members.email,
      workos_user_id: members.workosUserId,
      workos_org_id: organizations.workosOrgId,
      account_id: accounts.id,
      account_user_id: accounts.workosUserId,
    })
    .from(members)
    .innerJoin(organizations, eq(members.orgId, organizations.id))
    .leftJoin(accounts, eq(accounts.email, sql<string>`LOWER(${members.email})`))
    .where(eq(members.id, id))
    .limit(1)
    .get();
  if (!member) return;
  const organizationId = member.workos_org_id ?? pendingOrgId;
  if (!organizationId) throw new Error("Workspace not linked yet");
  if (pendingOrgId && pendingOrgId !== organizationId)
    throw new Error("Workspace changed during sync");
  const accountId = member.account_id ?? (await ensureAccountForEmail(db, member.email)).id;
  const userId = member.account_user_id ?? (await linkAccount(ctx, accountId));
  if (!userId || (member.workos_user_id && member.workos_user_id !== userId))
    throw new Error("Membership identity mismatch");
  // Never recreate or reactivate a membership removed by a WorkOS admin.
  if (member.workos_user_id) return;
  const api = client.userManagement;
  const { data } = await api.listOrganizationMemberships({
    organizationId,
    userId,
    statuses: ["active", "pending", "inactive"],
  });
  const membership =
    data[0] ?? (await api.createOrganizationMembership({ organizationId, userId }));
  if (membership.userId !== userId || membership.organizationId !== organizationId)
    throw new Error("Unexpected membership");
  const found = await db
    .update(members)
    .set({ workosUserId: userId })
    .where(
      and(
        eq(members.id, id),
        eq(members.email, member.email),
        or(isNull(members.workosUserId), eq(members.workosUserId, userId)),
      ),
    )
    .returning({ id: members.id })
    .get();
  if (!found) await removeMembership(ctx, organizationId, userId);
}

async function removeMembership(
  { db, client }: SyncContext,
  organizationId: string,
  userId: string,
) {
  const present = await db
    .select({ one: sql`1` })
    .from(members)
    .innerJoin(organizations, eq(organizations.id, members.orgId))
    .innerJoin(accounts, eq(accounts.email, sql<string>`LOWER(${members.email})`))
    .where(and(eq(organizations.workosOrgId, organizationId), eq(accounts.workosUserId, userId)))
    .limit(1)
    .get();
  if (present) return;
  const api = client.userManagement;
  const { data } = await api.listOrganizationMemberships({
    organizationId,
    userId,
    statuses: ["active"],
  });
  const active = data.find(
    (m) => m.organizationId === organizationId && m.userId === userId && m.status === "active",
  );
  if (active) await api.deactivateOrganizationMembership(active.id);
}

export async function syncWorkOS(ctx: SyncContext) {
  const { db } = ctx;
  // Lease a small batch. A terminated Worker leaves its jobs available for retry.
  const batch = await db
    .update(workosSync)
    .set({
      nextAttempt: sql<number>`UNIXEPOCH() + 180`,
      attempts: sql<number>`${workosSync.attempts} + 1`,
    })
    .where(
      inArray(
        workosSync.id,
        db
          .select({ id: workosSync.id })
          .from(workosSync)
          .where(lte(workosSync.nextAttempt, sql`UNIXEPOCH()`))
          .orderBy(asc(workosSync.id))
          .limit(10),
      ),
    )
    .returning({
      id: workosSync.id,
      action: workosSync.action,
      record_id: workosSync.recordId,
      remote_org: workosSync.remoteOrg,
    })
    .all();
  let failed = 0;
  for (const job of batch.sort((a, b) => a.id - b.id)) {
    try {
      switch (job.action) {
        case "user":
          await linkAccount(ctx, job.record_id);
          break;
        case "org":
          await linkOrganization(ctx, job.record_id);
          break;
        case "member":
          await linkMember(ctx, job.record_id);
          break;
        case "remove":
          if (job.remote_org) await removeMembership(ctx, job.remote_org, job.record_id);
          break;
      }
      await db.delete(workosSync).where(eq(workosSync.id, job.id)).run();
    } catch (err) {
      failed++;
      console.warn("WorkOS sync deferred", job.action, err instanceof Error ? err.name : "unknown");
      await db
        .update(workosSync)
        .set({
          nextAttempt: sql<number>`UNIXEPOCH() + MIN(3600, 30 * (1 << MIN(${workosSync.attempts}, 7)))`,
        })
        .where(eq(workosSync.id, job.id))
        .run();
    }
  }
  return { processed: batch.length, failed };
}
