# turbostart

**turbostart hosts official T3 Code for everyday agent tasks.** Connect compatible tools through MCP and ask your agent to chart sales, summarize open tickets, or draft replies from your phone. Your laptop can stay closed.

To work with your laptop off, connect a remote MCP server or run one inside your hosted workspace. Active tasks can keep the server awake. Idle workspaces sleep and wake when you reconnect. Files and tool settings persist between sessions.

Small code changes are a good fit. For large builds, full development environments, CI pipelines, or processes that need to run around the clock, we recommend dedicated compute.

> **Unofficial hosting notice:** turbostart is an independent, unofficial managed hosting service built by Clutchd, LLC for the MIT-licensed [T3 Code](https://github.com/pingdotgg/t3code) project. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. Customers run official unmodified `t3` on isolated cloud VMs, manage their own updates, and pair with the official T3 Code mobile and desktop apps.

## Why it's open source

The edge proxy, provisioning scripts and control plane are open for review. Operational analytics exclude prompts, code and credentials. If you enable shared provider keys, the control plane decrypts them to deliver them to your private servers.

## Stack

- **Infrastructure as Code:** [Alchemy v2](https://alchemy.run) (`alchemy.run.ts`) managing Cloudflare DNS (`*.turbostart.dev`), Worker routes, KV edge routing, D1 control-plane database + SQL migrations, and optional Stripe Product/Price/Webhook resources.
- **Customer Compute:** [Fly.io Sprites 2](https://docs.fly.io/sprites/sprites-2/overview). Isolated persistent Linux sandboxes forked from a golden checkpoint (up to 10,000 forks per package), `auto_idle: "suspend"` hibernation to `$0` compute when idle, 300ms copy-on-write disk checkpoints for instant rollback, and per-Sprite usage metering.
- **Edge Routing, Accounts & Control Plane:** Cloudflare Worker (`apps/router`) proxying `https://<handle>.turbostart.dev` (HTTP + WebSockets) with an edge wake-protection gate that blocks unauthenticated scanners without waking sleeping VMs, paired with D1 + Drizzle for passwordless email accounts, isolated teams, and self-service metrics/recovery.

## Quickstart

```bash
cp .env.example .env
# Fill in CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, and FLY_API_TOKEN

bun install
bun run typecheck
bun run test

# Deploy Cloudflare router, KV, D1 (+ migrations), and wildcard DNS
bun run deploy -- --stage prod

# Provision a hosted T3 Code instance (supports --dry-run)
bun run turbostart provision \
  --handle acme \
  --name "Acme Inc" \
  --email you@acme.com \
  --org acme \
  --dry-run
```

## Subscription signup

The homepage and [direct signup link](https://turbostart.dev/?start=1) offer three server sizes. Agent is $12 per month (4 vCPUs, 4 GB RAM), Developer is $32 (8 vCPUs, 16 GB), and Power is $64 (16 vCPUs, 32 GB). These are maximum resources. Each size sleeps when idle. A workspace can mix sizes, with one size selected per order. Invite codes cover Agent servers. Customers bring their own AI accounts. They verify their email, pay through Stripe Checkout, and open T3 Code on the web or pair the mobile app. Workspace owners can update payment details, download invoices, or cancel at the end of the billing period from **Dashboard → Billing**.

Set `STRIPE_API_KEY` in the deploy environment for each stage. Staging accepts test keys and requires a comma-separated `STRIPE_TEST_EMAILS` allowlist. Production deploys stop if a live key is missing, so a staging key cannot take billing offline. Configure email delivery and Sprites before opening checkout. If checkout is unavailable, the site saves launch email requests in `launch_requests` and accepts existing invites. It sends no automatic marketing email.

Share the [invite form](https://turbostart.dev/?start=invite) with people who already have a code. On a phone, choose **Copy pairing link** and then **Open T3 Code**. Tap **Open** if prompted. The app opens **Add environment**. Paste the link into **Address** below the scanner. On iPhone, tap the field and then tap again to see **Paste**. When **Code** fills in, tap the checkmark at the top right to connect.

To pair another device, open **Add environment** on that device and scan the QR code. Choose **New link** if you need another pairing link. Keep the setup URL and pairing link private.

For live billing use an account-scoped restricted key with Write access for Products, Prices, Checkout Sessions, Subscriptions, Customer Portal and Webhook Endpoints. Alchemy creates personal and business products and recurring prices for each size, a billing portal configuration and a signed webhook at `/api/webhooks/stripe`. It passes the signing secret directly to the worker. Allow Stripe to reach that path on the API host if Canary is behind Cloudflare Access. The redirect and webhook both verify the Stripe order before starting a server, so closing the checkout tab cannot interrupt fulfillment.

Use `bun run turbostart funnel --stage prod` for the last seven UTC calendar days. Homepage loads, demo clicks, signup opens and code requests count once per page load. Checkout, payment, first ready server and first successful T3 Code WebSocket connection count once per order created in the period. The report excludes prompts, user code and credentials.

The `signIns` section counts starts and completed sign-ins by method across login and signup. A start is a successful email send or a handoff to WorkOS. These are daily totals. Retries count separately, and there is no link to an individual account or purchase.

## Teams and automation

Open **Dashboard → Team & settings** to assign servers, grant roles or change member permissions. Existing workspaces keep their previous sharing and deletion defaults. On new workspaces members start with access to their own servers. Owners can override server creation per member.

**Workspace → Shared API keys** distributes environment variables such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or a custom `*_API_KEY` to existing and future private T3 Code servers. This is optional. Providers with their own login flows can ignore these variables. Saving or removing a key can wake machines and restart T3 Code. Retry any pending servers in the same panel.

Workspace keys use AES-GCM in D1 with a separate random Worker secret per stage. Preserve the Alchemy state and its `WorkspaceEncryptionKey`. Servers receive the values in a mode-0600 file outside the project. Anyone who can run commands there can use or copy them. Set provider spending limits and revoke replaced keys at the provider, since active sessions or disk snapshots can retain copies. Review paired devices in T3 Code when someone leaves.

**Agent keys** gives the [CLI](docs/cli.md) and [stdio MCP server](docs/mcp.md) scoped workspace access. [Paid agent requests](docs/agent-payments.md) need a signed-in owner to approve the subscription or continue to Stripe Checkout. Agent keys cannot read provider secrets or create pairing links.

### Optional WorkOS sign-in

Set the matching WorkOS client ID and API key in the deploy environment. Register each callback with its own [WorkOS environment](https://dashboard.workos.com/).

| Environment | Variables                                            | Redirect URI                                                 |
| ----------- | ---------------------------------------------------- | ------------------------------------------------------------ |
| Canary      | `WORKOS_STAGING_CLIENT_ID`, `WORKOS_STAGING_API_KEY` | `https://api.canary.turbostart.dev/api/auth/workos/callback` |
| Production  | `WORKOS_PROD_CLIENT_ID`, `WORKOS_PROD_API_KEY`       | `https://api.turbostart.dev/api/auth/workos/callback`        |

An owner connects the [WorkOS organization](https://workos.com/docs/authkit/users-organizations) from **Single sign-on** and tests a login before requiring it. For enterprise SSO, first enable the TurboStart organization ID in `WORKOS_ENTERPRISE_ORGS` for production. Owners use the [Admin Portal](https://workos.com/docs/admin-portal) to verify a domain and configure SSO. Testing WorkOS with an email code only enables the WorkOS requirement. Requiring company SSO needs a successful owner SSO login.

For [social login](https://workos.com/docs/authkit/social-login), enable [Google](https://workos.com/docs/integrations/google-oauth), [GitHub](https://workos.com/docs/integrations/github-oauth), [Apple](https://workos.com/docs/integrations/apple) or [Microsoft](https://workos.com/docs/integrations/microsoft-oauth) under **Authentication** in WorkOS. In production, register each OAuth app with the redirect URI shown by WorkOS and enter its credentials there. The table above covers the separate redirect from WorkOS back to TurboStart. Staging can use WorkOS test credentials.

The login page lists providers that WorkOS redirects to, cached for up to ten minutes. Signup offers the first available provider in the order above alongside email. Test a full sign-in with each provider after setup. A verified email opens the matching TurboStart account. Apple’s Hide My Email uses a separate relay address.

Invited teammates sign in with their invite email to link their identity. Personal sign-in never satisfies a workspace login requirement. A company sign-in session covers one workspace. Owners retain email recovery. These requirements apply to dashboard access and setup links. Existing paired devices and agent keys have independent sessions.

## Self-service recovery & maintenance

```bash
bun run turbostart health     --handle acme
bun run turbostart restart    --handle acme
bun run turbostart update     --handle acme
bun run turbostart checkpoint --handle acme --comment "before risky change"
bun run turbostart snapshots  --handle acme
bun run turbostart rollback   --handle acme --checkpoint v1
bun run turbostart pair       --handle acme
bun run turbostart teardown   --handle acme
```

## Service status

[TurboStart status](https://status.turbostart.dev/) runs on its own Worker with a dedicated KV namespace. Every five minutes the [collector](apps/router/src/status-worker.ts) checks the website, hosting API, sign-in configuration, address lookup and the public Studio workspace. It checks the application bundles, retries a failed request once and stores only timestamps and response times or failures. It never contacts private servers, sends email or creates payments.

The [page](status/index.html) reads [the status API](https://status.turbostart.dev/api/status). Each bar covers half an hour. Gray means no observations. Reports include up to 30 days of measurements and the 10 most recent incidents. Checks older than 15 minutes show as delayed. The production Alchemy stack deploys the Worker, schedule, storage and exact hostname route together.

## Usage and server names

Run `bun run turbostart usage` from the repo root to check the Fly organization against production and staging. The command reads provider metadata without connecting to a VM. It prints a JSON report and exits with 0 for a clean check, 2 for an alert or 1 on a failed check. Recent Fly readings are provisional. Costs include deleted machines and use [Fly's published rates](https://fly.io/pricing/).

Studio is the always-on public demo. Other servers should suspend after three idle minutes. The report flags missing and untracked VMs, failed cleanup, size or idle-policy mismatches and long runs (six hours for workspaces, 30 minutes for setup and templates). It also flags a demo over $1.50 or deleted machines over $1 in 24 hours. Per-server warnings compare this month's spend and the last day's pace against the hosting budget for a 40% margin at list price. Invites use the same size as a cost reference. Alerts never stop servers or change billing.

Server addresses use 3–32 lowercase ASCII letters or digits. Team slugs use 2–32 of the same characters. The forms lowercase typed addresses and reject punctuation. Team display names can contain spaces. Existing hyphenated addresses still resolve.

Keep brand reservations in `packages/core/src/handles.ts` separate from infrastructure hosts. The public forms and dashboard reject reserved names before billing. Existing tenants and authenticated operator routes remain accessible.

## Operations CLI (warm pool, invite codes, latency benchmark)

```bash
# Inspect and pre-warm standby Fly Sprites ($0 idle compute, ~3-5s customer signup)
bun run turbostart pool status --stage prod
bun run turbostart pool warm --count 2 --stage prod

# Create or list invite / promo codes in D1
bun run turbostart promo create --code EARLY-ACCESS --percent-off 100 --max-redemptions 10 --stage prod
bun run turbostart promo list --stage prod

# End-to-end signup -> ready -> live HTTPS 200 benchmark (auto-cleans up by default)
bun run turbostart bench --stage prod --max-ms 10000

# Completely wipe a handle across Fly Sprites, KV, and D1
bun run turbostart deprovision --handle acme --stage prod

# Mint a 6-digit passwordless login code for /dashboard directly from D1
bun run turbostart auth code --email you@acme.com --stage prod

# Open Drizzle Studio against live Cloudflare D1 (prod or staging)
bun run db:studio
bun run db:studio:staging
```

## License

MIT. See [LICENSE](./LICENSE).
