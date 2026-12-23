# Moving a T3 environment off Sprites

This is a cutover design. The local wake lab discards its home directory. A replacement host first needs durable per-tenant storage, an isolated network path, and a Turbostart driver for provisioning, routing, wake, scheduled jobs and recovery. Keep billing and the public hostname independent of that driver.

## What can move

Use [Fly's supported SSH file transfer](https://docs.fly.io/sprites/sprites-2/ssh) for the home directory, project roots and persistent service data. A [Sprite checkpoint](https://docs.fly.io/sprites/api/2026-12-01/checkpoints/create-a-checkpoint) captures filesystem and services without runtime memory. Keep a checkpoint for recovery on Fly. Build the new microVM from a clean guest and the same official T3 version.

A local offline rehearsal with a synthetic T3 Code 0.1.16 profile preserved the environment ID, Git contents and an attachment. An existing bearer session obtained a new WebSocket ticket and answered a probe. A revoked session still received HTTP 401. Registering a project showed that T3 kept its old absolute workspace path after a move. Restoring the original guest path let T3 serve the project file again.

The rehearsal used local copies. Fly transport, browser/device-bound proofs, mobile clients, external provider sign-ins, scheduled work and a live routing change still need a Canary rehearsal.

## Canary rehearsal before any customer move

1. Inventory paths, working trees, linked worktrees, UIDs/GIDs, file modes, links, service definitions, scheduled tasks and the installed T3 and CLI versions. Recreate the same mount points, including `/home/sprite`. Give the destination its own host identity and infrastructure credentials.
2. Stage the data on a private encrypted volume. Preserve the full T3 profile, including its database, attachments, identity, signing material and revocations. Keep credentials out of logs. Re-inject managed settings separately. Keep destination ingress, automatic wake, outbound agents and schedules disabled.
3. Block new work, drain active turns, stop scheduled execution and quiesce T3 and all writers. Take a final source checkpoint where supported. Complete the final file sync, including deletions since the first pass, and verify the copy before starting any services. Check database integrity with all related journal files present.
4. Test the isolated destination with the original project paths. Verify environment identity, a signed file download, attachment bytes, active and revoked sessions, real desktop and mobile reconnects, provider auth and the expected next scheduled run. Have a re-pairing and provider sign-in path ready.
5. Keep the source fenced. Change the route behind the existing hostname, transfer scheduling ownership exactly once, and allow writes on the destination. Verify a new turn, an upload and a full sleep/wake cycle. Watch failed tickets, reconnects and scheduled jobs.
6. Keep the stopped source for a defined rollback window. Before reverting, fence the destination and reconcile writes and revocations made since the switch. Only one copy may accept work. Retire the old data and credentials after verification.
