# Turbostart on Canary

On [Canary](https://canary.turbostart.dev/), type “We’re out of milk and eggs, and I need to call the dentist.” Review the suggestions, remove anything you don’t want and choose **Save to my lists**. Groceries appear on the shopping list. Tasks stay on the home screen until you check them off.

## What runs where

- **Groceries** works without an AI account. Check off an item and set a repeat interval. When the interval passes, the item appears under **Running low?** until you add it back or turn off the repeat.
- **Inbox cleanup** counts senders with unsubscribe headers. Choose an MBOX archive or saved EML messages. Files stay in the current tab. Open a sender in your mail app to confirm an unsubscribe. Closing the screen clears the scan. A sample inbox is available.
- **Daily check** saves your lists, preferences and schedule in a separate Canary database under your Cloudflare Access identity. A Worker checks the local time each minute and leaves a summary in the app once a day. The check works while your laptop is off. Turning it off removes the synced copy and saves the current lists in that browser.
- **My setup** lets you choose Meta Llama, IBM Granite or no AI. Canary sends the note you submit to Cloudflare Workers AI. The limit is 30 requests per Access identity per UTC day. Grocery lists, AI suggestions and mailbox contents are excluded from operational telemetry.
- **Share a blank setup** copies a link to a tool. Recipients need Canary access. Lists, account information, files and tokens never travel in the link.

The [hosting page](https://canary.turbostart.dev/hosting) and [server dashboard](https://canary.turbostart.dev/dashboard) use the existing managed T3 Code service. The assistant runs separately. Choosing a Linux companion does not provision or bill for a server.

## Take it home

Choose **My setup → Download my assistant**. Unzip the folder somewhere private. The archive contains your lists in plain text. It excludes credentials, mailbox contents, third-party accounts, chats and the contents of managed VMs.

- Double-click `Turbostart.html` to work offline in a browser. Edits stay in that browser. Checks run while the page is open.
- For background checks on Linux, run `sh Start.sh` with Node.js 22+ or Bun. Open `http://127.0.0.1:4317` on the same machine and keep the process running. To use another port, set `PORT`.
- Choose an optional T3 Code or OpenCode companion in **My setup**. Install the official application, then run `sh "Start with my app.sh"` instead of the basic launcher. Set `COMPANION_PORT` if the default port is already in use. Sign in to the companion separately. Use the extracted folder as its project.
- To connect a model on Linux, set `AI_BASE_URL` and `AI_MODEL` in the environment. Set `AI_KEY` there only when the endpoint requires it. An OpenAI-compatible endpoint on localhost works, including Ollama with an installed model. Remote endpoints require HTTPS. Selecting **Off** disables AI in the interface.
- Move changes between copies with **Back up my setup** and **Restore**. The browser accepts a Turbostart zip or the versioned `assistant.json` file. Restoring in Canary leaves cloud sync off until you enable it. Independent copies do not synchronize with each other.

## Contribute

Run `bun install --frozen-lockfile` and `bun run --cwd apps/web build:canary`. The Canary web build includes the standalone Linux runtime and offline assets. The default web build keeps the original hosting flow. The versioned data format, model response adapters and reminder rules live in [assistant.ts](../packages/core/src/assistant.ts). The [companion registry](../packages/core/src/companions.ts) defines the executable and fixed arguments for each application. Imported files can only select a known application.

The Canary site uses an existing Cloudflare Access application and its team issuer. Set `CANARY_ACCESS_AUD` to its audience tag and `CANARY_ACCESS_ISSUER` to the HTTPS team origin without a trailing slash. The Worker verifies signed Access tokens for its API. To show **Connect Gmail**, supply `CANARY_GOOGLE_CLIENT_ID` for a Google web client with the Canary origin and Gmail metadata permission. The optional connection requests only sender and unsubscribe headers from up to 100 recent promotions. Tokens stay in browser memory.

Run `bun run plan:canary`, then `bun run deploy:canary`. These select the web app, its Worker bindings, cron and dedicated D1 database through Alchemy. The deploy script resolves the original state key internally so the existing infrastructure keeps its identity. The Canary deploy leaves managed VMs, billing, Access policies and the production stack untouched.
