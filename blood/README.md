# Blood preview

The Linux executable contains the edge router, SQLite control plane, server-rendered UI, guest daemon, CLI and MCP server. Run each role as a separate process as needed. The image starts the edge role. The native preview needs no Worker, JavaScript runtime, client script or separate static assets. Official T3 Code and provider CLIs remain separate upstream products.

For isolated KVM restore testing on a Linux host, see the [microVM wake lab](microvm/README.md).

## Fly production

The production router, identity, billing, public demo and wake scheduler stay on their established paths. New private Sprites use the Blood guest. The production relay negotiates light standby with each guest during attachment. After T3 acknowledges a recent foreground interaction it keeps that peer available for up to five minutes from the interaction. Only guests advertising support receive the bounded lease for closed-app returns. Heartbeats and hidden reports cannot renew it.

Build with `blood/build-release.sh --no-pgo`. Pin the SHA-256 in `apps/router/src/blood-guest.ts`. Store the exact Linux binary in the staging tenant-routes namespace as `canary:guest:<sha256>`. Test a private Fly guest, check the signed wake report, an authenticated T3 request, denial without origin authentication and a shared tunnel with a real T3 peer. Publish the same verified bytes to the production tenant-routes namespace as `prod:guest:<sha256>` before promotion. A missing or mismatched binary stops installation before replacing services.

On existing Sprites, capture the original HTTP and idle service definitions, confirm the tenant route and verify inactivity again immediately before changing services. Apply one at a time. Check that the original T3 version and self-update capability survive, the idle endpoint stays private and the public descriptor and signed wake work. To roll back, restore the matching pair of service definitions, idle first, then HTTP. Keep both binaries and the official T3 state in place.

## Protected Canary

