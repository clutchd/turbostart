# turbostart

Managed hosting control plane for running official, unmodified T3 Code instances on isolated Fly.io Sprites behind a Cloudflare edge router.

## Quickstart

```sh
cp .env.example .env
bun install
bun run check
bun run dev
```

Pushes to `main` deploy the full Canary stack. [Release](.github/workflows/release.yml) promotes verified commits every six hours or on manual dispatch. Use `bun run deploy -- --stage canary` for a web-only deploy. CLI entrypoints include `bun run turbostart`, `bun run turboctl`, `bun run mcp` and `bun run fleet`.

## Canary Access

**Before merging the Access change, complete the supervised handoff below.** The first push to
`main` needs the two enrolled apps, scoped reads and authenticated health checks. Keep automatic
releases paused until that push verifies the merged commit.

Use the deploy wrapper to keep the existing `staging` state and lock. Staging alone manages the
[two project apps and inline policies](apps/router/src/infra/access.ts). Production owns the zone and
its wildcard. The account owner retains the shared app, membership, identity providers, preview
protection, grants and service-token provisioning in the same Cloudflare account. TurboStart never
adopts the shared app. Resource checks can see only what the deploy token can read. Cloudflare
grants enforce the boundary.

1. Freeze the previous writer and releases. Block affected traffic independently during transfer.
   Back up the app bindings, audiences, policies, state and routing. Verify any saved staging
   `TurboStartZone` row identifies the production zone and has removal policy `retain`.
2. Have the owner split off `canary.turbostart.dev` and `*.canary.turbostart.dev` into a dedicated
   app with one inline account-member rule, the existing IdP, automatic login, eager cookies,
   preflight handling and 24-hour sessions. Give `api.canary.turbostart.dev/api/health` a separate
   Service Auth app with one inline rule for a dedicated token. Check for overlap across the
   account. Neither app may have public path overrides.
