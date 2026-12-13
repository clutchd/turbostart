# TurboStart CLI

Run `bun install --frozen-lockfile` from the repository root with the Bun version pinned in the root package manifest. Use `bun run turboctl` for a workspace or [connect an MCP client](./mcp.md) to the same commands.

## Get connected

Have the workspace owner create a token in the [dashboard](https://turbostart.dev/dashboard). Start with read access and inject it into your environment as `TURBOSTART_TOKEN` from a secret manager. Keep credentials out of shell history and agent prompts. Prices and availability are public.

```sh
bun run turboctl list-plans
bun run turboctl check-address --handle acmeops
bun run turboctl --read-only list-workspaces
bun run turboctl get-access --workspace acme
bun run turboctl list-servers --workspace acme
```

Production is the default. Each token belongs to one workspace. Get its slug from `list-workspaces`. Add `--read-only` to block changes locally.

### Canary

Use `--staging` with a Canary workspace token. Cloudflare Access also protects the Canary API, including public availability checks. Sign in to [the Canary API](https://api.canary.turbostart.dev/api/health) and have your secret manager supply the raw JWT value of its `CF_Authorization` cookie as `TURBOSTART_CF_ACCESS_TOKEN`. The CLI sends that cookie only to `https://api.canary.turbostart.dev` in staging mode. It stops on redirects. Refresh the secret when your Access session expires.

## Request a server

Use 3–32 lowercase letters or digits for each new server handle. Select `starter` (Agent), `standard` (Developer) or `pro` (Power). Each write requires `--confirm`. Agents should ask the user for permission before sending it.

```sh
bun run turboctl create-servers --workspace acme --machine-tier starter --handle acmeops --confirm
```

Paid requests return an approval ID, monthly increase in USD cents, expiry time and a dashboard URL. The owner signs in at that URL to review the order and approve an existing subscription change or continue to Stripe Checkout. Returning a pending request is a successful CLI operation. Payment still needs approval.

Check the original request after the owner acts. Avoid resubmitting orders after a timeout. A second request can create a separate order.

```sh
bun run turboctl get-approval --approval-id "$APPROVAL_ID"
bun run turboctl get-server --workspace acme --handle acmeops
```

To request up to ten servers of the same size, pass a JSON array. A server defaults to the workspace owner. Assigning a teammate sends a ready email when delivery is configured. Add `--send-invite` to request delivery for the owner as well.

```sh
bun run turboctl create-servers --workspace acme --machine-tier standard \
  --servers '[{"handle":"acmeweb"},{"handle":"acmebuild","assigneeEmail":"alex@example.com"}]' --confirm
```

**Invites can provision immediately.** Set `TURBOSTART_INVITE_CODE` through your secret manager and explicitly add `--use-invite` to a confirmed `starter` request. Each server uses one redemption. Remove the secret after use. Enter ordinary discount codes during Stripe Checkout.

## Permissions

| Scope                   | Commands                                                                            |
| ----------------------- | ----------------------------------------------------------------------------------- |
| Public                  | `list-plans`, `check-address`                                                       |
| `read`                  | `list-workspaces`, `get-access`, `list-members`, `list-servers`, `get-server`       |
| `provision`             | `create-servers`, `get-approval`                                                    |
| `members`               | `invite-member`, `remove-member`, `rename-workspace`                                |
| `operate`               | `manage-server` with `health`, `metrics`, `start`, `suspend`, `restart` or `update` |
| `members` and `operate` | `reassign-server`                                                                   |
| `delete`                | `delete-server` also requires `--confirm-handle` matching `--handle` exactly        |

Health checks and metrics can wake a sleeping server. Use `get-server` for a passive status check. Deletion removes files and may change or cancel billing. Use the dashboard for pairing, policy and role changes, token management and payment approval. WorkOS handles email sign-in and links workspaces automatically.

## Automation

`--help` lists commands. Append `--help` to a command for its JSON Schema. Supply named flags, one JSON object, or `-` for JSON on standard input. JSON uses camelCase field names. The CLI writes results as JSON to stdout, reports errors on stderr and exits nonzero on failure.

```sh
printf '%s\n' '{"workspace":"acme","handle":"acmeops"}' | bun run turboctl get-server -
```
