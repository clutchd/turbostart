import { parseArgs } from "node:util";
import type { MachineTier } from "@turbostart/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import QRCode from "qrcode";
import {
  createPromoCode,
  deprovisionHandle,
  getPoolStatus,
  launchDrizzleStudio,
  listPromoCodes,
  requestLoginEmail,
  runSignupBenchmark,
  signupFunnel,
  warmPoolSprites,
} from "./ops.ts";
import {
  createPairing,
  createSnapshot,
  healthCheck,
  listSnapshots,
  provisionInstance,
  restartT3,
  rollbackSnapshot,
  teardownInstance,
  updateT3,
} from "./provisioner.ts";
import { RouterClientDryRun, makeRouterClientLive } from "./router-client.ts";
import { SpritesClientDryRun, SpritesClientLive } from "./sprites.ts";
import { checkUsage } from "./usage.ts";

const USAGE = `turbostart CLI: Managed hosting & recovery for official T3 Code on Fly.io Sprites

Usage:
  bun run turbostart provision  --handle <slug> --name <label> --email <addr> [options]
  bun run turbostart pair       --handle <slug> [--email <addr>] [--ttl 30m]
  bun run turbostart health     --handle <slug>
  bun run turbostart restart    --handle <slug>
  bun run turbostart update     --handle <slug>
  bun run turbostart checkpoint --handle <slug> [--comment "before upgrade"]
  bun run turbostart snapshots  --handle <slug>
  bun run turbostart rollback   --handle <slug> --checkpoint <id>
  bun run turbostart teardown    --handle <slug>
  bun run turbostart deprovision --handle <slug> [--stage prod]
  bun run turbostart pool        <status|warm> [--count 2] [--stage prod]
  bun run turbostart promo       <list|create> [--code CODE] [--percent-off 100] [--max-redemptions 1] [--note TEXT] [--stage prod] [--dry-run]
  bun run turbostart bench       [--stage prod] [--max-ms 10000] [--keep]
  bun run turbostart funnel      [--stage prod]
  bun run turbostart usage       (read-only Fly and D1 audit across production and staging)
  bun run turbostart auth        code --email <addr> [--stage prod]
  bun run turbostart db          studio [--stage prod] [--port 4983]

Options:
  --org <slug>            Organization slug (defaults to handle; use a business org for multi-VM)
  --tier <tier>           Machine tier: starter | standard | pro (default: starter)
  --domain <domain>       Base domain (default: TURBOSTART_DOMAIN or turbostart.dev)
  --stage <stage>         Target stage for pool/promo/bench (default: prod)
  --skills-repo <url>     Optional Git URL with organization AGENTS.md and .agents/skills/
  --install-executor      Install Bun + Executor CLI on the Sprite
  --connect               Also request a T3 Connect code for --email
  --register-org          Persist instance in D1 under --org (enforces org subscription & cap)
  --bypass-billing        Skip org billing gate during internal/admin provisioning
  --dry-run               Simulate Fly.io Sprites & Cloudflare router without external API calls
  --json                  Print raw JSON output
`;