3. Coordinate the issuer and web audience with the assistant and [native connector](blood/README.md#protected-canary)
   for the dashboard and tenant hosts. Renew browser and CLI sessions if the audience changes.
   In both GitHub environments set `CANARY_ACCESS_ISSUER` as a variable and `CANARY_ACCESS_AUD`
   as a secret. Set the four IDs from [.env.example](.env.example) and both `CF_ACCESS_CLIENT_*`
   values as secrets. The service-token ID and client ID are distinct.
4. Test [scoped Access reads](https://developers.cloudflare.com/changelog/post/2026-08-19-granular-permissions-resource-lists/) with
   each deploy credential. Require list and detail reads for the pair, app administration only
   for staging, and denied access to sibling resources. Verify staging can read the zone, Worker
   routes and native tunnel. Stop if the scoped grants are insufficient.
5. Confirm the web, nested API and callback catch-all routes target the staging Workers. The
   tenant wildcard, dashboard, enrolled hosts and two callback paths must have **no script**.
   Check that existing proxied tunnel CNAMEs are tracked by staging. Enrollment cannot adopt
   untracked DNS records. Review the plan. From a supervised checkout outside CI, set
   `DEPLOY_REVISION` to the full commit SHA and run
   `CANARY_ACCESS_ENROLL=true bun run deploy -- --stage canary --with-router` once.
   Clear the flag and verify a follow-up plan leaves the app bindings and routes unchanged.
6. Verify login, CLI, assistant, dashboard and tenant access. Confirm anonymous health is blocked
   and authenticated health returns the selected `staging` SHA. Independently verify the two
   signed POSTs on `api-canary.turbostart.dev` at `/api/webhooks/stripe` and
   `/api/hosting/next-wake`. Reject unsigned requests. Keep the nested API protected.

Web-only runs check anonymous challenges and clear the promotable result. Run a full Canary
deploy before promotion. Production checks the saved result and repeats authenticated staging
health for the same commit.

For rollback, block affected traffic, freeze the new writer and preserve physical bindings.
Restore the prior policies, destinations, Workers, DNS and routes under one writer. Restore the
issuer and audience together on the assistant and native connector. Repeat the login, health
and callback checks before reopening. A code revert alone cannot undo the transfer.

## Database changes

Workers use Drizzle’s D1 driver. Provisioning and fleet commands use the same tables through Drizzle’s SQLite proxy and the D1 HTTP API.

Keep the [control schema](packages/core/src/schema.ts) in sync with [its migrations](migrations). The assistant has a [separate schema](apps/router/src/assistant/schema.ts) and [migrations](apps/router/assistant-migrations). Alchemy applies the SQL migrations, including the WorkOS triggers. Run `bun run check` to compare both schemas with fresh databases built from those migrations.

## Scheduled sleep on Sprites 2

T3 owns the schedule and runs each task. A local service checks for agent runs, workflows, pending pull request checks, scheduled work and sustained CPU activity. It renews a short Fly lease while work is active. Once the lease expires and the last connection closes, the idle timeout is 60 seconds. Direct WebSockets keep the machine awake. The dedicated Canary server can also keep a hidden client connected at Cloudflare during sleep.

The guest signs changes to its next deadline with its own origin secret. The router stores the machine identity, report and due times, and a temporary claim in D1. Task prompts, commands and model credentials stay on the machine. Every minute the router checks for deadlines up to 90 seconds away, verifies the route and ownership, and asks Fly to start the server. A failed start retries for up to nine minutes after the deadline. If a pending deadline cannot be registered, the guest keeps the machine awake and retries. This favors scheduled work over savings during outages.

### Rolling out the policy

1. Apply the D1 migrations before updating machines. Production uses the router’s minute trigger. [Native Canary](blood/README.md#protected-canary) owns its wake scheduler. Verify signed wake POSTs on the callback alias as described above.
2. New private servers receive the policy at provisioning. For existing machines, run `bun run fleet plan --stage canary --release scheduled-sleep-v1 --pilot <handle>`. Review the targets and use `fleet start` with the same options and `--approve <plan hash>`. The rollout waits for sleeping machines unless you explicitly include `--wake` in both commands. Each update checks for work, takes a checkpoint and verifies the signed callback before changing the sleep service. It leaves T3 running.
3. Inspect the idle timeout and scheduled work in **Dev Tools → Operations**. The last report time changes when the schedule changes or the service starts. **Audit events** records the outcome of the Fly wake request. Verify task execution separately in T3. A production rollout requires a completed Canary rollout with the same release digest and separate approval.

### Managed client standby

Private servers on Production with a verified `standby:<spriteName>` record in KV route T3 v2 WebSockets through a per-server Cloudflare Durable Object (`MachineRelay`, pinned to `enam` near Fly Sprites in Virginia `iad`). The public demo (`studio`) and unmigrated servers continue using the direct path. The router still checks the tenant and credentials, and T3 authenticates its own tickets and same-origin browser sessions with no T3 modifications required.

All clients on a server share a single multiplexed WebSocket tunnel (`/mux`) between that server's Durable Object and the Go guest relay on the machine (`apps/router/relay/guest.go`), which dials T3 directly on `127.0.0.1:3774` and keeps one T3 socket per client. The relay waits until all clients are hidden and unfocused. A visible, focused client reporting recent interaction can keep the link ready for up to 120 seconds from the report, using T3's activity lease. Hidden reports and heartbeats never renew it. After the lease and 15 seconds of quiet, the relay checks for unfinished requests and T3 work before releasing the `/mux` tunnel. Fly's 60-second idle timer then starts once all holds clear. That allows up to 195 seconds after a recent interaction, or about 75 seconds for a client with no recent input. Closing the last socket skips the relay wait.

Cloudflare answers heartbeats and redundant hidden activity reports locally (including while parking), and keeps a strictly per-peer, push-invalidated in-memory cache of `server.getConfig` while attached (cleared on park/hibernation so revoked sessions and buffered pushes are always verified with the guest first). A foreground report or real request reconnects `/mux` once for all detached sessions and flushes buffered frames in order. T3 processes all commands. On a lost session, expired buffer, revocation or restart, the client reconnects normally. The relay never retries commands.

1. `bun run deploy -- --stage prod` automatically attenuates `SPRITES2_API_TOKEN` to a proxy-only credential scoped strictly to `idle:3792` (`STANDBY_RELAY_TOKEN`) and binds `STANDBY` to `turbostart-standby`. Native Canary manages standby separately. Each machine additionally enforces its own 256-bit `origin-secret`.
2. New Sprites 2 servers receive the unified Go `idle-relay` service, `60s` idle suspend policy, and `standby:<spriteName>` metadata automatically during provisioning.
3. For existing machines, run `bun run fleet plan --stage canary --release standby-relay-v1 --pilot <handle> --wake` (then `fleet start` with `--approve`), verify in Canary, and promote to Production with `bun run fleet plan --stage prod --release standby-relay-v1 --pilot <handle> --wake`. Each update checks for active work, takes a safety checkpoint, builds `/home/sprite/.turbostart/idle-relay`, verifies `/ready` (including T3 reachability) and authenticated `idle:3792` exposure (plus live HMAC wake registration on Production), removes the legacy Python `turbostart-keepalive` service, sets `idle_timeout_ms: 60000`, and records `standby:<spriteName>` in KV without touching `route:<handle>` or restarting T3.
4. Inspect **Dev Tools → Audit events**. The relay distinguishes a return on an open link from a reconnect after standby. Both entries time the request at the edge through its first matching real T3 reply (edge cache hits never replace or distort real wake measurements). A fully suspended server on Fly Sprites 2 still takes ~2.5-3.0 seconds to resume memory.
5. Verify signed wake delivery separately from standby. A machine with pending scheduled work stays awake if it cannot register the callback.

## License

MIT. See [LICENSE](./LICENSE).
