import type { D1Database } from "@cloudflare/workers-types";
import { WorkOS, type User } from "@workos-inc/node/worker";
import { ensureAccountForEmail, normalizeEmail } from "./auth.ts";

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
  db: D1Database;
  client: WorkOS;
  stage: string;
}

export async function linkAccount(ctx: SyncContext, accountId: string, verified?: User) {
  const { db, client, stage } = ctx;
  const account = await db
    .prepare("SELECT email,workos_user_id FROM accounts WHERE id=?")
    .bind(accountId)
    .first<{ email: string; workos_user_id: string | null }>();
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
      .prepare(
        "UPDATE accounts SET workos_user_id=? WHERE id=? AND lower(email)=? AND (workos_user_id IS NULL OR workos_user_id=?) RETURNING id",
      )
      .bind(user.id, accountId, email, user.id)
      .first();
    if (!pin) throw new Error("Account changed during sync");
  }
  return user.id;
}

async function linkOrganization(ctx: SyncContext, id: string) {
  const { db, client, stage } = ctx;
  const org = await db
    .prepare("SELECT name,owner_email,workos_org_id FROM organizations WHERE id=?")
    .bind(id)
    .first<{ name: string; owner_email: string; workos_org_id: string | null }>();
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
    .prepare(`INSERT OR IGNORE INTO members (id,org_id,email,role,created_at)
    SELECT ?,id,lower(owner_email),'owner',? FROM organizations WHERE id=?
    AND NOT EXISTS(SELECT 1 FROM members WHERE org_id=? AND lower(email)=lower(?))`)
    .bind(crypto.randomUUID(), new Date().toISOString(), id, id, org.owner_email)
    .run();
  const owner = await db
    .prepare("SELECT id FROM members WHERE org_id=? AND lower(email)=lower(?)")
    .bind(id, org.owner_email)
    .first<{ id: string }>();
  if (!owner) throw new Error("Workspace owner missing");
  await linkMember(ctx, owner.id, remote.id);
  await db
    .prepare("UPDATE organizations SET workos_org_id=? WHERE id=? AND workos_org_id IS NULL")
    .bind(remote.id, id)
    .run();
}

async function linkMember(ctx: SyncContext, id: string, pendingOrgId?: string) {
  const { db, client } = ctx;
  const member = await db
    .prepare(`SELECT m.email,m.workos_user_id,o.workos_org_id,a.id AS account_id,a.workos_user_id AS account_user_id
    FROM members m JOIN organizations o ON m.org_id=o.id LEFT JOIN accounts a ON a.email=lower(m.email) WHERE m.id=?`)
    .bind(id)
    .first<{
      email: string;
      workos_user_id: string | null;
      workos_org_id: string | null;
      account_id: string | null;
      account_user_id: string | null;
    }>();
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
    .prepare(`UPDATE members SET workos_user_id=? WHERE id=? AND email=?
    AND (workos_user_id IS NULL OR workos_user_id=?) RETURNING id`)
    .bind(userId, id, member.email, userId)
    .first();
  if (!found) await removeMembership(ctx, organizationId, userId);
}

async function removeMembership(
  { db, client }: SyncContext,
  organizationId: string,
  userId: string,
) {
  const present = await db
    .prepare(`SELECT 1 FROM members m JOIN organizations o ON o.id=m.org_id
    JOIN accounts a ON a.email=lower(m.email) WHERE o.workos_org_id=? AND a.workos_user_id=?`)
    .bind(organizationId, userId)
    .first();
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

interface Job {
  id: number;
  action: "org" | "user" | "member" | "remove";
  record_id: string;
  remote_org: string | null;
}

export async function syncWorkOS(ctx: SyncContext) {
  const { db } = ctx;
  // Lease a small batch. A terminated Worker leaves its jobs available for retry.
  const batch = await db
    .prepare(`UPDATE workos_sync SET next_attempt=unixepoch()+180, attempts=attempts+1
    WHERE id IN (SELECT id FROM workos_sync WHERE next_attempt<=unixepoch() ORDER BY id LIMIT 10)
    RETURNING id,action,record_id,remote_org`)
    .all<Job>();
  let failed = 0;
  for (const job of batch.results.sort((a, b) => a.id - b.id)) {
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
      await db.prepare("DELETE FROM workos_sync WHERE id=?").bind(job.id).run();
    } catch (err) {
      failed++;
      console.warn("WorkOS sync deferred", job.action, err instanceof Error ? err.name : "unknown");
      await db
        .prepare(
          "UPDATE workos_sync SET next_attempt=unixepoch()+min(3600,30*(1 << min(attempts,7))) WHERE id=?",
        )
        .bind(job.id)
        .run();
    }
  }
  return { processed: batch.results.length, failed };
}
