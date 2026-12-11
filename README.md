# turbostart

Managed cloud hosting infrastructure for **official T3 Code** on Fly.io Sprites and Cloudflare, wired declaratively with [Alchemy v2](https://alchemy.run) and Effect v4.

> **Unofficial hosting notice:** turbostart is an independent, unofficial managed hosting service built by Clutchd, LLC for the MIT-licensed [T3 Code](https://github.com/pingdotgg/t3code) project. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. Customers run official unmodified `t3` on isolated cloud VMs, manage their own updates, and pair with the official T3 Code mobile and desktop apps.

## Why it's open source

Every line of our edge proxy, provisioning script, and control plane is open so users and teams can audit that turbostart never reads, logs, or harvests prompts, code, or provider credentials.

## Stack

- **Infrastructure as Code:** [Alchemy v2](https://alchemy.run) (`alchemy.run.ts`) managing Cloudflare DNS (`*.turbostart.dev`), Worker routes, KV edge routing, D1 control-plane database + SQL migrations, and optional Stripe Product/Price/Webhook resources.
- **Customer Compute:** [Fly.io Sprites](https://sprites.dev) — isolated persistent Linux sandboxes that hibernate to `$0` when idle, wake in ~300ms on HTTP/WebSocket traffic, and support 300ms copy-on-write disk checkpoints for instant rollback.
- **Edge Routing & Control Plane:** Cloudflare Worker (`apps/router`) proxying `https://<handle>.turbostart.dev` (HTTP + WebSockets) straight to each customer's Fly Sprite, with an organization-first D1 schema supporting both individual subscribers (1 VM) and business organizations (20–1,000+ managed VMs).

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
  --handle jake \
  --name "Jake Ops" \
  --email jake@citymechanical.com \
  --org city-mechanical \
  --dry-run
```

## Self-service recovery & maintenance

```bash
bun run turbostart health     --handle jake
bun run turbostart restart    --handle jake
bun run turbostart update     --handle jake
bun run turbostart checkpoint --handle jake --comment "before risky change"
bun run turbostart snapshots  --handle jake
bun run turbostart rollback   --handle jake --checkpoint v1
bun run turbostart pair       --handle jake
bun run turbostart teardown   --handle jake
```

## License

MIT — see [LICENSE](./LICENSE).
