# Managed server updates

Turbostart operators can deploy a reviewed fix to existing private Sprites 2 servers. A release of the dashboard alone leaves customer machines unchanged. Workspace owners, teammates and MCP clients cannot start a fleet rollout. The operator CLI uses the Cloudflare account and D1 permissions of the hosting operator. Restrict those credentials to operators who may maintain every tenant.

## Updates inside T3 Code

The host proxy runs the unmodified T3 service launcher under the Sprite supervisor. Paired clients with `environment:maintain` can use [Settings → Environments](https://t3.codes/docs/updating) to update an older server. Switch from **Map** to **List** to see the update arrow beside one server. The desktop client determines which version it offers. The About page describes the app itself. A browser served by the same machine can have a matching version even when a newer release exists.

T3 can download a release in advance. The user chooses when to install it. A direct update uses T3's own checks, handoff and recovery. It bypasses the turbostart release pin, idle check and VM checkpoint. The dashboard and fleet still use the reviewed release, take a checkpoint, stage the download, check again for active work and let T3 activate it. The router refreshes the displayed version from the public environment descriptor on reconnect without polling sleeping servers.

Sprites has no persistent user systemd session. The proxy runs the same `t3 __service-launcher` entry point used by T3's systemd unit. This is internal to T3. Before changing the pin, test an older private image through update, reconnect and a full proxy restart. Check that the environment ID survives, the CLI agrees with the running version and `capabilities.serverSelfUpdate` remains `boot-service`. Build and publish the tested golden checkpoint for new servers separately from rollout to existing machines.

## Check a reported connection or upload problem

Sign in with a platform operator account. Open **Dashboard → Dev tools**, search for the server and choose **Inspect**. The link `/dashboard?inspect=<handle>` opens the same panel. Use **Refresh sessions** to see whether the specific app is connected, offline or unavailable, and when it last connected. Sleeping machines require an explicit **Wake and check**.

Activity refreshes every 30 seconds while Dev tools is visible. Over the past 24 hours, a connection success means the WebSocket opened. An upload success means the server accepted the upload. Failed preflights, tickets and final requests retain their own step, response code and time. **Needs attention** includes a client type whose latest attempt failed, plus route and server warnings. A later success for another app or operation does not clear a failure. Multiple devices of the same app and OS share a row.

This history starts at deployment. Requests that never reached the router, including local network failures, leave no record. The public demo is excluded. The operator activity table contains no filenames, contents, raw URLs, IP addresses or credentials. It is separate from the existing network history. Expired rows are removed by the scheduled worker.

## Browser update discovery

At a hosted server URL, the sidebar compares the running server with the browser build. When both are 0.1.15, it can offer a Claude update while missing T3 Code 0.1.16. Downloading the new server in advance leaves the browser on 0.1.15. The [desktop release notes](https://github.com/pingdotgg/t3code/blob/v0.1.15/apps/web/src/state/desktopUpdate.ts) depend on a desktop bridge that browsers lack.

Set `T3_WEB_UPDATES` in the router deployment environment. Use `off` to keep each server’s bundled site. With `stock`, Alchemy verifies the pinned upstream archive and packages the official web client as Worker assets. The default `notes` mode also adds a dismissible **What’s new** panel and links to the [official changelog](https://github.com/pingdotgg/t3code/releases/tag/v0.1.16). The panel runs no JavaScript. The demo and native clients keep their existing behavior.

For the tested 0.1.15 → 0.1.16 combination, the router checks the original page fingerprint and live service capability before serving the newer browser build. Other pages and failed checks keep the original response. **About** now reports the browser build. Use the sidebar arrow to review the server and any provider updates, then choose **Update**. T3 still checks the session’s maintenance permissions. Reload after reconnecting to see the server’s own site again.

Before changing the pin, check the archive checksum in [the build script](../scripts/prepare-hosted-web.ts), the two index hashes in [the router](../apps/router/src/hosted-web.ts), the asset types used by both clients and [release highlights](../apps/router/src/web-release-notes.ts). Test the previous server at its own URL through pairing, confirmation and reconnect. Set `T3_WEB_UPDATES=off` and redeploy the router to withdraw the hosted client without restarting servers.

## Choose the patch

- `native-updates-v1` enables in-app updates on the original 0.1.15 and 0.1.16 hosting images. It replaces the turbostart proxy and briefly restarts T3 at its current version. It skips enabled servers and stops on an unexpected proxy source, service configuration, or newer staged runtime. Existing pairings and provider credentials stay in place.
- `t3-0.1.16` checks the running server and launcher. Older stable servers install the official pinned T3 release. Newer stable servers remain on their current version. An unrecognized track or an unexpected launcher mismatch requires review.
- `provider-updates-v1` repairs bundled provider executables on managed Linux x64 servers. It checks the downloaded Codex installer and Claude binary against pinned SHA-256 hashes. The initial versions are Codex 0.178.0 and Claude Code 2.1.348. Working installations keep their versions. Custom or unrecognized installations require review.

Each patch has a digest of the reviewed installation and check scripts. A worker with a different digest pauses the run. The catalog accepts no caller-supplied command or URL.

## Roll out

Use a checkout matching the deployed router. The migration runs with the router deployment. Set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in the operator environment. Production promotion reads the Canary database as well.

Choose a private pilot handle from the target stage. Inspect the included servers, exclusions and wake policy. A plan is read-only. Replace the example pilot and set `PLAN_HASH` to the approval value printed for that exact plan.

```sh
bun run fleet plan --stage canary --release t3-0.1.16 --pilot mytest
bun run fleet start --stage canary --release t3-0.1.16 --pilot mytest --approve "$PLAN_HASH"
bun run fleet status --stage canary
```

Use `--wake` on **both** plan and start for urgent repairs that should wake sleeping servers. This can incur compute charges. Otherwise they remain pending until observed running. Busy servers wait, even for urgent repairs. The updater checks for T3 work before installation and again before restarting. A restart briefly disconnects devices.

Verify the repair on an older disposable image as well. A pilot already on the target release exercises the checks without exercising the installer. After Canary completes, deploy the same reviewed code to production and plan again. Set `PROD_PLAN_HASH` from the production plan.

```sh
bun run fleet plan --stage prod --release t3-0.1.16 --pilot internal --wake
bun run fleet start --stage prod --release t3-0.1.16 --pilot internal --wake --approve "$PROD_PLAN_HASH"
bun run fleet status --stage prod
```

The approval value covers the stage, patch digest, pilot, wake policy and resolved targets. A change requires a new plan. The scheduler runs every two minutes. It verifies the pilot first, then processes up to five servers sequentially per pass. It checks the workspace, current instance and edge route before touching a VM. It takes a checkpoint before installation. Verification checks the live T3 version and launcher, plus the update advisories for a provider repair.

## Operate and recover

Set `ROLLOUT_ID` to the ID returned by start or status.

```sh
bun run fleet pause  --stage prod --id "$ROLLOUT_ID"
bun run fleet status --stage prod --id "$ROLLOUT_ID"
bun run fleet resume --stage prod --id "$ROLLOUT_ID"
bun run fleet cancel --stage prod --id "$ROLLOUT_ID"
```

Pause and cancel stop new work. An in-flight operation can finish. The first failure pauses the rollout. An interrupted worker leaves a claim that requires review after 20 minutes. Check the target's reason, checkpoint ID, service health and actual version before resuming. Resume retries failed targets. Cancel and replan if the patch or server assignment changed. A disk restore can overwrite newer work. Review recovery separately with the customer.

Completion applies to that run's target list. Review excluded servers and the `uncovered` list, which includes new or replaced instances. Recheck after restores. For a critical release, also publish and test the golden image used for new signups. Its build hash includes the hosting scripts so the image can be rebuilt even when the T3 version stays the same.

## Add a fix

Change the stable server target in [releases.ts](../packages/core/src/releases.ts) or add a named, narrowly scoped repair in [server-updates.ts](../apps/router/src/server-updates.ts). Include a check that demonstrates the bug is fixed, an idle check, a recovery path and a second-run test. Update the [managed image](../apps/router/src/blueprint.ts) as needed. Keep project files, user credentials and customer-managed software outside the patch.
