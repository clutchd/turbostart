import {
  MACHINE_TIERS,
  MACHINE_TIER_SPECS,
  type MachineTier,
  type OrganizationKind,
  isSubscriptionEntitled,
} from "@turbostart/core";
import { databaseFields, type DatabaseRow } from "@turbostart/core/fields";
import { onboardingSessions, organizations, subscriptionCheckouts } from "@turbostart/core/schema";
import { DrizzleQueryError, and, eq, exists, isNotNull, isNull, sql } from "drizzle-orm";
import * as Schema from "effect/Schema";
import { isEmailTransportConfigured, randomHex, resolveAppHost } from "./auth.ts";
import type { DashboardDeps } from "./dashboard-api.ts";
import type { Database } from "./database.ts";
import { runFullProvisioning } from "./onboarding.ts";

type CheckoutTeam = Pick<
  DatabaseRow<typeof organizations>,
  "id" | "kind" | "slug" | "owner_email" | "stripe_customer_id" | "stripe_subscription_id"
>;

interface ServerOrder {
  readonly handle: string;
  readonly displayName: string;
  readonly ownerEmail: string;
}

export type StripePrices = Record<MachineTier, Record<OrganizationKind, string | undefined>>;
export function priceFor(deps: DashboardDeps, kind: string, tier: MachineTier) {
  return deps.stripePrices?.[tier]?.[kind === "business" ? "business" : "personal"];
}

export function checkoutEnabled(deps: DashboardDeps) {
  return Boolean(
    deps.stripeApiKey &&
    MACHINE_TIERS.every(
      (tier) => deps.stripePrices?.[tier]?.personal && deps.stripePrices[tier].business,
    ) &&
    deps.stripeWebhookSecret &&
    deps.stripePortalConfigId &&
    (!deps.testEmails || deps.testEmails.length > 0) &&
    deps.sprites2ApiToken &&
    isEmailTransportConfigured({
      sendEmailBinding: deps.sendEmailBinding,
      sendingDomain: deps.emailSendingDomain,
      resendApiKey: deps.resendApiKey,
    }),
  );
}

const CreatedCheckout = Schema.Struct({ id: Schema.NonEmptyString, url: Schema.NonEmptyString });
const SessionStatus = Schema.Struct({ status: Schema.String, url: Schema.NullOr(Schema.String) });
const PaidCheckout = Schema.Struct({
  id: Schema.String,
  livemode: Schema.Boolean,
  mode: Schema.Literal("subscription"),
  status: Schema.Literal("complete"),
  payment_status: Schema.Literals(["paid", "no_payment_required"]),
  customer: Schema.NonEmptyString,
  subscription: Schema.Struct({
    id: Schema.NonEmptyString,
    status: Schema.Literals(["active", "trialing"]),
  }),
  metadata: Schema.Struct({ onboardingId: Schema.String, orgSlug: Schema.String }),
  line_items: Schema.Struct({
    data: Schema.Array(
      Schema.Struct({
        quantity: Schema.Number,
        price: Schema.Struct({
          id: Schema.String,
          currency: Schema.String,
          unit_amount: Schema.Number,
        }),
      }),
    ),
  }),
});

async function stripeSession(
  key: string,
  path: string,
  body?: URLSearchParams,
  idempotencyKey?: string,
) {
  const headers = new Headers({
    authorization: `Bearer ${key}`,
    "stripe-version": "2026-09-30.endive",
    "content-type": "application/x-www-form-urlencoded",
  });
  if (idempotencyKey) headers.set("idempotency-key", idempotencyKey);
  const res = await fetch("https://api.stripe.com/v1/checkout/sessions" + path, {
    method: body ? "POST" : "GET",
    headers,
    body,
  });
  if (!res.ok) throw new Error(`Stripe Checkout request failed (${res.status}).`);
  const data: unknown = await res.json();
  return data;
}