const makeRuntimeLayer = (dryRun: boolean) => {
  if (dryRun) {
    return Layer.mergeAll(SpritesClientDryRun, RouterClientDryRun);
  }
  const apiUrl = process.env.TURBOSTART_API_URL;
  const adminToken = process.env.ROUTER_ADMIN_TOKEN;
  const routerLayer =
    apiUrl && adminToken ? makeRouterClientLive({ apiUrl, adminToken }) : RouterClientDryRun;
  return Layer.mergeAll(SpritesClientLive, routerLayer);
};

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") {
    console.log(USAGE);
    return;
  }

  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      handle: { type: "string" },
      name: { type: "string" },
      email: { type: "string" },
      org: { type: "string" },
      tier: { type: "string" },
      domain: { type: "string" },
      stage: { type: "string", default: "prod" },
      count: { type: "string" },
      code: { type: "string" },
      "percent-off": { type: "string" },
      "max-redemptions": { type: "string" },
      note: { type: "string" },
      "max-ms": { type: "string" },
      port: { type: "string" },
      keep: { type: "boolean", default: false },
      "skills-repo": { type: "string" },
      "install-executor": { type: "boolean", default: false },
      connect: { type: "boolean", default: false },
      "register-org": { type: "boolean", default: false },
      "bypass-billing": { type: "boolean", default: false },
      ttl: { type: "string" },
      comment: { type: "string" },
      checkpoint: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    strict: true,
  });

  if (command === "usage") {
    const report = await checkUsage();
    console.log(JSON.stringify(report, null, 2));
    if (report.alerts.length) process.exitCode = 2;
    return;
  }

  if (command === "funnel") {
    console.log(JSON.stringify(await signupFunnel(values.stage), null, 2));
    return;
  }

  if (command === "pool") {
    const sub = positionals[0] ?? "status";
    if (sub === "status") {
      console.log(JSON.stringify(await getPoolStatus(values.stage), null, 2));
      return;
    }
    if (sub === "warm") {
      const count = Math.max(1, Math.min(5, Number.parseInt(values.count ?? "2", 10) || 2));
      const created = await warmPoolSprites({ stage: values.stage, count });
      console.log(JSON.stringify({ stage: values.stage, created }, null, 2));
      return;
    }
    console.error(`Unknown pool subcommand: ${sub}`);
    process.exit(1);
  }

  if (command === "promo") {
    const sub = positionals[0] ?? "list";
    if (sub === "list") {
      if (values["dry-run"]) {
        console.log("Dry run: no invite codes read.");
        return;
      }
      console.log(JSON.stringify(await listPromoCodes(values.stage), null, 2));
      return;
    }
    if (sub === "create") {
      if (!values.code) {
        console.error("promo create requires --code <CODE>");
        process.exit(1);
      }
      const saved = await createPromoCode({
        stage: values.stage,
        code: values.code,
        percentOff: Number(values["percent-off"] ?? "100"),
        maxRedemptions: Number(values["max-redemptions"] ?? "1"),
        note: values.note ?? null,
        dryRun: values["dry-run"],
      });
      console.log(JSON.stringify(saved, null, 2));
      return;
    }
    console.error(`Unknown promo subcommand: ${sub}`);
    process.exit(1);
  }

  if (command === "auth") {
    const sub = positionals[0] ?? "code";
    if (sub === "code") {
      if (!values.email) {
        console.error("auth code requires --email <addr>");
        process.exit(1);
      }
      console.log(
        JSON.stringify(
          await requestLoginEmail({ email: values.email, stage: values.stage }),
          null,
          2,
        ),
      );
      return;
    }
    console.error(`Unknown auth subcommand: ${sub}`);
    process.exit(1);
  }

  if (command === "db") {
    const sub = positionals[0] ?? "studio";
    if (sub === "studio") {
      const port = values.port ? Number.parseInt(values.port, 10) : 4983;
      const exitCode = await launchDrizzleStudio({ stage: values.stage, port });
      process.exit(exitCode);
    }
    console.error(`Unknown db subcommand: ${sub}`);
    process.exit(1);
  }

  if (command === "deprovision") {
    if (!values.handle) {
      console.error("deprovision requires --handle <slug>");
      process.exit(1);
    }
    const report = await deprovisionHandle({ handle: values.handle, stage: values.stage });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (command === "bench") {
    const report = await runSignupBenchmark({ stage: values.stage, keep: values.keep });
    console.log(JSON.stringify(report, null, 2));
    const maxMs = values["max-ms"] ? Number.parseInt(values["max-ms"], 10) : undefined;
    if (maxMs && report.timingsMs.ready > maxMs) {
      console.error(`Benchmark exceeded --max-ms=${maxMs}: ready in ${report.timingsMs.ready}ms`);
      process.exit(1);
    }
    return;
  }

  const handle = values.handle;
  if (!handle) {
    console.error("Missing required --handle <slug>");
    process.exit(1);
  }

  const baseDomain = values.domain ?? process.env.TURBOSTART_DOMAIN ?? "turbostart.dev";
  const layer = makeRuntimeLayer(values["dry-run"]);

  switch (command) {
    case "provision": {
      if (!values.name || !values.email) {
        console.error("provision requires --handle, --name, and --email");
        process.exit(1);
      }
      const tier = (values.tier ?? "starter") as MachineTier;
      const result = await Effect.runPromise(
        provisionInstance({
          handle,
          displayName: values.name,
          userEmail: values.email,
          orgSlug: values.org,
          machineTier: tier,
          baseDomain,
          skillsRepo: values["skills-repo"] ?? process.env.DEFAULT_SKILLS_REPO,
          installExecutor: values["install-executor"] || process.env.INSTALL_EXECUTOR === "1",
          requestT3Connect: values.connect,
          pairingTtl: values.ttl,
          registerInOrg: values["register-org"],
          bypassBilling: values["bypass-billing"],
        }).pipe(Effect.provide(layer)),
      );

      if (values.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }

      const qr = await QRCode.toString(result.pairing.pairUrl, {
        type: "terminal",
        small: true,
      });

      console.log(`\nturbostart instance ready${values["dry-run"] ? " (dry-run)" : ""}`);
      console.log(`  URL:          ${result.publicUrl}`);
      console.log(`  Organization: ${result.orgSlug}`);
      console.log(`  Fly Sprite:   ${result.spriteName} (${result.spriteUrl})`);
      console.log(`  Checkpoint:   ${result.baselineCheckpointId} (baseline rollback)`);
      console.log(`  T3 Version:   ${result.t3Version}`);
      console.log(`  Pair Link:    ${result.pairing.pairUrl}`);
      console.log(
        `  Open ${result.pairing.mobileAppLink} and paste the private link into Address.`,
      );
      console.log(`  Expires:      ${result.pairing.expiresAt}`);
      if (result.t3Connect?.code) {
        console.log(`  T3 Connect:   ${result.t3Connect.code} (for ${values.email})`);
      }
      console.log("\nScan with the official T3 Code mobile app:\n");
      console.log(qr);
      console.log(`  iOS:     ${result.apps.ios}`);
      console.log(`  Android: ${result.apps.android}\n`);
      return;
    }

    case "pair": {
      const result = await Effect.runPromise(
        createPairing({
          handle,
          baseDomain,
          ttl: values.ttl,
          userEmail: values.email,
        }).pipe(Effect.provide(layer)),
      );
      if (values.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      const qr = await QRCode.toString(result.pairing.pairUrl, {
        type: "terminal",
        small: true,
      });
      console.log(`\nPairing link for ${result.publicUrl}`);
      console.log(`  Pair link:   ${result.pairing.pairUrl}`);
      console.log(
        `  Open ${result.pairing.mobileAppLink} and paste the private link into Address.`,
      );
      console.log(`  Expires:     ${result.pairing.expiresAt}\n`);
      console.log(qr);
      return;
    }

    case "health": {
      const report = await Effect.runPromise(healthCheck(handle).pipe(Effect.provide(layer)));
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    case "restart": {
      const report = await Effect.runPromise(restartT3(handle).pipe(Effect.provide(layer)));
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    case "update": {
      const result = await Effect.runPromise(updateT3(handle).pipe(Effect.provide(layer)));
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    case "checkpoint": {
      const result = await Effect.runPromise(
        createSnapshot({ handle, comment: values.comment }).pipe(Effect.provide(layer)),
      );
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    case "snapshots": {
      const result = await Effect.runPromise(listSnapshots(handle).pipe(Effect.provide(layer)));
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    case "rollback": {
      if (!values.checkpoint) {
        console.error("rollback requires --checkpoint <id>");
        process.exit(1);
      }
      const result = await Effect.runPromise(
        rollbackSnapshot({ handle, checkpointId: values.checkpoint }).pipe(Effect.provide(layer)),
      );
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    case "teardown": {
      const result = await Effect.runPromise(teardownInstance(handle).pipe(Effect.provide(layer)));
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    default:
      console.error(`Unknown command: ${command}\n\n${USAGE}`);
      process.exit(1);
  }
}

await main();
