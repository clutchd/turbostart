# Managed T3 Code on Canary

[Canary](https://canary.turbostart.dev/) uses the managed T3 Code signup flow. Choose an address, sign in by email and select a server size. Checkout uses Stripe’s sandbox for approved accounts. Provisioning creates a real machine with hosting costs.

Open the [dashboard](https://canary.turbostart.dev/dashboard) to check status and choose **Connect**. If Cloudflare Access prompts for a sign-in, use **Open in browser**. After pairing, choose an AI provider in T3 Code. Add any optional app connections under **MCP servers**.

## Check who can connect

In the [server dashboard](https://canary.turbostart.dev/dashboard), choose **Connections** under the server address. The assignee, workspace admins and owner can check access. Loading the dashboard leaves sleeping servers alone. Choose **Wake and check** to inspect one.

- **Sessions** shows browsers, apps and other clients with access. One device can have several sessions. Expand one to see its sign-in method, permissions, reported network address and expiry. Device names come from clients. Proxies can obscure the original address.
- **Connected** means T3 reported an open connection at the time shown. Choose **Refresh** to check again. If the live check fails, the CLI can still list grants. In that case, connection status is unknown.
- **Pairing links** lists unused links and requests. Trusted T3 Connect devices have their own section. Pairing secrets and approval codes stay on the machine.
- **Revoke** ends the selected session or invalidates the selected link. For T3 Connect, removing trust also ends related sessions. If device approval is off, the device can connect again. Select the optional checkbox to expire previous Turbostart setup URLs for that server. Review remaining pairing links and workspace permissions separately.

With **Team & settings → Permissions → Access everyone’s servers** off, regular members see only servers assigned to them. Owners and admins see all servers in the workspace. Turning off sharing leaves existing devices paired. Review **Connections** separately to remove access.

The access check opens a temporary, read-only T3 session on the server and revokes it after the snapshot. It expires after 30 seconds if interrupted. The dashboard keeps the snapshot in memory while the panel is open. The panel covers incoming T3 access. It does not inventory outgoing services or network traffic.

## Optional setup experiment

In the separate [assistant experiment](https://canary.turbostart.dev/assistant), type “We’re out of milk and eggs, and I need to call the dentist.” Review the suggestions, remove anything you don’t want and choose **Save to my lists**. Groceries appear on the shopping list. Tasks stay on the home screen until you check them off.

### What runs where

- **Groceries** works without an AI account. Check off an item and set a repeat interval. When the interval passes, the item appears under **Running low?** until you add it back or turn off the repeat.
- **Inbox cleanup** counts senders with unsubscribe headers. Choose an MBOX archive or saved EML messages. Files stay in the current tab. Open a sender in your mail app to confirm an unsubscribe. Closing the screen clears the scan. A sample inbox is available.
- **Daily check** saves your lists, preferences and schedule in a separate Canary database under your Cloudflare Access identity. A Worker checks the local time each minute and leaves a summary in the app once a day. The check works while your laptop is off. Turning it off removes the synced copy and saves the current lists in that browser.
- **My setup** lets you choose Meta Llama, IBM Granite or no AI. Canary sends the note you submit to Cloudflare Workers AI. The limit is 30 requests per Access identity per UTC day. Grocery lists, AI suggestions and mailbox contents are excluded from operational telemetry.
- **Share a blank setup** copies a link to a tool. Recipients need Canary access. Lists, account information, files and tokens never travel in the link.

### Take it home

Choose **My setup → Download my assistant**. Unzip the folder somewhere private. The archive contains your lists in plain text. It excludes credentials, mailbox contents, third-party accounts, chats and the contents of managed VMs.

- Double-click `Turbostart.html` to work offline in a browser. Edits stay in that browser. Checks run while the page is open.
- For background checks on Linux, run `sh Start.sh` with Node.js 22+ or Bun. Open `http://127.0.0.1:4317` on the same machine and keep the process running. To use another port, set `PORT`.
- Choose an optional T3 Code or OpenCode companion in **My setup**. Install the official application, then run `sh "Start with my app.sh"` instead of the basic launcher. Set `COMPANION_PORT` if the default port is already in use. Sign in to the companion separately. Use the extracted folder as its project.
- To connect a model on Linux, set `AI_BASE_URL` and `AI_MODEL` in the environment. Set `AI_KEY` there only when the endpoint requires it. An OpenAI-compatible endpoint on localhost works, including Ollama with an installed model. Remote endpoints require HTTPS. Selecting **Off** disables AI in the interface.
- Move changes between copies with **Back up my setup** and **Restore**. The browser accepts a Turbostart zip or the versioned `assistant.json` file. Restoring in Canary leaves cloud sync off until you enable it. Independent copies do not synchronize with each other.

## Contribute

Run `bun install --frozen-lockfile` and `bun run --cwd apps/web build:canary`. The Canary web build includes the standalone Linux runtime and offline assets. Both builds open on managed T3 Code hosting. Only Canary loads the assistant at `/assistant`. The versioned data format, model response adapters and reminder rules live in [assistant.ts](../packages/core/src/assistant.ts). The [companion registry](../packages/core/src/companions.ts) defines the executable and fixed arguments for each application. Imported files can only select a known application.

The Canary site uses an existing Cloudflare Access application and its team issuer. Set `CANARY_ACCESS_AUD` to its audience tag and `CANARY_ACCESS_ISSUER` to the HTTPS team origin without a trailing slash. The Worker verifies signed Access tokens for its API. To show **Connect Gmail**, supply `CANARY_GOOGLE_CLIENT_ID` for a Google web client with the Canary origin and Gmail metadata permission. The optional connection requests only sender and unsubscribe headers from up to 100 recent promotions. Tokens stay in browser memory.

Run `bun scripts/infra.ts plan --stage canary`, then `bun run deploy -- --stage canary`. These select the web app, its Worker bindings, cron and dedicated D1 database through Alchemy. The deploy script resolves the original state key internally so the existing infrastructure keeps its identity. For dashboard API changes, add `--with-router` to both commands. This includes the Canary router and its dependencies. Use Canary credentials and check the plan for changes to test billing and database bindings before deploying. Production and Access policies stay outside these targets.

For private test servers, set `CANARY_SERVER_HANDLES` to the complete comma-separated list of handles in the deploy environment or the repo’s ignored `.env.local`. Keep `STRIPE_TEST_EMAILS` set for sandbox checkout. Run both Canary commands with `--with-router` to attach an HTTPS hostname and an exact route for each `<handle>.canary.turbostart.dev`. Check the plan before deploying. The dashboard and API use separate Canary data, and new Sprites 2 machines use a `ts-canary-` prefix. A Cloudflare Access login in front of the server can prevent native clients from pairing.
