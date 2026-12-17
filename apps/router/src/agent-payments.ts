import { type AgentScope, MACHINE_TIER_SPECS, MachineTier, validateHandle } from "@turbostart/core";
import {
  accounts,
  agentApprovals,
  agentKeys,
  members,
  onboardingSessions,
  organizations,
  subscriptionCheckouts,
} from "@turbostart/core/schema";
import { and, eq, exists, gt, isNull, lt, ne, notExists, or, sql } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  type AuthenticatedAccount,
  normalizeEmail,
  readSessionCookie,
  resolveAppHost,
} from "./auth.ts";
import { checkoutEnabled, priceFor } from "./checkout.ts";
import type { DashboardDeps } from "./dashboard-api.ts";
import type { Database } from "./database.ts";
import { teamsFor, type TeamRow } from "./team-access.ts";

const reviewSeconds = 10 * 60;
const maxPending = 20;
const Order = Schema.Struct({
  slug: Schema.String,
  owner: Schema.String,
  tier: MachineTier,
  unitAmountCents: Schema.Number,
  priceId: Schema.NonEmptyString,
  subscriptionId: Schema.NullOr(Schema.String),
  subscriptionStatus: Schema.String,
  sendInvite: Schema.Boolean,
  servers: Schema.Array(
    Schema.Struct({ handle: Schema.String, displayName: Schema.String, ownerEmail: Schema.String }),
  ),
});
const OwnerOrderResponse = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("checkout"), onboardingId: Schema.String }),
  Schema.Struct({ mode: Schema.Literal("prorated") }),
]);

type Order = typeof Order.Type;
type Team = Pick<
  TeamRow,
  "id" | "slug" | "kind" | "owner_email" | "stripe_subscription_id" | "subscription_status"
>;
type Approval = NonNullable<Awaited<ReturnType<typeof lookup>>>;
type Result = { status: number; body: unknown };
const missing = { status: 404, body: { error: "Approval not found or access has been revoked." } };
const conflict = {
  status: 409,
  body: {
    error: "This request is no longer valid. Check the workspace before requesting another order.",
  },
};

function hasScope(
  db: Database,
  scopes: AnySQLiteColumn<{ data: string; name: "scopes" }>,
  scope: AgentScope,
) {
  return exists(
    db
      .select({ one: sql`1` })
      .from(sql`json_each(${scopes})`)
      .where(eq(sql<string>`value`, scope)),
  );
}

// Repeat the grant and ownership checks in the atomic claim. Revoking a key invalidates
// outstanding links even if the owner still has a review page open.
function authorizedKeys(deps: DashboardDeps, account: AuthenticatedAccount) {
  return deps.db
    .select({
      id: agentKeys.id,
      orgId: agentKeys.orgId,
      name: agentKeys.name,
      scopes: agentKeys.scopes,
      expiresAt: agentKeys.expiresAt,
      slug: organizations.slug,
      kind: organizations.kind,
      owner: organizations.ownerEmail,
      email: accounts.email,
      subscription: organizations.stripeSubscriptionId,
      status: organizations.subscriptionStatus,
    })
    .from(agentKeys)
    .innerJoin(accounts, eq(accounts.id, agentKeys.accountId))
    .innerJoin(
      organizations,
      and(
        eq(organizations.id, agentKeys.orgId),
        eq(sql<string>`lower(${organizations.ownerEmail})`, accounts.email),
      ),
    )
    .where(
      and(
        eq(accounts.id, account.id),
        eq(accounts.email, account.email),
        account.workosOrgId != null
          ? eq(organizations.workosOrgId, account.workosOrgId)
          : undefined,
        isNull(agentKeys.revokedAt),
        gt(agentKeys.expiresAt, sql`unixepoch()`),
        hasScope(deps.db, agentKeys.scopes, "provision"),
      ),
    )
    .as("authorized_keys");
}

