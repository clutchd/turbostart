# TurboStart for MCP clients

The local stdio server gives an agent the same workspace operations as [the customer CLI](./cli.md). In production, a TurboStart workspace token is the only credential required.

## Connect

1. In the dashboard, create an agent token for the intended workspace. Start with read access.
2. Clone this repository and run `bun install --frozen-lockfile` at its root. Use the Bun version pinned in the root package manifest.
3. Save the token as `TURBOSTART_TOKEN` in your MCP host's secret store. Configure the host to pass it to the server process. Keep secrets out of chat, command arguments, and committed configuration.
4. Set the absolute path of your checkout in your MCP client's server configuration. This example starts in read-only mode.

```json
{
  "mcpServers": {
    "turbostart": {
      "command": "bun",
      "args": [
        "--no-env-file",
        "/absolute/path/to/turbostart/packages/mcp/src/index.ts",
        "--read-only"
      ]
    }
  }
}
```

Restart the server and ask the agent to list the workspace, current servers, and plans. The server writes only MCP traffic to stdout. The default environment is production.

For Canary, add `--staging` and use a staging workspace token. Cloudflare Access protects the Canary API. Provide `TURBOSTART_CF_ACCESS_TOKEN` through the MCP host’s secret store using the raw JWT from an existing [Canary API session](./cli.md#canary). The server sends it only as a cookie to `https://api.canary.turbostart.dev`. If Access requires a fresh sign-in, update that secret and restart the server. Keep the JWT out of tool arguments and configuration files.

## Give the agent specific permissions

`--read-only` hides write tools and rejects direct calls to them. To allow changes, remove the flag, restart the server, and grant only the relevant scopes on the token. The API enforces the workspace, token scopes, and the issuing user's current permissions. Keep your MCP client's confirmation prompts enabled for tools that change data.

| Scope                   | Tools                                                                         |
| ----------------------- | ----------------------------------------------------------------------------- |
| Public                  | `list_plans`, `check_address`                                                 |
| `read`                  | `list_workspaces`, `get_access`, `list_members`, `list_servers`, `get_server` |
| `provision`             | `create_servers`, `get_approval`                                              |
| `members`               | `rename_workspace`, `invite_member`, `remove_member`                          |
| `operate`               | `manage_server`                                                               |
| `operate` and `members` | `reassign_server`                                                             |
| `delete`                | `delete_server`                                                               |

All changes require `confirm: true`. Deletion also requires the exact handle in `confirmHandle`. Use `get_server` to check status without waking a sleeping server. Health checks and metrics can wake it.

## Provision a server

> Check whether studio12 is available. Show the monthly price of one Agent server and wait for me to confirm before requesting it.

A confirmed paid request returns an approval ID, cost, expiry, and a dashboard link. Compatible clients can offer to open the link. The workspace owner [reviews the change in TurboStart](./agent-payments.md) and completes checkout when required. Opening or dismissing the link leaves the request pending. Ask the agent to follow the same ID with `get_approval`. A new create request can start a separate order.

An invite can provision an Agent server immediately. To use one, configure `TURBOSTART_INVITE_CODE` as a separate process secret and explicitly request `useInvite: true` on the confirmed creation. Remove that secret when finished.

Use the dashboard to pair devices, manage identity providers, change administrator privileges, approve payments, or revoke the agent's token.