export async function releaseExpiredCheckout(db: Database, sessionId: string) {
  await db.batch([
    db
      .update(subscriptionCheckouts)
      .set({ expiredAt: new Date().toISOString() })
      .where(
        and(
          eq(subscriptionCheckouts.stripeSessionId, sessionId),
          isNull(subscriptionCheckouts.paidAt),
          isNull(subscriptionCheckouts.expiredAt),
        ),
      ),
    db
      .delete(onboardingSessions)
      .where(
        and(
          eq(onboardingSessions.stripeSessionId, sessionId),
          eq(onboardingSessions.status, "awaiting_payment"),
        ),
      ),
  ]);
}

export async function startCheckout(
  deps: DashboardDeps,
  team: CheckoutTeam,
  items: readonly ServerOrder[],
  fromHome: boolean,
  tier: MachineTier = "starter",
) {
  const key = deps.stripeApiKey;
  const price = priceFor(deps, team.kind, tier);
  if (deps.testEmails && !deps.testEmails.includes(team.owner_email)) {
    return {
      status: 403,
      body: { error: "This preview uses test payments. Visit turbostart.dev to subscribe." },
    };
  }
  if (!key || !price || !checkoutEnabled(deps)) {
    return {
      status: 503,
      body: { error: "Checkout is unavailable right now. Please try again later." },
    };
  }
  if (team.stripe_subscription_id) {
    return {
      status: 409,
      body: { error: "This workspace already has a subscription. Manage it from your dashboard." },
    };
  }
  const db = deps.db;
  const open = await db
    .select({ stripe_session_id: subscriptionCheckouts.stripeSessionId })
    .from(subscriptionCheckouts)
    .where(
      and(
        eq(subscriptionCheckouts.orgId, team.id),
        isNull(subscriptionCheckouts.paidAt),
        isNull(subscriptionCheckouts.expiredAt),
      ),
    )
    .limit(1)
    .get();
  const dashboard = `https://${resolveAppHost(deps.baseDomain, deps.stage)}/dashboard`;
  const conflict = {
    status: 409,
    body: {
      error:
        "This address or workspace is already in use. Check your dashboard before trying again.",
    },
  };
  const unavailable = {
    status: 502,
    body: { error: "We couldn’t open Stripe Checkout. Try again in a moment." },
  };
  try {
    if (open) {
      const path = "/" + encodeURIComponent(open.stripe_session_id);
      const current = Schema.decodeUnknownSync(SessionStatus)(await stripeSession(key, path));
      if (current.status === "complete") return conflict;
      if (current.status === "open") {
        const pending = await db
          .select(databaseFields(onboardingSessions))
          .from(onboardingSessions)
          .where(eq(onboardingSessions.stripeSessionId, open.stripe_session_id))
          .all();
        if (
          current.url &&
          pending.length === items.length &&
          pending.every((s) => s.machine_tier === tier) &&
          items.every((item) =>
            pending.some((s) => s.handle === item.handle && s.owner_email === item.ownerEmail),
          )
        ) {
          return {
            status: 200,
            body: {
              mode: "checkout",
              checkoutUrl: current.url,
              count: items.length,
              onboardingId: pending[0]?.id,
            },
          };
        }
        await stripeSession(key, path + "/expire", new URLSearchParams());
      } else if (current.status !== "expired") return conflict;
      await releaseExpiredCheckout(db, open.stripe_session_id);
    }

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const params = deps.commerce
      ? deps.commerce.checkout({
          id,
          org: team.slug,
          tier,
          price,
          quantity: items.length,
          home: fromHome,
          handle: items[0]!.handle,
          customer: team.stripe_customer_id ?? "",
          subscription: "",
          email: team.owner_email,
          now: Math.floor(Date.now() / 1000),
        })
      : new URLSearchParams({
          mode: "subscription",
          allow_promotion_codes: "true",
          "line_items[0][price]": price,
          "line_items[0][quantity]": String(items.length),
          expires_at: String(Math.floor(Date.now() / 1000) + 1860),
          success_url: dashboard + "?checkout=success&session_id={CHECKOUT_SESSION_ID}",
          cancel_url: fromHome
            ? `https://${resolveAppHost(deps.baseDomain, deps.stage)}/?canceled=1&handle=${items[0]?.handle}&tier=${tier}`
            : dashboard + "?canceled=1",
          "metadata[onboardingId]": id,
          "metadata[machineTier]": tier,
          "metadata[orgSlug]": team.slug,
          "subscription_data[metadata][orgSlug]": team.slug,
          ...(team.stripe_customer_id
            ? { customer: team.stripe_customer_id }
            : { customer_email: team.owner_email }),
        });
    const checkout = Schema.decodeUnknownSync(CreatedCheckout)(
      await stripeSession(key, "", params, id),
    );
    try {
      await db.batch([
        db.insert(subscriptionCheckouts).values({
          id,
          orgId: sql`(${db
            .select({ id: organizations.id })
            .from(organizations)
            .where(
              and(eq(organizations.id, team.id), isNull(organizations.stripeSubscriptionId)),
            )})`,
          stripeSessionId: checkout.id,
          createdAt: now,
        }),
        ...items.map((item, index) =>
          db.insert(onboardingSessions).values({
            id: index === 0 ? id : crypto.randomUUID(),
            accessToken: randomHex(24),
            handle: item.handle,
            displayName: item.displayName,
            ownerEmail: item.ownerEmail,
            orgSlug: team.slug,
            plan: team.kind,
            machineTier: tier,
            stripeSessionId: checkout.id,
            status: "awaiting_payment",
            createdAt: now,
            updatedAt: now,
          }),
        ),
      ]);
    } catch (error) {
      // A concurrent checkout may have reserved the same address. Never return an untracked URL.
      await stripeSession(
        key,
        "/" + encodeURIComponent(checkout.id) + "/expire",
        new URLSearchParams(),
      ).catch(() => undefined);
      const cause = error instanceof DrizzleQueryError ? error.cause : error;
      if (cause instanceof Error && /constraint/i.test(cause.message)) return conflict;
      return unavailable;
    }
    return {
      status: 201,
      body: { mode: "checkout", count: items.length, onboardingId: id, checkoutUrl: checkout.url },
    };
  } catch {
    return unavailable;
  }
}