function describe(deps: DashboardDeps, approval: Approval, order: Order, interactive: boolean) {
  let status: Approval["status"] | "expired" = approval.status;
  if (status === "pending" && approval.expires_at * 1000 <= Date.now()) status = "expired";
  if (status === "checkout") {
    if (approval.paid_at) status = "provisioning";
    else if (approval.expired_at) status = "expired";
  }
  return {
    mode: "approval",
    approvalId: approval.approval_id,
    approvalUrl: `https://${resolveAppHost(deps.baseDomain, deps.stage)}/dashboard?approval=${approval.approval_id}`,
    status,
    workspace: order.slug,
    requestedBy: approval.key_name,
    machineTier: order.tier,
    servers: order.servers.map(({ handle, ownerEmail }) =>
      interactive ? { handle, ownerEmail } : { handle },
    ),
    sendInvite: order.sendInvite || order.servers.some((item) => item.ownerEmail !== order.owner),
    quantity: order.servers.length,
    unitAmountCents: order.unitAmountCents,
    monthlyIncreaseCents: order.unitAmountCents * order.servers.length,
    currency: "usd",
    billing: order.subscriptionId ? "proration" : "checkout",
    expiresAt: new Date(approval.expires_at * 1000).toISOString(),
  };
}

async function lookup(deps: DashboardDeps, account: AuthenticatedAccount, id: string) {
  const keys = authorizedKeys(deps, account);
  const approval = await deps.db
    .select({
      id: keys.orgId,
      slug: keys.slug,
      kind: keys.kind,
      owner_email: keys.owner,
      stripe_subscription_id: keys.subscription,
      subscription_status: keys.status,
      approval_id: agentApprovals.id,
      status: agentApprovals.status,
      request_json: agentApprovals.requestJson,
      expires_at: agentApprovals.expiresAt,
      key_id: keys.id,
      key_name: keys.name,
      paid_at: subscriptionCheckouts.paidAt,
      expired_at: subscriptionCheckouts.expiredAt,
    })
    .from(keys)
    .innerJoin(
      agentApprovals,
      and(eq(agentApprovals.keyId, keys.id), eq(agentApprovals.orgId, keys.orgId)),
    )
    .leftJoin(
      subscriptionCheckouts,
      and(
        eq(subscriptionCheckouts.id, agentApprovals.checkoutId),
        eq(subscriptionCheckouts.orgId, keys.orgId),
      ),
    )
    .where(eq(agentApprovals.id, id))
    .limit(1)
    .get();
  if (!approval) return null;
  if (
    account.activeOrgIds &&
    !(await teamsFor(deps.db, account)).some((team) => team.id === approval.id)
  )
    return null;
  const agent = account.agent;
  if (
    agent &&
    (agent.id !== approval.key_id ||
      agent.teamId !== approval.id ||
      !agent.scopes.includes("provision"))
  )
    return null;
  return approval;
}

