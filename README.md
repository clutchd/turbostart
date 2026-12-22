# turbostart

Managed hosting control plane for running official, unmodified T3 Code instances on isolated Fly.io Sprites behind a Cloudflare edge router.

## Quickstart

```sh
cp .env.example .env
bun install
bun run check
bun run dev
```

Deploy to Canary on push to `main` (or locally with `bun run deploy -- --stage canary`); `.github/workflows/release.yml` automatically promotes verified Canary commits to production every 6 hours (or on manual dispatch). CLI entrypoints: `bun run turbostart`, `bun run turboctl`, `bun run mcp`, `bun run fleet`.

## Database changes

Workers use Drizzle’s D1 driver. Provisioning and fleet commands use the same tables through Drizzle’s SQLite proxy and the D1 HTTP API.

Keep the [control schema](packages/core/src/schema.ts) in sync with [its migrations](migrations). The assistant has a [separate schema](apps/router/src/assistant/schema.ts) and [migrations](apps/router/assistant-migrations). Alchemy applies the SQL migrations, including the WorkOS triggers. Run `bun run check` to compare both schemas with fresh databases built from those migrations.

## Scheduled sleep on Sprites 2

T3 owns the schedule and runs each task. A local service checks for agent runs, workflows, pending pull request checks, scheduled work and sustained CPU activity. It renews a short Fly lease while work is active. Once the lease expires and the last connection closes, the idle timeout is 60 seconds. Direct WebSockets keep the machine awake. The dedicated Canary server can also keep a hidden client connected at Cloudflare during sleep.

The guest signs changes to its next deadline with its own origin secret. The router stores the machine identity, report and due times, and a temporary claim in D1. Task prompts, commands and model credentials stay on the machine. Every minute the router checks for deadlines up to 90 seconds away, verifies the route and ownership, and asks Fly to start the server. A failed start retries for up to nine minutes after the deadline. If a pending deadline cannot be registered, the guest keeps the machine awake and retries. This favors scheduled work over savings during outages.

### Rolling out the policy

1. Apply the D1 migrations and deploy the router with its minute trigger before updating machines. Canary uses `bun run deploy -- --stage canary --with-router`. Machine POSTs to `https://api.canary.turbostart.dev/api/hosting/next-wake` must reach the signature verifier without an interactive redirect. Keep the rest of Canary behind Cloudflare Access. An unsigned POST should return 404.
2. New private servers receive the policy at provisioning. For existing machines, run `bun run fleet plan --stage canary --release scheduled-sleep-v1 --pilot <handle>`. Review the targets and use `fleet start` with the same options and `--approve <plan hash>`. The rollout waits for sleeping machines unless you explicitly include `--wake` in both commands. Each update checks for work, takes a checkpoint and verifies the signed callback before changing the sleep service. It leaves T3 running.
3. Inspect the idle timeout and scheduled work in **Dev Tools → Operations**. The last report time changes when the schedule changes or the service starts. **Audit events** records the outcome of the Fly wake request. Verify task execution separately in T3. A production rollout requires a completed Canary rollout with the same release digest and separate approval.

### Managed client standby

All private servers on Canary and Production with a verified `standby:<spriteName>` record in KV route T3 v2 WebSockets through a per-server Cloudflare Durable Object (`MachineRelay`, pinned to `enam` near Fly Sprites in Virginia `iad`). The public demo (`studio`) and unmigrated servers continue using the direct path. The router still checks the tenant and credentials, and T3 authenticates its own tickets and same-origin browser sessions with no T3 modifications required.

All clients on a server share a single multiplexed WebSocket tunnel (`/mux`) between that server's Durable Object and the Go guest relay on the machine (`apps/router/relay/guest.go`), which dials T3 directly on `127.0.0.1:3774` and keeps one T3 socket per client. The relay waits until all clients are hidden and unfocused. A visible, focused client reporting recent interaction can keep the link ready for up to 120 seconds from the report, using T3's activity lease. Hidden reports and heartbeats never renew it. After the lease and 15 seconds of quiet, the relay checks for unfinished requests and T3 work before releasing the `/mux` tunnel. Fly's 60-second idle timer then starts once all holds clear. That allows up to 195 seconds after a recent interaction, or about 75 seconds for a client with no recent input. Closing the last socket skips the relay wait.

Cloudflare answers heartbeats and redundant hidden activity reports locally (including while parking), and keeps a strictly per-peer, push-invalidated in-memory cache of `server.getConfig` while attached (cleared on park/hibernation so revoked sessions and buffered pushes are always verified with the guest first). A foreground report or real request reconnects `/mux` once for all detached sessions and flushes buffered frames in order. T3 processes all commands. On a lost session, expired buffer, revocation or restart, the client reconnects normally. The relay never retries commands.

1. `bun run deploy -- --stage canary --with-router` and `bun run deploy -- --stage prod` automatically attenuate `SPRITES2_API_TOKEN` to a proxy-only credential scoped strictly to `idle:3792` (`STANDBY_RELAY_TOKEN`) and bind `STANDBY` to `turbostart-standby-canary` or `turbostart-standby`. Each machine additionally enforces its own 256-bit `origin-secret`.
2. New Sprites 2 servers receive the unified Go `idle-relay` service, `60s` idle suspend policy, and `standby:<spriteName>` metadata automatically during provisioning.
3. For existing machines, run `bun run fleet plan --stage canary --release standby-relay-v1 --pilot <handle> --wake` (then `fleet start` with `--approve`), verify in Canary, and promote to Production with `bun run fleet plan --stage prod --release standby-relay-v1 --pilot <handle> --wake`. Each update checks for active work, takes a safety checkpoint, builds `/home/sprite/.turbostart/idle-relay`, verifies `/ready` (including T3 reachability) and authenticated `idle:3792` exposure (plus live HMAC wake registration on Production), removes the legacy Python `turbostart-keepalive` service, sets `idle_timeout_ms: 60000`, and records `standby:<spriteName>` in KV without touching `route:<handle>` or restarting T3.
4. Inspect **Dev Tools → Audit events**. The relay distinguishes a return on an open link from a reconnect after standby. Both entries time the request at the edge through its first matching real T3 reply (edge cache hits never replace or distort real wake measurements). A fully suspended server on Fly Sprites 2 still takes ~2.5-3.0 seconds to resume memory.
5. Cloudflare Access can block the signed schedule callback on Canary. While the callback is unavailable, the keeper holds a machine with pending scheduled work awake. A successful standby test alone does not verify scheduled wake.

## License

MIT. See [LICENSE](./LICENSE).
