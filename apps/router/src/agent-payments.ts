import { MACHINE_TIER_SPECS, MachineTier, validateHandle } from "@turbostart/core";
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
import { teamsFor } from "./team-access.ts";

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
type Team = {
  readonly id: string;
  readonly slug: string;
  readonly kind: string;
  readonly owner_email: string;
  readonly stripe_subscription_id: string | null;
  readonly subscription_status: string;
};
interface Approval extends Team {
  readonly approval_id: string;
  readonly key_id: string;
  readonly key_name: string;
  readonly status: "pending" | "processing" | "checkout" | "provisioning" | "rejected" | "failed";
  readonly request_json: string;
  readonly expires_at: number;
  readonly expired_at: string | null;
  readonly paid_at: string | null;
}
type Result = { status: number; body: unknown };
const missing = { status: 404, body: { error: "Approval not found or access has been revoked." } };
const conflict = {
  status: 409,
  body: {
    error: "This request is no longer valid. Check the workspace before requesting another order.",
  },
};

// Repeat the grant and ownership checks in the atomic claim. Revoking a key invalidates
// outstanding links even if the owner still has a review page open.
const grant = `FROM agent_keys k
 JOIN accounts a ON a.id=k.account_id
 JOIN organizations o ON o.id=k.org_id AND lower(o.owner_email)=a.email`;
const authorized = `a.id=? AND a.email=? AND (? IS NULL OR o.workos_org_id=?)
 AND k.revoked_at IS NULL AND k.expires_at > unixepoch()
 AND EXISTS (SELECT 1 FROM json_each(k.scopes) WHERE value='provision')`;

function identity(account: AuthenticatedAccount) {
  const org = account.workosOrgId ?? null;
  return [account.id, account.email, org, org];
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
  const approval = await deps.db
    .prepare(`SELECT o.id, o.slug, o.kind, o.owner_email, o.stripe_subscription_id, o.subscription_status,
    p.id AS approval_id, p.status, p.request_json, p.expires_at, k.id AS key_id, k.name AS key_name, c.paid_at, c.expired_at
    ${grant} JOIN agent_approvals p ON p.key_id=k.id AND p.org_id=o.id
    LEFT JOIN subscription_checkouts c ON c.id=p.checkout_id AND c.org_id=o.id
    WHERE ${authorized} AND p.id=?`)
    .bind(...identity(account), id)
    .first<Approval>();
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
  await deps.db.batch([
    deps.db.prepare("DELETE FROM agent_approvals WHERE expires_at < unixepoch() - 604800"),
    deps.db
      .prepare(`INSERT INTO agent_approvals (id,org_id,key_id,request_json,status,created_at,expires_at)
      SELECT ?,o.id,k.id,?,'pending',unixepoch(),min(k.expires_at,unixepoch()+?)
      ${grant} WHERE ${authorized} AND k.id=? AND o.id=? AND o.slug=? AND o.stripe_subscription_id IS ? AND o.subscription_status=?
      AND NOT EXISTS (SELECT 1 FROM agent_approvals WHERE key_id=k.id AND request_json=? AND status='pending' AND expires_at>unixepoch())
      AND (SELECT count(*) FROM agent_approvals WHERE key_id=k.id AND status='pending' AND expires_at>unixepoch()) < ?`)
      .bind(
        id,
        json,
        reviewSeconds,
        ...identity(account),
        agent.id,
        team.id,
        team.slug,
        order.subscriptionId,
        order.subscriptionStatus,
        json,
        maxPending,
      ),
  ]);
  const pending = await deps.db
    .prepare(
      `SELECT id FROM agent_approvals WHERE key_id=? AND org_id=? AND request_json=? AND status='pending' AND expires_at>unixepoch()`,
    )
    .bind(agent.id, team.id, json)
    .first<{ id: string }>();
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
  const claimed = await deps.db
    .prepare(`UPDATE agent_approvals SET status=?
    WHERE id=? AND status='pending' AND expires_at>unixepoch() AND EXISTS (
      SELECT 1 ${grant} WHERE ${authorized} AND k.id=agent_approvals.key_id AND o.id=agent_approvals.org_id
      AND o.slug=? AND o.stripe_subscription_id IS ? AND o.subscription_status=?
      AND (?='reject' OR EXISTS (SELECT 1 FROM json_each(k.scopes) WHERE value='members')
        OR NOT EXISTS (
          SELECT 1 FROM json_each(agent_approvals.request_json,'$.servers') item
          WHERE json_extract(item.value,'$.ownerEmail')<>a.email
            AND NOT EXISTS (SELECT 1 FROM members m WHERE m.org_id=o.id
              AND lower(m.email)=json_extract(item.value,'$.ownerEmail'))
        )))`)
    .bind(
      decision === "approve" ? "processing" : "rejected",
      approval.approval_id,
      ...identity(account),
      approval.slug,
      approval.stripe_subscription_id,
      approval.subscription_status,
      decision,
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
      .prepare(
        `UPDATE agent_approvals SET status=?, checkout_id=coalesce((
          SELECT c.id FROM subscription_checkouts c JOIN onboarding_sessions s
          ON c.stripe_session_id=s.stripe_session_id
          WHERE s.id=? AND c.org_id=agent_approvals.org_id
        ), ?) WHERE id=? AND status='processing'`,
      )
      .bind(status, checkoutId, checkoutId, approval.approval_id)
      .run();
  }
  return {
    status: 502,
    body: { error: "Could not confirm the order. Check the dashboard before retrying." },
  };
}