export async function createAgentApproval(
  deps: DashboardDeps,
  account: AuthenticatedAccount,
  team: Team,
  tier: MachineTier,
  servers: Order["servers"],
  sendInvite = false,
): Promise<Result> {
  const agent = account.agent;
  if (
    !agent?.scopes.includes("provision") ||
    agent.teamId !== team.id ||
    normalizeEmail(team.owner_email) !== account.email
  )
    return missing;
  const priceId = priceFor(deps, team.kind, tier);
  if (
    !priceId ||
    !deps.stripeApiKey ||
    !deps.sprites2ApiToken ||
    (!team.stripe_subscription_id && !checkoutEnabled(deps))
  ) {
    return { status: 503, body: { error: "Billing is unavailable for this workspace." } };
  }
  if (team.stripe_subscription_id && !["active", "trialing"].includes(team.subscription_status)) {
    return { status: 409, body: { error: "Update this workspace's subscription first." } };
  }
  if (deps.testEmails && !deps.testEmails.includes(account.email)) return missing;
  if (
    !servers.length ||
    servers.length > 10 ||
    servers.some(
      (s) =>
        !validateHandle(s.handle).ok || s.displayName.length > 128 || s.ownerEmail.length > 254,
    )
  ) {
    return { status: 400, body: { error: "Enter 1 to 10 valid server requests." } };
  }
  const order: Order = {
    slug: team.slug,
    owner: account.email,
    tier,
    unitAmountCents: MACHINE_TIER_SPECS[tier].monthlyPriceUsdCents,
    priceId,
    subscriptionId: team.stripe_subscription_id,
    subscriptionStatus: team.subscription_status,
    sendInvite,
    servers: servers.map(({ handle, displayName, ownerEmail }) => ({
      handle,
      displayName,
      ownerEmail,
    })),
  };
  const json = JSON.stringify(order);
  const id = crypto.randomUUID();
  // Retain recent decisions for status checks, bound pending requests, and reuse exact retries.
  const keys = authorizedKeys(deps, account);
  const active = and(
    eq(agentApprovals.keyId, keys.id),
    eq(agentApprovals.status, "pending"),
    gt(agentApprovals.expiresAt, sql`unixepoch()`),
  );
  await deps.db.batch([
    deps.db
      .delete(agentApprovals)
      .where(lt(agentApprovals.expiresAt, sql<number>`UNIXEPOCH() - 604800`)),
    deps.db.insert(agentApprovals).select(
      deps.db
        .select({
          id: sql`${id}`.as("id"),
          orgId: keys.orgId,
          keyId: keys.id,
          requestJson: sql`${json}`.as("request_json"),
          checkoutId: sql`null`.as("checkout_id"),
          status: sql`'pending'`.as("status"),
          createdAt: sql`unixepoch()`.as("created_at"),
          expiresAt: sql`min(${keys.expiresAt},unixepoch()+${reviewSeconds})`.as("expires_at"),
        })
        .from(keys)
        .where(
          and(
            eq(keys.id, agent.id),
            eq(keys.orgId, team.id),
            eq(keys.slug, team.slug),
            sql`${keys.subscription} is ${order.subscriptionId}`,
            eq(keys.status, team.subscription_status),
            notExists(
              deps.db
                .select({ id: agentApprovals.id })
                .from(agentApprovals)
                .where(and(active, eq(agentApprovals.requestJson, json))),
            ),
            lt(deps.db.$count(agentApprovals, active), maxPending),
          ),
        ),
    ),
  ]);
  const pending = await deps.db
    .select({ id: agentApprovals.id })
    .from(agentApprovals)
    .where(
      and(
        eq(agentApprovals.keyId, agent.id),
        eq(agentApprovals.orgId, team.id),
        eq(agentApprovals.requestJson, json),
        eq(agentApprovals.status, "pending"),
        gt(agentApprovals.expiresAt, sql`UNIXEPOCH()`),
      ),
    )
    .limit(1)
    .get();
  if (!pending)
    return {
      status: 409,
      body: { error: "Check the key, workspace and pending approvals before retrying." },
    };
  const approval = await lookup(deps, account, pending.id);
  return approval ? { status: 402, body: describe(deps, approval, order, false) } : missing;
}