[Blood Canary](https://blood.canary.turbostart.dev) shares the staging database, private tenant routes, WorkOS project, Stripe test catalog and Fly Sprites organization with [the existing Canary](https://canary.turbostart.dev). Complete Cloudflare Access and sign in with an approved Canary email. Sign in separately on each host. Checkout runs in Stripe test mode. Completing it can create **real billable Fly servers**. Remove test servers in the dashboard when done. The public sandbox below has no provider credentials.

The private `ts-blood-control` Sprite runs the Linux executable and a dedicated `cloudflared` connector. The router listens on loopback. Cloudflare terminates TLS and the connector checks Access tokens for the dashboard and tenant hosts. The callback alias accepts only the two signed POST targets below. No Worker executes on these paths. The original staging website and the API at `api.canary.turbostart.dev` remain separate, as do the public sandbox and production.

The native scheduler, authorization, billing, provisioning, UI, ingress and standby run in Blood. In hosted mode the router calls the D1 batch, KV and email APIs over HTTPS. It checks the authenticated Canary directory against D1 and KV at startup and refreshes it in the background. It stops serving when directory queries have failed for two minutes. The local SQLite option is for independent installations. A failed cloud request never falls back to an independent ledger.

### Private deployment

1. Set up a dedicated authenticated Sprite in the Canary organization with one CPU, 1 GiB RAM and automatic suspension after 60 seconds of inactivity. Keep it separate from T3 and the public sandbox. Put binaries, release assets and configuration under a private directory owned by the service user. Use mode 0600 for credential files. Keep secrets out of command arguments.
2. Configure a remotely managed Cloudflare tunnel named `turbostart-native-canary-` followed by eight lowercase hex digits. Match only `^/api/hosting/next-wake$` and `^/api/webhooks/stripe$` on `api-canary.turbostart.dev`. For `blood.canary.turbostart.dev` and `*.canary.turbostart.dev`, require the staging Access team and audience. Preserve Host, point those rules at `http://127.0.0.1:8787` and end with a 404 catch-all. Use `cloudflared tunnel run --token-file` with the connector's own file. Alchemy discovers the tunnel for DNS and configures Worker exclusions on staging. Keep Access policies enabled.
3. Configure `NativeControl` in a private JSON file. Under `credentials`, set `cf_account`, `cf_database`, `cf_namespace`, `cf_token`, `email_account_id`, `email_token`, `workos`, `stripe`, `sprites`, `relay_org`, `relay_token` and `guest_file`. Use staging D1 and KV, Stripe test keys, WorkOS staging, and a proxy-only relay credential for the authenticated idle service on port 3792. Prefer runtime credentials scoped to the data and email APIs. Set `env` from the staging catalog and signing configuration, including the existing workspace encryption key and `guest_hash`. Put the verified stock T3 0.1.16 web directory in `stock_dir` to enable early document delivery.
4. Run the edge command below as a supervised service. For the dedicated `ts-blood-control` host only, set `router_budget` to true. It checks Fly's UTC-day usage every 30 seconds and renews the idle lease only after a valid read. It requests suspension at an estimated $0.85 to leave headroom under $1, or after repeated missing or stale readings. This is an estimate based on metered compute, memory, storage and writes. There is no provider-enforced spending cap. After a budget stop, verify the next day's meter and resume the Sprite manually.
5. Before switching traffic, verify a signed callback, a denied unsigned callback, a healthy tunnel and an Access challenge. The native control response includes `X-Turbostart-Host-Mode: native`. The original Canary router must not run its one-minute wake cron alongside the native scheduler. On upgrades, retain the previous executable, change the service and guest digest together, restart the edge, and verify health before rolling any guest. Alchemy manages routing separately from binary delivery.

For isolated native managed testing, create a private directory and concatenate `migrations/*.sql` in order into a schema file there. Set `database` to a fresh private SQLite path and `schema` to the schema file's absolute path in a mode-0600 JSON file. Put staging settings under `env` (see `ManagedEnv` in `src/managed.blood`) and provider secrets under `credentials` (see `NativeCredentials` in `src/native_provider.blood`). For provisioning, `credentials.guest_file` must be the absolute path of the executable matching `env.guest_hash`. Native mail uses Resend. Use independent fixtures and test credentials. The schema digest is checked at every startup. The test database does not sync to D1.

```sh
blood/turbostart edge --stage canary --managed-config "$private/managed.json" --data-dir "$private" --port 8787
curl -H 'Host: blood.canary.turbostart.dev' http://127.0.0.1:8787/api/health
```

Managed mode binds to loopback only. Local tests should pass the matching HTTPS Origin on form posts. A public native deployment would also need trusted TLS termination, access controls and matching webhook routing.

For the native guest, `blood/with-t3-reader.sh` builds an isolated copy of the locked bsqlite reader. Its read-only query planner skips two partial indexes whose JSON predicates it cannot parse. This leaves the source database, T3 executable, cached dependency and SQLite writer untouched.

For a guest release, build with `blood/build-release.sh --no-pgo`, record the executable SHA-256 in `apps/router/src/blood-guest.ts` and upload those exact bytes under `canary:guest:<sha256>` in the staging tenant-routes KV namespace before deploying the staging router. Both the Worker and guest validate the digest before installation. Newly provisioned Canary machines use the pinned guest. Existing servers require an explicit rollout. The guest serves ports 3773 and 3792 and connects to the official T3 launcher on loopback port 3774. Only the exact signed wake POST and Stripe webhook use the callback host at `api-canary.turbostart.dev`. Use the Blood hostname for its UI and API. The original Canary client uses `api.canary.turbostart.dev`.

### Operating the managed preview

The [service status page](https://blood.canary.turbostart.dev/status) and `/api/status` read hourly buckets of five-minute observations for the session database, route store, WorkOS, Stripe test pricing and overdue scheduled wakes. Missing observations stay unknown. Requests never probe customers’ servers. The [operator page](https://blood.canary.turbostart.dev/operator) requires an authorized WorkOS session and lists both staging rollout queues. It checks up to eight eligible Sprites per request and marks other results as last known.

The native scheduler runs separate timers for status, wake, WorkOS sync and fleet work. No HTTP request can start a scheduled job directly.

Blood fleet upgrades are opt-in. The queue is separate from the original router and only accepts the pinned Blood guest and T3 release on private Canary targets. A deployment alone cannot start an upgrade. To test an explicit release in an isolated database, create a `staging` row in `blood_fleet_rollouts` with a fresh ID, the release and digest from `managed_fleet_release` and `managed_fleet_digest`, an explicit pilot handle, timestamps and `wake=0`. Copy only reviewed active instance, workspace, handle and Sprite identifiers to `blood_fleet_targets`. Recheck the target list and artifact before setting that rollout to `running`. The pilot must verify before subsequent targets can proceed. Each invocation claims at most one machine. A changed digest or interrupted claim pauses the rollout for review.

Private Fly WebSockets use verified TLS over HTTP/1.1 and IPv4. A credential is sent only to the configured organization's exact relay host. Each parked client has its own peer ID. The router answers heartbeats while the guest sleeps and reattaches the existing T3 socket on activity. A route change or revocation closes the affected connections.

### Light standby on Canary

Set `resident_sprite` in the private router configuration to the exact Canary Sprite name selected for the trial. Omit it to keep the usual park timing. Use the matching guest build for closed-app returns. The option never targets the demo or a production server.

The window lasts five minutes from a focused, visible, recently interacted activity report that T3 accepts. A hidden client can keep its own authenticated transport during this window. The router handles repeated background reports and heartbeats locally and passes real requests through to T3. Each peer has its own timer. Closing the app releases the connection. The guest can finish the same window using short Fly leases, without retaining the app’s credentials.

The extra time costs running memory. After it expires, the normal pending work checks, agent and schedule protection and Fly idle timeout still apply. A full VM restore can take seconds.

### Measuring wake

To compare standby policies, use the same test server and a fresh read-only test session per run. Send a successful `server.reportClientActivity` with the web client’s 120-second TTL, then a hidden report. Leave only heartbeats for 220 seconds. Observe Fly status via the inventory endpoint without sending traffic to the guest. Time the first `server.probe` through the router and verify a fresh `serverTime`. Report the VM state alongside the latency. Revoke the test session and check that the machine eventually suspends on its own.

Time the initial document, a live T3 response, and a warm request separately. Only count a cold start after confirming Fly reported a suspended Sprite and then a resume. A matching authenticated browser navigation to `/` can receive the unmodified stock document while the router requests the actual environment from the guest. The router marks these static responses with `X-Turbostart-Source: native-stock`. API calls, private data, pairing links and version mismatches go to the guest. The sandbox-only benchmark in `scripts/measure-blood-wake.py` records separate samples for connection reuse and racing the start API. It does not measure T3 readiness.

## Native build

Use Blood 0.0.19 on Linux x86-64. Run from the repository root. No package installation from the TypeScript workspace is required.

```sh
(cd blood && BLOOD_NO_VERDICT_CACHE=1 ./with-t3-reader.sh blood test turbostart --dev)
(cd blood && BLOOD_NO_VERDICT_CACHE=1 ./with-t3-reader.sh blood test turbostart --release)
./blood/build-release.sh
./blood/turbostart edge --sandbox --bind 127.0.0.1 --port 18649 --data-dir "$(mktemp -d)"
```

The release script uses LLVM 23 and a matching `llvm-profdata`. It trains against synthetic SQLite, loopback, CLI and MCP workloads. Use `--no-pgo` to skip training. For local browser testing, open `http://127.0.0.1:18649/`. Use HTTPS on deployed hosts. Sandbox cookies are Secure and HttpOnly. A named data directory preserves local sessions across restarts.

### OCI image and Fly Machines

```sh
./blood/image/build.sh
podman run --rm --cap-drop=all --security-opt=no-new-privileges \
  --publish 127.0.0.1:18649:8080 localhost/turbostart-blood:preview
```

The build context includes the binary, the matched Linux loader and C runtime, CA certificates and a writable data directory. The image starts as UID 10001. The build uses a scratch base and disables networking. Check `/api/health` for the revision, runtime and sandbox flag. To transport the image, use `podman save --format oci-archive -o /tmp/turbostart-blood.oci.tar localhost/turbostart-blood:preview`.

`blood/image/fly.toml` configures a single service on port 8080 with automatic suspend and startup. Deploy the prebuilt digest to a dedicated preview app with Fly Machines access. Fly supplies the app name through `FLY_APP_NAME`. Use a single Machine for this disposable sandbox. Its SQLite data is local to the container and can be lost on replacement. Any volume mounted at `/data` must be writable by UID 10001. Never attach production volumes or vendor keys.

A Sprites token can run the image inside an existing Sprite with an OCI runtime. That measures container startup on a running host. Measuring Fly Machine boot or resume requires a separate Fly Machine. Time a direct HTTPS request only after confirming suspension and verify the returned body.

### Preview accounts

Use `owner@example.invalid` to try the dashboard. The preview displays the one-time code in the browser. Use a different local part at `example.invalid` for a teammate, or `operator@example.invalid` to inspect the simulated fleet. Each browser on each origin has an isolated sandbox with a 24-hour lifetime. The only synthetic shared credential accepted is `demo-key-not-a-secret`. Never enter production secrets.

The sandbox simulates sign-in, email delivery, billing, provisioning, recovery and a pairing link per server. It cannot send mail, charge cards, start customer machines, sync an identity directory or pair real devices. The sandbox flag is valid only in the preview stage. Without an explicit admin token, the sandbox generates an inaccessible administrative credential at boot. Existing preview deployments that pass a static web directory can opt into the native UI with an empty `native-panel` file under their data directory.

### Optional Cloudflare build

```sh
./blood/worker/build.sh
(cd blood/worker && wrangler deploy --dry-run)
```

Blood compiles the same panel, access checks, API handlers and HTML templates to WebAssembly. A separate JavaScript host connects the module to Workers HTTP, randomness and Durable Object storage. Build with `wasm-ld` on PATH. No TypeScript control bundle, React assets or vendor credentials are deployed. Previews have separate sessions. Switching from the earlier hybrid test build starts a fresh sandbox.

Use the external compatibility suite to compare the preview against the original application. Run `bun --no-env-file scripts/blood-journey.ts --hosted` to exercise signup through logout on both isolated previews. The script checks the sandbox header before making writes. For read-only comparisons use `bun --no-env-file scripts/blood-parity.ts --hosted --with-production --clients --rounds=3`.

### Workspace CLI and MCP

Both clients use the same 15 operations as the TypeScript client. Start with the eight read-only operations. The following commands show available scopes, display plans, and print the schema for requesting servers. The last command starts an MCP server over standard input and output.

```sh
./blood/turbostart cli --read-only --help
./blood/turbostart cli list-plans
./blood/turbostart cli create-servers --help
./blood/turbostart mcp --read-only
```

The default API is `https://turbostart-blood-preview.clutchd.workers.dev`. Set `TURBOSTART_PREVIEW_NATIVE=1` to use the dedicated Sprite directly. Plans and address checks require no token. For workspace operations, set `TURBOSTART_PREVIEW_TOKEN` in the process environment to an agent token from the preview workspace. Keep real customer credentials out of the preview. On Canary, update, transfer and deletion look up the server ID before submitting the confirmed change. Reassignment revokes previous connections. Both clients accept `--canary` or `--staging` to explicitly use the separate Canary service with `TURBOSTART_TOKEN` and optional `TURBOSTART_CF_ACCESS_TOKEN`. There is no production target.

```sh
./blood/turbostart cli --read-only list-workspaces
./blood/turbostart cli --read-only list-servers --workspace example
printf '%s\n' '{"workspace":"example","handle":"demoone"}' | ./blood/turbostart cli --read-only get-server -
```

The CLI accepts named flags, a JSON object, or `-` for JSON on stdin. Remove `--read-only` to enable changes. Each write requires explicit confirmation via `--confirm` or `"confirm": true`. Deletion also requires `--confirm-handle` matching the handle. A server order returns an owner approval link. Check it with `get-approval --approval-id ID` instead of resubmitting. Opening the link does not approve an order.

For local route, database and wake diagnostics use `./blood/turbostart cli --local --help` or `./blood/turbostart mcp --local --read-only --data-dir DIR --sqlite PATH`. The local MCP mode exposes operator tools in place of the workspace catalog.

After changing the shared command schemas or plans, regenerate the embedded catalog with `bun --no-env-file scripts/blood-catalog.ts`. To check for drift and compare the built binary with the TypeScript clients offline, run the following.

```sh
bun --no-env-file scripts/blood-catalog.ts --check
bun --no-env-file scripts/blood-parity.ts --clients
```

### Optional preview address index

Without an index, the Worker forwards valid name checks to the native server. To let the VM sleep, deploy this isolated Worker with a random 32-byte lowercase hex secret named `INDEX_TOKEN`. Place the same token in the native preview’s private data directory as `address-index-token` with mode 0600 and restart the edge process. Only enable this on the dedicated preview Sprite. The sync URL and Worker binding identify that preview. Keep the data directory outside the web root.

The single KV writer persists the opt-in and synchronizes only handle names to a Durable Object. Before a route change via HTTP, CLI or MCP, the writer invalidates the directory. If that fails, the write stops. After a durable commit it publishes a new snapshot with a single-use revision. An unpublished directory falls back to the native lookup. The native edge republishes in the background after opening its listener. Look for `X-Blood-Source: index` on valid name checks. Invalidate the index and disable Worker reads before restoring an older database or binary. Treat the opted-in database as secret.

### Streaming

The authenticated guest and loopback edge stream fixed-length and chunked T3 attachments up to 100 MiB. Ordinary request bodies remain capped at 4 MiB. The standalone HTTPS edge uses buffered ClientFetch with a single large transfer slot. Do not infer its memory cost from guest measurements.

The guest renews a 45-second lease during active work, imminent tasks, database failures and unconfirmed scheduled wakes. Supply `--sqlite`, `--handle` and `--edge-url` on a managed guest with `sprite-env`. Replacement multiplexed tunnels use the live roster to resume connected peers. The guest tests use isolated sockets and a synthetic T3 peer.

## Measure

```sh
./blood/turbostart bench
bun --no-env-file scripts/benchmark-blood.ts
```

The first command runs locally and rejects incomplete TCP exchanges. Each invocation opens over 1,000 loopback connections. Avoid running many benchmarks back to back or in parallel on a shared host.

The second command makes public, read-only HTTPS requests to the two previews. Add `--with-production` to include the live service. It warms each path once, rotates the order for 21 rounds, checks the response bodies and reports p50 and p95 in milliseconds. It requires the hosted preview’s index and stops on an invalid response and preserves the incomplete samples without reporting percentiles. Run it only when all services are healthy. Production uses separate hosts for HTML and API traffic, so compare the Cloudflare locations recorded in the samples as well as the times. HTML timing covers the document only. Measure a suspended VM separately.
