# Agent-requested subscriptions

The [CLI](./cli.md) and [MCP server](./mcp.md) can request hosting with a workspace key that has the `provision` scope. The workspace owner approves each paid order. Keep card information, Stripe credentials and browser sessions out of the agent's configuration.

## Request and review

1. Send `POST /api/teams/{slug}/servers` with the agent's bearer token. A typical request is `{"machineTier":"starter","servers":[{"handle":"studio12"}]}`. A request covers one to ten servers of the same size. Assigning a server to someone outside the workspace also requires the `members` scope.
2. For paid hosting, HTTP 402 returns `approvalId`, `approvalUrl`, `expiresAt`, the requested addresses and the monthly price. Show the owner the quantity, monthly cost in dollars (`monthlyIncreaseCents / 100`) and dashboard link. The quote expires in ten minutes or when the key expires, whichever comes first. The addresses remain available to others until checkout or provisioning begins.
3. The owner signs into TurboStart, reviews the addresses, assignees and billing change, then approves or rejects. Opening the link alone changes nothing. A new subscription requires [Stripe Checkout](https://docs.stripe.com/billing/subscriptions/build-subscriptions). For an existing subscription, approval updates its quantities and applies proration. The monthly list price excludes discounts, credits, taxes and partial-month adjustments.
4. Poll `GET /api/agent/approvals/{approvalId}` with the same key. An exact repeat of a pending request reuses its approval. After a decision, check status before starting another order.

| Status                | Next step                                              |
| --------------------- | ------------------------------------------------------ |
| `pending`             | Wait for the owner to decide.                          |
| `processing`          | A decision is in progress. Check status again.         |
| `checkout`            | The owner must finish Stripe Checkout.                 |
| `provisioning`        | Check the server list for readiness.                   |
| `expired`, `rejected` | Stop. A new order requires a new decision.             |
| `failed`              | Check billing and the server list before trying again. |

Revoking the key invalidates outstanding approval links and blocks further status reads. Revocation leaves already approved billing changes and opened Stripe Checkout sessions in place. A valid full-coverage invite can provision the Agent size directly.

## Integration boundary

HTTP 402 here is a TurboStart dashboard approval request. TurboStart does not accept wallet credentials or payment proofs from the agent. Stripe documents [MPP and x402](https://docs.stripe.com/payments/machine) for pay-per-call services and [recurring shared payment tokens](https://docs.stripe.com/agentic-commerce/concepts/shared-payment-tokens?agent-seller=seller) for repeated PaymentIntents. TurboStart uses Stripe Billing subscriptions, with the same checkout verification and fulfillment as orders placed in the dashboard.
