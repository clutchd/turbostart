# turbostart

Managed cloud hosting infrastructure for **official T3 Code** on Fly.io Sprites and Cloudflare, wired declaratively with [Alchemy v2](https://alchemy.run) and Effect v4.

> **Unofficial hosting notice:** turbostart is an independent, unofficial managed hosting service built by Clutchd, LLC for the MIT-licensed [T3 Code](https://github.com/pingdotgg/t3code) project. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. Customers run official unmodified `t3` on isolated cloud VMs, manage their own updates, and pair with the official T3 Code mobile and desktop apps.

## Why it's open source

Every line of our edge proxy, provisioning script, and control plane is open so users and teams can audit that turbostart never reads, logs, or harvests prompts, code, or provider credentials.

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
  --handle clutchd \
  --name "Clutchd" \
  --email william@clutchd.com \
  --org clutchd \
  --dry-run
```

## Self-service recovery & maintenance

```bash
bun run turbostart health     --handle clutchd
bun run turbostart restart    --handle clutchd
bun run turbostart update     --handle clutchd
bun run turbostart checkpoint --handle clutchd --comment "before risky change"
bun run turbostart snapshots  --handle clutchd
bun run turbostart rollback   --handle clutchd --checkpoint v1
bun run turbostart pair       --handle clutchd
bun run turbostart teardown   --handle clutchd
```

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
bun run turbostart deprovision --handle clutchd --stage prod

# Mint a 6-digit passwordless login code for /dashboard directly from D1
bun run turbostart auth code --email william@clutchd.com --stage prod

# Open Drizzle Studio against live Cloudflare D1 (prod or staging)
bun run db:studio
bun run db:studio:staging
```

## License

MIT. See [LICENSE](./LICENSE).
