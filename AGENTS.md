# AGENTS.md

turbostart (`turbostart.dev`) is an open-source, auditable managed hosting control plane by Clutchd, LLC for running official, unmodified T3 Code instances on isolated Fly.io Sprites behind a Cloudflare edge router.

## Architecture

- `alchemy.run.ts` — Declarative Alchemy v2 stack (Cloudflare Zone, proxied wildcard DNS `*.turbostart.dev`, WorkerRoute, KV `TenantRoutes`, D1 `ControlPlaneDb` with SQL migrations, `Router` Worker, and optional Stripe Product/Price/Webhook).
- `packages/core/` — Shared Effect v4 domain schemas (`Organization`, `Instance`, `TenantRouteRecord`, `MachineTier`, `HealthEventInput`) and handle/capacity guards.
- `apps/router/` — Cloudflare Worker serving `*.turbostart.dev` HTTP + WebSocket reverse proxy to Fly Sprites, plus the internal Control Plane API (`/api/orgs`, `/api/orgs/:slug/instances`, `/api/routes/:handle`, `/api/instances/:handle/events`, `/api/webhooks/stripe`).
- `packages/provisioner/` — Fly.io Sprites runtime provisioner (`@distilled.cloud/fly-io/sprites`, using `FLY_API_TOKEN`), T3 Code pairing/connect helpers, and self-service recovery CLI (`provision`, `pair`, `health`, `restart`, `update`, `checkpoint`, `rollback`, `teardown`).
- `blueprints/t3code/` — Idempotent setup script installing official `t3` (`t3 serve --host 0.0.0.0 --port 3773`) and default `AGENTS.md`.
- `migrations/` — Forward-only D1 SQL migrations applied automatically by Alchemy.

## Rules

- Never fork or rebrand T3 Code binaries inside this repo. Customer VMs install official `t3`, pair with the official T3 Code mobile/desktop apps, and users manage their own T3 updates.
- Keep it simple (YAGNI): organization-first schema supports both 1-VM personal subscribers and multi-VM business orgs without adding UI bloat.
- Operational analytics (`health_events`) must only record operational metadata (latency, HTTP status, recovery events) — never user prompts, code, or credentials.
- Strict TypeScript (zero `any`), Effect v4 (`Context.Service`, `Schema.TaggedErrorClass`, `Effect.fn`, `Layer`), verified with `bun run format:check && bun run lint && bun run typecheck && bun run test`.
