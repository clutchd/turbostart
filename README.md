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

### Canary client standby

Only the private `clutchd` Canary server is eligible. The public demo and production always use the direct path. The router still checks the tenant and credentials. T3 authenticates its own tickets and same-origin browser sessions. No T3 modifications are required.

All clients share a single multiplexed WebSocket tunnel (`/mux`) between the Cloudflare Durable Object (pinned near the VM region via `CANARY_STANDBY_LOCATION_HINT`, defaulting to `enam`) and the Go guest relay on the machine, which dials T3 directly on `127.0.0.1:3774` and keeps one T3 socket per client. The relay waits until all clients are hidden and unfocused. A visible, focused client reporting recent interaction can keep the link ready for up to 120 seconds from the report, using T3's activity lease. Hidden reports and heartbeats never renew it. After the lease and 15 seconds of quiet, the relay checks for unfinished requests and T3 work before releasing the `/mux` tunnel. Fly's 60-second idle timer then starts once all holds clear. That allows up to 195 seconds after a recent interaction, or about 75 seconds for a client with no recent input. Closing the last socket skips the relay wait.

Cloudflare answers heartbeats and redundant hidden activity reports locally (including while parking), and keeps a strictly per-peer, push-invalidated shadow cache of `server.getConfig` (persisted across DO hibernation) so waking clients render immediately while the VM wakes in parallel. A foreground report or real request reconnects `/mux` once for all detached sessions and flushes buffered frames in order. T3 processes all commands. On a lost session, expired buffer, revocation or restart, the client reconnects normally. The relay never retries commands.

1. Build the unified Go guest binary (relay + scheduled-sleep keeper) with `go build -trimpath -ldflags='-s -w' -o /home/sprite/.turbostart/idle-relay apps/router/relay/guest.go`. On the dedicated machine, run it as the private Fly HTTP service `idle` on port 3792 (`RELAY_PORT=3792`, `RELAY_T3_PORT=3774`, `HOME=/home/sprite`, `TURBOSTART_WAKE_HANDLE`, `TURBOSTART_WAKE_DOMAIN`), replacing the separate Bun relay and Python keepalive services. Keep the existing `http` service and its origin protection. The guest checks the existing per-machine origin secret in addition to Fly authentication.
2. Set `CANARY_STANDBY_HOST` to the private service hostname (and optionally `CANARY_STANDBY_LOCATION_HINT`, default `enam`) both locally and in the GitHub `canary` environment. `bun run deploy -- --stage canary --with-router` derives a proxy credential restricted to this machine and binds the private relay. Omit the hostname on a router deployment to return new connections to the direct path. Drain existing connections before stopping the guest.
3. Inspect **Dev Tools → Audit events**. The relay distinguishes a return on an open link from a reconnect after standby. Both entries time the request at the edge through its first matching real T3 reply (edge cache hits never replace or distort real wake measurements). Heartbeat latency, overall client latency, and the time Fly spends resuming memory are separate measurements. A fully suspended server on Fly Sprites 2 still takes ~2.5-3.0 seconds to resume memory.
4. Cloudflare Access can block the signed schedule callback on Canary. While the callback is unavailable, the keeper holds a machine with pending scheduled work awake. A successful standby test alone does not verify scheduled wake.

## License

MIT. See [LICENSE](./LICENSE).