export async function handleAgentApproval(
  request: Request,
  deps: DashboardDeps,
  account: AuthenticatedAccount,
  run: (order: Request) => Promise<Response | null>,
): Promise<Result> {
  const match = /^\/api\/agent\/approvals\/([a-f0-9-]{36})(?:\/(approve|reject))?$/.exec(
    new URL(request.url).pathname,
  );
  if (!match || request.method !== (match[2] ? "POST" : "GET")) return missing;
  const approval = await lookup(deps, account, match[1]!);
  if (!approval) return missing;
  const order = Schema.decodeUnknownSync(Order)(JSON.parse(approval.request_json));
  const summary = describe(deps, approval, order, !account.agent);
  const decision = match[2];
  if (!decision) return { status: 200, body: summary };

  const session = readSessionCookie(request, deps.stage);
  const origin = `https://${resolveAppHost(deps.baseDomain, deps.stage)}`;
  if (
    account.agent ||
    request.headers.has("authorization") ||
    !session?.value ||
    request.headers.get("origin") !== origin ||
    request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json"
  ) {
    return {
      status: 403,
      body: { error: "Only a signed-in workspace owner can review this order." },
    };
  }
  if (summary.status !== "pending") return conflict;
  if (
    decision === "approve" &&
    (approval.slug !== order.slug ||
      order.owner !== account.email ||
      order.subscriptionId !== approval.stripe_subscription_id ||
      order.subscriptionStatus !== approval.subscription_status ||
      order.priceId !== priceFor(deps, approval.kind, order.tier) ||
      order.unitAmountCents !== MACHINE_TIER_SPECS[order.tier].monthlyPriceUsdCents)
  )
    return {
      status: 409,
      body: { error: "Billing or workspace details changed. Request a new quote." },
    };

  // Recheck assignees before switching to owner permissions. A removed teammate
  // must not be silently reinvited by a key that cannot invite members.
  const keys = authorizedKeys(deps, account);
  const claimed = await deps.db
    .update(agentApprovals)
    .set({ status: decision === "approve" ? "processing" : "rejected" })
    .where(
      and(
        eq(agentApprovals.id, approval.approval_id),
        eq(agentApprovals.status, "pending"),
        gt(agentApprovals.expiresAt, sql`unixepoch()`),
        exists(
          deps.db
            .select({ id: keys.id })
            .from(keys)
            .where(
              and(
                eq(keys.id, agentApprovals.keyId),
                eq(keys.orgId, agentApprovals.orgId),
                eq(keys.slug, approval.slug),
                sql`${keys.subscription} is ${approval.stripe_subscription_id}`,
                eq(keys.status, approval.subscription_status),
                decision === "reject"
                  ? undefined
                  : or(
                      hasScope(deps.db, keys.scopes, "members"),
                      notExists(
                        deps.db
                          .select({ one: sql`1` })
                          .from(sql`json_each(${agentApprovals.requestJson},'$.servers') item`)
                          .where(
                            and(
                              ne(sql<string>`json_extract(item.value,'$.ownerEmail')`, keys.email),
                              notExists(
                                deps.db
                                  .select({ id: members.id })
                                  .from(members)
                                  .where(
                                    and(
                                      eq(members.orgId, keys.orgId),
                                      eq(
                                        sql<string>`lower(${members.email})`,
                                        sql`json_extract(item.value,'$.ownerEmail')`,
                                      ),
                                    ),
                                  ),
                              ),
                            ),
                          ),
                      ),
                    ),
              ),
            ),
        ),
      ),
    )
    .run();
  if (!claimed.meta.changes) return conflict;
  if (decision === "reject") return { status: 200, body: { status: "rejected" } };

  // Only the stored order crosses into the ordinary billing handler. No approval-body
  // fields or agent headers are forwarded. A checkout quote can never prorate.
  const ownerRequest = new Request(
    new URL(`/api/teams/${encodeURIComponent(order.slug)}/servers`, request.url).href,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        cookie: `${session.name}=${encodeURIComponent(session.value)}`,
      },
      body: JSON.stringify({
        machineTier: order.tier,
        servers: order.servers.map(({ handle, displayName, ownerEmail }) => ({
          handle,
          displayName,
          assigneeEmail: ownerEmail,
        })),
        sendInvite: order.sendInvite,
        confirmProration: !!order.subscriptionId,
      }),
    },
  );
  let status: Approval["status"] = "failed";
  let checkoutId: string | null = null;
  try {
    const response = await run(ownerRequest);
    if (response) {
      const body: unknown = await response.json();
      if (!response.ok) return { status: response.status, body };
      const parsed = Schema.decodeUnknownOption(OwnerOrderResponse)(body);
      if (Option.isSome(parsed)) {
        if (parsed.value.mode === "checkout") {
          status = "checkout";
          checkoutId = parsed.value.onboardingId;
        } else {
          status = "provisioning";
        }
        return { status: response.status, body };
      }
    }
  } catch {
    // A network failure after submission is ambiguous. Never replay automatically.
  } finally {
    // A resumed multi-server checkout can return any of its onboarding rows.
    await deps.db
      .update(agentApprovals)
      .set({
        status,
        checkoutId:
          checkoutId === null
            ? null
            : sql`coalesce((${deps.db
                .select({ id: subscriptionCheckouts.id })
                .from(subscriptionCheckouts)
                .innerJoin(
                  onboardingSessions,
                  eq(subscriptionCheckouts.stripeSessionId, onboardingSessions.stripeSessionId),
                )
                .where(
                  and(
                    eq(onboardingSessions.id, checkoutId),
                    eq(subscriptionCheckouts.orgId, agentApprovals.orgId),
                  ),
                )}), ${checkoutId})`,
      })
      .where(
        and(eq(agentApprovals.id, approval.approval_id), eq(agentApprovals.status, "processing")),
      )
      .run();
  }
  return {
    status: 502,
    body: { error: "Could not confirm the order. Check the dashboard before retrying." },
  };
}