export async function fulfillCheckout(
  deps: DashboardDeps,
  sessionId: string,
  caller?: { email: string; teams: readonly { id: string }[] },
) {
  const { db, stripeApiKey } = deps;
  const order = await db
    .select({
      checkout_id: subscriptionCheckouts.id,
      paid_at: subscriptionCheckouts.paidAt,
      id: organizations.id,
      kind: organizations.kind,
      slug: organizations.slug,
      owner_email: organizations.ownerEmail,
      stripe_customer_id: organizations.stripeCustomerId,
      stripe_subscription_id: organizations.stripeSubscriptionId,
      subscription_status: organizations.subscriptionStatus,
    })
    .from(subscriptionCheckouts)
    .innerJoin(organizations, eq(organizations.id, subscriptionCheckouts.orgId))
    .where(
      and(
        eq(subscriptionCheckouts.stripeSessionId, sessionId),
        isNull(subscriptionCheckouts.expiredAt),
      ),
    )
    .limit(1)
    .get();
  if (!order) return null;
  if (
    caller &&
    (order.owner_email !== caller.email || !caller.teams.some((team) => team.id === order.id))
  )
    return null;
  const sessions = await db
    .select(databaseFields(onboardingSessions))
    .from(onboardingSessions)
    .where(eq(onboardingSessions.stripeSessionId, sessionId))
    .all();
  const tier = sessions[0]?.machine_tier;
  if (!tier || sessions.some((s) => s.org_slug !== order.slug || s.machine_tier !== tier))
    return null;
  if (!order.paid_at) {
    if (!stripeApiKey) throw new Error("Stripe is not configured.");
    const raw = await stripeSession(
      stripeApiKey,
      "/" + encodeURIComponent(sessionId) + "?expand[]=line_items&expand[]=subscription",
    );
    if (!Schema.is(PaidCheckout)(raw)) return null;
    if (
      deps.commerce &&
      !deps.commerce.verify({
        id: order.checkout_id,
        org: order.slug,
        tier,
        price: priceFor(deps, order.kind, tier) ?? "",
        quantity: sessions.length,
        customer: order.stripe_customer_id ?? "",
        subscription: order.stripe_subscription_id ?? "",
        session: sessionId,
        paid: raw,
      })
    )
      return null;
    const line = raw.line_items.data[0];
    if (
      raw.id !== sessionId ||
      raw.livemode !== /^(sk|rk)_live_/.test(stripeApiKey) ||
      raw.metadata.onboardingId !== order.checkout_id ||
      raw.metadata.orgSlug !== order.slug ||
      (order.stripe_customer_id && order.stripe_customer_id !== raw.customer) ||
      (order.stripe_subscription_id && order.stripe_subscription_id !== raw.subscription.id) ||
      raw.line_items.data.length !== 1 ||
      line?.quantity !== sessions.length ||
      line.price.id !== priceFor(deps, order.kind, tier) ||
      line.price.currency !== "usd" ||
      line.price.unit_amount !== MACHINE_TIER_SPECS[tier].monthlyPriceUsdCents
    )
      return null;

    const now = new Date().toISOString();
    // Only one delivery (the redirect or a webhook) can transition each pending row.
    const [, , ...claimed] = await db.batch([
      db
        .update(organizations)
        .set({
          stripeCustomerId: raw.customer,
          stripeSubscriptionId: raw.subscription.id,
          subscriptionStatus: raw.subscription.status,
          defaultMachineTier: tier,
          updatedAt: now,
        })
        .where(
          and(
            eq(organizations.id, order.id),
            isNull(organizations.stripeSubscriptionId),
            exists(
              db
                .select({ one: sql`1` })
                .from(subscriptionCheckouts)
                .where(
                  and(
                    eq(subscriptionCheckouts.id, order.checkout_id),
                    isNull(subscriptionCheckouts.paidAt),
                    isNull(subscriptionCheckouts.expiredAt),
                  ),
                ),
            ),
          ),
        ),
      db
        .update(subscriptionCheckouts)
        .set({ paidAt: now })
        .where(
          and(
            eq(subscriptionCheckouts.id, order.checkout_id),
            isNull(subscriptionCheckouts.paidAt),
            isNull(subscriptionCheckouts.expiredAt),
            exists(
              db
                .select({ one: sql`1` })
                .from(organizations)
                .where(
                  and(
                    eq(organizations.id, order.id),
                    eq(organizations.stripeSubscriptionId, raw.subscription.id),
                  ),
                ),
            ),
          ),
        ),
      ...sessions.map((s) =>
        db
          .update(onboardingSessions)
          .set({ status: "creating_sprite", updatedAt: now })
          .where(
            and(
              eq(onboardingSessions.id, s.id),
              eq(onboardingSessions.status, "awaiting_payment"),
              exists(
                db
                  .select({ one: sql`1` })
                  .from(subscriptionCheckouts)
                  .where(
                    and(
                      eq(subscriptionCheckouts.id, order.checkout_id),
                      isNotNull(subscriptionCheckouts.paidAt),
                    ),
                  ),
              ),
            ),
          ),
      ),
    ]);
    const assigned = sessions.filter((_, i) => claimed[i]?.meta.changes);
    if (assigned.length && (deps.sprites2ApiToken || deps.flyApiToken)) {
      const provision = Promise.all(assigned.map(({ id }) => runFullProvisioning(id, deps)));
      if (deps.scheduleBackground) deps.scheduleBackground(provision);
      else await provision;
    }
  } else if (!isSubscriptionEntitled(order.subscription_status)) return null;
  const first = sessions[0];
  const fulfillment: CheckoutFulfillment = {
    count: sessions.length,
    handles: sessions.map((s) => s.handle),
    teamSlug: order.slug,
  };
  if (caller && sessions.length === 1 && first?.owner_email === caller.email) {
    fulfillment.setup = { id: first.id, token: first.access_token };
  }
  return fulfillment;
}

interface CheckoutFulfillment {
  count: number;
  handles: string[];
  teamSlug: string;
  setup?: { id: string; token: string };
}
