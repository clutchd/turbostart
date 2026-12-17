import { billingLocks, organizations } from "@turbostart/core/schema";
import { and, eq, lte, sql } from "drizzle-orm";
import * as Schema from "effect/Schema";
import { excluded, type Database } from "./database.ts";

const StripeSubscription = Schema.Struct({
  status: Schema.optionalKey(Schema.String),
  items: Schema.optionalKey(
    Schema.Struct({
      data: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          quantity: Schema.optionalKey(Schema.Number),
          price: Schema.Struct({ id: Schema.String }),
        }),
      ),
    }),
  ),
});

// A D1 batch cannot span Stripe requests. Claim the workspace and recheck the
// subscription snapshot in the same statement, then release before provisioning.
export async function acquireBillingLock(
  db: Database,
  team: {
    readonly id: string;
    readonly stripe_subscription_id: string | null;
    readonly subscription_status: typeof organizations.$inferSelect.subscriptionStatus;
  },
) {
  const token = crypto.randomUUID();
  const claimed = await db
    .insert(billingLocks)
    .select(
      db
        .select({
          orgId: organizations.id,
          token: sql`${token}`.as("token"),
          expiresAt: sql`unixepoch() + 120`.as("expires_at"),
        })
        .from(organizations)
        .where(
          and(
            eq(organizations.id, team.id),
            sql`${organizations.stripeSubscriptionId} is ${team.stripe_subscription_id}`,
            eq(organizations.subscriptionStatus, team.subscription_status),
          ),
        ),
    )
    .onConflictDoUpdate({
      target: billingLocks.orgId,
      set: { token: excluded(billingLocks.token), expiresAt: excluded(billingLocks.expiresAt) },
      setWhere: lte(billingLocks.expiresAt, sql`unixepoch()`),
    })
    .run();
  if (!claimed.meta.changes) return null;
  return () =>
    db
      .delete(billingLocks)
      .where(and(eq(billingLocks.orgId, team.id), eq(billingLocks.token, token)))
      .run();
}

export interface StripeProrationResult {
  readonly action: "incremented" | "decremented" | "canceled" | "skipped";
  readonly quantity: number;
  readonly detail: string;
}

export async function syncTeamStripeQuantity(input: {
  readonly stripeApiKey?: string;
  readonly stripeSubscriptionId: string | null;
  readonly nextQuantity: number;
  readonly requireActive?: boolean;
  readonly line?: { readonly priceId: string | undefined; readonly quantity: number };
}): Promise<StripeProrationResult> {
  if (!input.stripeSubscriptionId) {
    return {
      action: "skipped",
      quantity: input.nextQuantity,
      detail: "No Stripe subscription is attached to this workspace.",
    };
  }

  if (!input.stripeApiKey) throw new Error("Stripe is not configured.");
  const url = `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(input.stripeSubscriptionId)}`;
  const headers = {
    authorization: `Bearer ${input.stripeApiKey}`,
    "content-type": "application/x-www-form-urlencoded",
  };

  const readSubscription = async () => {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`Stripe subscription lookup failed (${res.status}).`);
    const subscription = Schema.decodeUnknownSync(StripeSubscription)(await res.json());
    if (input.requireActive && !["active", "trialing"].includes(subscription.status ?? "")) {
      throw new Error("The subscription is not active.");
    }
    return subscription;
  };

  if (input.nextQuantity <= 0) {
    const cancel = await fetch(url + "?prorate=true", {
      method: "DELETE",
      headers,
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    // A previous request may have succeeded even if its response was lost.
    if (!cancel?.ok && (await readSubscription()).status !== "canceled") {
      throw new Error("Stripe did not confirm cancellation.");
    }
    return {
      action: "canceled",
      quantity: 0,
      detail: "Canceled the subscription with proration for unused time.",
    };
  }

  const line = input.line;
  if (!line?.priceId) throw new Error("Missing price for this server size.");
  const sub = await readSubscription();
  const item = sub.items?.data.find((row) => row.price.id === line.priceId);
  if ((item?.quantity ?? 0) === line.quantity) {
    return {
      action: "skipped",
      quantity: input.nextQuantity,
      detail: "The server count has not changed.",
    };
  }

  // Only change this size. Stripe leaves the subscription's other items intact.
  const body = new URLSearchParams({ proration_behavior: "create_prorations" });
  if (item) body.set("items[0][id]", item.id);
  else body.set("items[0][price]", line.priceId);
  if (line.quantity === 0) body.set("items[0][deleted]", "true");
  else body.set("items[0][quantity]", String(line.quantity));
  const updateRes = await fetch(url, {
    method: "POST",
    headers,
    body,
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!updateRes?.ok) {
    const latest = await readSubscription();
    const actual = latest.items?.data.find((row) => row.price.id === line.priceId);
    if ((actual?.quantity ?? 0) !== line.quantity) {
      throw new Error("Stripe did not confirm the updated quantity.");
    }
  }

  const incremented = line.quantity > (item?.quantity ?? 0);
  return {
    action: incremented ? "incremented" : "decremented",
    quantity: input.nextQuantity,
    detail: incremented
      ? `Updated Stripe subscription to ${input.nextQuantity} servers (prorated for the remainder of the month).`
      : `Reduced Stripe subscription to ${input.nextQuantity} servers with proration for unused time.`,
  };
}
