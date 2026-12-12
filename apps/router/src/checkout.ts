import type * as cf from "@cloudflare/workers-types";
import {
  MACHINE_TIER_SPECS,
  isSubscriptionEntitled,
  type SubscriptionStatus,
} from "@turbostart/core";
import * as Schema from "effect/Schema";
import {
  isEmailTransportConfigured,
  normalizeEmail,
  randomHex,
  resolveAppHost,
  sendServerReadyEmail,
} from "./auth.ts";
import type { DashboardDeps } from "./dashboard-api.ts";
import { type OnboardingSessionRow, runFullProvisioning } from "./onboarding.ts";

interface CheckoutTeam {
  readonly id: string;
  readonly kind: string;
  readonly slug: string;
  readonly owner_email: string;
  readonly stripe_customer_id: string | null;
  readonly stripe_subscription_id: string | null;
}

interface ServerOrder {
  readonly handle: string;
  readonly displayName: string;
  readonly ownerEmail: string;
}

export function checkoutEnabled(deps: DashboardDeps) {
  return Boolean(
    deps.stripeApiKey &&
    deps.stripePriceId &&
    deps.stripeWebhookSecret &&
    deps.stripePortalConfigId &&
    (!deps.testEmails || deps.testEmails.length > 0) &&
    (deps.sprites2ApiToken || deps.flyApiToken) &&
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
  const res = await fetch("https://api.stripe.com/v1/checkout/sessions" + path, {
    method: body ? "POST" : "GET",
    headers: {
      authorization: `Bearer ${key}`,
      "stripe-version": "2026-09-30.endive",
      "content-type": "application/x-www-form-urlencoded",
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    },
    body,
  });
  if (!res.ok) throw new Error(`Stripe Checkout request failed (${res.status}).`);
  const data: unknown = await res.json();
  return data;
}

export async function releaseExpiredCheckout(db: cf.D1Database, sessionId: string) {
  await db.batch([
    db
      .prepare(
        "UPDATE subscription_checkouts SET expired_at = ? WHERE stripe_session_id = ? AND paid_at IS NULL AND expired_at IS NULL",
      )
      .bind(new Date().toISOString(), sessionId),
    db
      .prepare(
        "DELETE FROM onboarding_sessions WHERE stripe_session_id = ? AND status = 'awaiting_payment'",
      )
      .bind(sessionId),
  ]);
}

export async function startCheckout(
  deps: DashboardDeps,
  team: CheckoutTeam,
  items: readonly ServerOrder[],
  fromHome: boolean,
) {
  const key = deps.stripeApiKey;
  const price = team.kind === "business" ? deps.stripeTeamPriceId : deps.stripePriceId;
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
    .prepare(
      "SELECT stripe_session_id FROM subscription_checkouts WHERE org_id = ? AND paid_at IS NULL AND expired_at IS NULL",
    )
    .bind(team.id)
    .first<{ stripe_session_id: string }>();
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
          .prepare("SELECT * FROM onboarding_sessions WHERE stripe_session_id = ?")
          .bind(open.stripe_session_id)
          .all<OnboardingSessionRow>();
        if (
          current.url &&
          pending.results.length === items.length &&
          items.every((item) =>
            pending.results.some(
              (s) => s.handle === item.handle && s.owner_email === item.ownerEmail,
            ),
          )
        ) {
          return {
            status: 200,
            body: {
              mode: "checkout",
              checkoutUrl: current.url,
              count: items.length,
              onboardingId: pending.results[0]?.id,
            },
          };
        }
        await stripeSession(key, path + "/expire", new URLSearchParams());
      } else if (current.status !== "expired") return conflict;
      await releaseExpiredCheckout(db, open.stripe_session_id);
    }

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const params = new URLSearchParams({
      mode: "subscription",
      allow_promotion_codes: "true",
      "line_items[0][price]": price,
      "line_items[0][quantity]": String(items.length),
      expires_at: String(Math.floor(Date.now() / 1000) + 1860),
      success_url: dashboard + "?checkout=success&session_id={CHECKOUT_SESSION_ID}",
      cancel_url: fromHome
        ? `https://${resolveAppHost(deps.baseDomain, deps.stage)}/?canceled=1&handle=${items[0]?.handle}`
        : dashboard + "?canceled=1",
      "metadata[onboardingId]": id,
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
        db
          .prepare(`INSERT INTO subscription_checkouts (id, org_id, stripe_session_id, created_at)
          VALUES (?, (SELECT id FROM organizations WHERE id = ? AND stripe_subscription_id IS NULL), ?, ?)`)
          .bind(id, team.id, checkout.id, now),
        ...items.map((item, index) =>
          db
            .prepare(`INSERT INTO onboarding_sessions
          (id, access_token, handle, display_name, owner_email, org_slug, plan, stripe_session_id, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_payment', ?, ?)`)
            .bind(
              index === 0 ? id : crypto.randomUUID(),
              randomHex(24),
              item.handle,
              item.displayName,
              item.ownerEmail,
              team.slug,
              fromHome ? "personal" : "business",
              checkout.id,
              now,
              now,
            ),
        ),
      ]);
    } catch (error) {
      // A concurrent checkout may have reserved the same address. Never return an untracked URL.
      await stripeSession(
        key,
        "/" + encodeURIComponent(checkout.id) + "/expire",
        new URLSearchParams(),
      ).catch(() => undefined);
      if (error instanceof Error && error.message.includes("constraint")) return conflict;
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
  callerEmail?: string,
) {
  const { db, stripeApiKey } = deps;
  const order = await db
    .prepare(`SELECT c.id AS checkout_id, c.paid_at, o.id, o.kind, o.slug, o.name, o.owner_email, o.stripe_customer_id, o.stripe_subscription_id, o.subscription_status
    FROM subscription_checkouts c JOIN organizations o ON o.id = c.org_id
    WHERE c.stripe_session_id = ? AND c.expired_at IS NULL`)
    .bind(sessionId)
    .first<
      CheckoutTeam & {
        checkout_id: string;
        paid_at: string | null;
        name: string;
        subscription_status: SubscriptionStatus;
      }
    >();
  if (!order || (callerEmail && order.owner_email !== callerEmail)) return null;
  const { results: sessions } = await db
    .prepare("SELECT * FROM onboarding_sessions WHERE stripe_session_id = ?")
    .bind(sessionId)
    .all<OnboardingSessionRow>();
  if (!sessions.length || sessions.some((s) => s.org_slug !== order.slug)) return null;
  if (!order.paid_at) {
    if (!stripeApiKey) throw new Error("Stripe is not configured.");
    const raw = await stripeSession(
      stripeApiKey,
      "/" + encodeURIComponent(sessionId) + "?expand[]=line_items&expand[]=subscription",
    );
    if (!Schema.is(PaidCheckout)(raw)) return null;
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
      line.price.id !== (order.kind === "business" ? deps.stripeTeamPriceId : deps.stripePriceId) ||
      line.price.currency !== "usd" ||
      line.price.unit_amount !== MACHINE_TIER_SPECS.starter.monthlyPriceUsdCents
    )
      return null;

    const now = new Date().toISOString();
    // Only one delivery (the redirect or a webhook) can transition each pending row.
    const [, , ...claimed] = await db.batch([
      db
        .prepare(`UPDATE organizations SET stripe_customer_id = ?, stripe_subscription_id = ?, subscription_status = ?, updated_at = ?
        WHERE id = ? AND stripe_subscription_id IS NULL AND EXISTS
          (SELECT 1 FROM subscription_checkouts WHERE id = ? AND paid_at IS NULL AND expired_at IS NULL)`)
        .bind(
          raw.customer,
          raw.subscription.id,
          raw.subscription.status,
          now,
          order.id,
          order.checkout_id,
        ),
      db
        .prepare(`UPDATE subscription_checkouts SET paid_at = ? WHERE id = ? AND paid_at IS NULL AND expired_at IS NULL
        AND EXISTS (SELECT 1 FROM organizations WHERE id = ? AND stripe_subscription_id = ?)`)
        .bind(now, order.checkout_id, order.id, raw.subscription.id),
      ...sessions.map((s) =>
        db
          .prepare(`UPDATE onboarding_sessions SET status = 'creating_sprite', updated_at = ?
        WHERE id = ? AND status = 'awaiting_payment' AND EXISTS (SELECT 1 FROM subscription_checkouts WHERE id = ? AND paid_at IS NOT NULL)`)
          .bind(now, s.id, order.checkout_id),
      ),
    ]);
    const assigned = sessions.filter((_, i) => claimed[i]?.meta.changes);
    if (assigned.length && (deps.sprites2ApiToken || deps.flyApiToken)) {
      const transport = {
        sendEmailBinding: deps.sendEmailBinding,
        sendingDomain: deps.emailSendingDomain,
        resendApiKey: deps.resendApiKey,
      };
      const provision = Promise.all(
        assigned.map(async (session) => {
          const finished = await runFullProvisioning(session.id, deps);
          const ownServer = normalizeEmail(session.owner_email) === order.owner_email;
          if (
            finished.status !== "ready" ||
            !isEmailTransportConfigured(transport) ||
            (sessions.length > 1 && ownServer)
          )
            return;
          await sendServerReadyEmail({
            transport,
            toEmail: session.owner_email,
            invitedByEmail: ownServer ? undefined : order.owner_email,
            teamName: order.name,
            handle: session.handle,
            publicUrl: `https://${session.handle}.${deps.baseDomain}`,
            baseDomain: deps.baseDomain,
            appHost: resolveAppHost(deps.baseDomain, deps.stage),
          });
        }),
      );
      if (deps.scheduleBackground) deps.scheduleBackground(provision);
      else await provision;
    }
  } else if (!isSubscriptionEntitled(order.subscription_status)) return null;
  const first = sessions[0];
  return {
    count: sessions.length,
    handles: sessions.map((s) => s.handle),
    teamSlug: order.slug,
    ...(callerEmail && sessions.length === 1 && first?.owner_email === callerEmail
      ? { setup: { id: first.id, token: first.access_token } }
      : {}),
  };
}
