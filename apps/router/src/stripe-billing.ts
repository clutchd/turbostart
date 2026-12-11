/**
 * Stripe seat-quantity proration helper for per-server ($9/mo) team subscriptions.
 * Spinning up a server increments subscription quantity with `create_prorations`;
 * spinning down a server decrements quantity (or cancels with `prorate=true` at 0)
 * so unused time in the current billing period is credited back to the Stripe account.
 */
export interface StripeProrationResult {
  readonly action: "incremented" | "decremented" | "canceled" | "skipped";
  readonly quantity: number;
  readonly detail: string;
}

export async function syncTeamStripeQuantity(input: {
  readonly stripeApiKey?: string;
  readonly stripeSubscriptionId: string | null;
  readonly nextQuantity: number;
}): Promise<StripeProrationResult> {
  if (!input.stripeApiKey || !input.stripeSubscriptionId) {
    return {
      action: "skipped",
      quantity: input.nextQuantity,
      detail: "No Stripe subscription attached to this team (invite / comped server).",
    };
  }

  const headers = {
    authorization: `Bearer ${input.stripeApiKey}`,
    "content-type": "application/x-www-form-urlencoded",
  };

  if (input.nextQuantity <= 0) {
    const cancelRes = await fetch(
      `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(input.stripeSubscriptionId)}?prorate=true`,
      { method: "DELETE", headers: { authorization: headers.authorization } },
    );
    if (!cancelRes.ok) {
      const text = await cancelRes.text().catch(() => "");
      throw new Error(`Stripe prorated cancel failed (${cancelRes.status}): ${text.slice(0, 180)}`);
    }
    return {
      action: "canceled",
      quantity: 0,
      detail: "Canceled subscription and credited unused time to your Stripe account.",
    };
  }

  const getRes = await fetch(
    `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(input.stripeSubscriptionId)}`,
    { headers: { authorization: headers.authorization } },
  );
  if (!getRes.ok) {
    const text = await getRes.text().catch(() => "");
    throw new Error(`Stripe subscription lookup failed (${getRes.status}): ${text.slice(0, 180)}`);
  }
  const sub = (await getRes.json()) as {
    readonly items?: {
      readonly data?: ReadonlyArray<{ readonly id: string; readonly quantity?: number }>;
    };
  };
  const item = sub.items?.data?.[0];
  if (!item) {
    throw new Error("Stripe subscription has no billable items.");
  }

  const prevQty = item.quantity ?? 1;
  const updateRes = await fetch(
    `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(input.stripeSubscriptionId)}`,
    {
      method: "POST",
      headers,
      body: new URLSearchParams({
        "items[0][id]": item.id,
        "items[0][quantity]": String(input.nextQuantity),
        proration_behavior: "create_prorations",
      }),
    },
  );
  if (!updateRes.ok) {
    const text = await updateRes.text().catch(() => "");
    throw new Error(
      `Stripe quantity proration failed (${updateRes.status}): ${text.slice(0, 180)}`,
    );
  }

  const incremented = input.nextQuantity > prevQty;
  return {
    action: incremented ? "incremented" : "decremented",
    quantity: input.nextQuantity,
    detail: incremented
      ? `Updated Stripe subscription to ${input.nextQuantity} servers (prorated for the remainder of the month).`
      : `Reduced Stripe subscription to ${input.nextQuantity} servers and credited remaining time to your Stripe account.`,
  };
}
