import { parseArgs } from "node:util";
import { MachineTier } from "@turbostart/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import QRCode from "qrcode";
import {
  deprovisionHandle,
  getPoolStatus,
  hardenOriginHandle,
  isDestructiveStage,
  launchDrizzleStudio,
  requestLoginEmail,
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
import { RouterClientDryRun, RouterClientLive } from "./router-client.ts";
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
  bun run turbostart deprovision --handle <slug> --stage <canary|prod>
  bun run turbostart harden-origin --handle <slug> --stage <canary|prod>
  bun run turbostart pool        <status|warm> [--count 2] [--stage prod]
  bun run turbostart funnel      [--stage prod]
  bun run turbostart usage       (read-only Fly and D1 audit across production and Canary)
  bun run turbostart auth        code --email <addr> [--stage prod]
  bun run turbostart db          studio [--stage prod] [--port 4983]

Options:
  --org <slug>            Organization slug (defaults to handle; use a business org for multi-VM)
  --tier <tier>           Machine tier: starter | standard | pro (default: starter)
  --domain <domain>       Base domain (default: TURBOSTART_DOMAIN or turbostart.dev)
  --stage <stage>         Target stage for admin commands (default: prod; required for deprovision & harden-origin)
  --skills-repo <url>     Optional Git URL with organization AGENTS.md and .agents/skills/
  --install-executor      Install Bun + Executor CLI on the Sprite
  --connect               Also request a T3 Connect code for --email
  --register-org          Persist instance in D1 under --org (enforces org subscription & cap)
  --bypass-billing        Skip org billing gate during internal/admin provisioning
  --dry-run               Simulate Fly.io Sprites & Cloudflare router without external API calls
  --json                  Print raw JSON output
`;

const DRY_RUN_COMMANDS = new Set([
  "provision",
  "pair",
  "health",
  "restart",
  "update",
  "checkpoint",
  "snapshots",
  "rollback",
  "teardown",
]);

const SUBCOMMAND_GROUPS = new Set(["pool", "auth", "db"]);

const makeRuntimeLayer = (dryRun: boolean, requireRouter: boolean) =>
  dryRun
    ? Layer.mergeAll(SpritesClientDryRun, RouterClientDryRun)
    : Layer.mergeAll(
        SpritesClientLive,
        requireRouter
          ? RouterClientLive
          : RouterClientLive.pipe(Layer.catchTag("Router.ClientError", () => RouterClientDryRun)),
      );

export interface CliIo {
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
}

export async function runCli(argv: ReadonlyArray<string>, io?: CliIo): Promise<number> {
  const stdout = io?.stdout ?? ((line: string) => console.log(line));
  const stderr = io?.stderr ?? ((line: string) => console.error(line));

  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") {
    stdout(USAGE);
    return 0;
  }

  const { values, positionals } = parseArgs({
    args: [...rest],
    allowPositionals: true,
    options: {
      handle: { type: "string" },
      name: { type: "string" },
      email: { type: "string" },
      org: { type: "string" },
      tier: { type: "string" },
      domain: { type: "string" },
      stage: { type: "string" },
      count: { type: "string" },
      port: { type: "string" },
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

  if (values["dry-run"] && !DRY_RUN_COMMANDS.has(command)) {
    const sub = SUBCOMMAND_GROUPS.has(command) && positionals[0] ? ` ${positionals[0]}` : "";
    stderr(`--dry-run is not supported for "${command}${sub}".`);
    return 1;
  }

  const adminStage = values.stage ?? "prod";

  if (command === "usage") {
    const report = await checkUsage();
    stdout(JSON.stringify(report, null, 2));
    return report.alerts.length ? 2 : 0;
  }

  if (command === "funnel") {
    stdout(JSON.stringify(await signupFunnel(adminStage), null, 2));
    return 0;
  }

  if (command === "pool") {
    const sub = positionals[0] ?? "status";
    if (sub === "status") {
      stdout(JSON.stringify(await getPoolStatus(adminStage), null, 2));
      return 0;
    }
    if (sub === "warm") {
      const count = Math.max(1, Math.min(5, Number.parseInt(values.count ?? "2", 10) || 2));
      const created = await warmPoolSprites({ stage: adminStage, count });
      stdout(JSON.stringify({ stage: adminStage, created }, null, 2));
      return 0;
    }
    stderr(`Unknown pool subcommand: ${sub}`);
    return 1;
  }

  if (command === "auth") {
    const sub = positionals[0] ?? "code";
    if (sub === "code") {
      if (!values.email) {
        stderr("auth code requires --email <addr>");
        return 1;
      }
      stdout(
        JSON.stringify(
          await requestLoginEmail({ email: values.email, stage: adminStage }),
          null,
          2,
        ),
      );
      return 0;
    }
    stderr(`Unknown auth subcommand: ${sub}`);
    return 1;
  }

  if (command === "db") {
    const sub = positionals[0] ?? "studio";
    if (sub === "studio") {
      const port = values.port ? Number.parseInt(values.port, 10) : 4983;
      return launchDrizzleStudio({ stage: adminStage, port });
    }
    stderr(`Unknown db subcommand: ${sub}`);
    return 1;
  }

  if (command === "deprovision") {
    if (!values.handle) {
      stderr("deprovision requires --handle <slug>");
      return 1;
    }
    if (!isDestructiveStage(values.stage)) {
      stderr(
        values.stage
          ? `Invalid --stage "${values.stage}" for deprovision. Expected: canary | prod`
          : "deprovision requires an explicit --stage <canary|prod>",
      );
      return 1;
    }
    const report = await deprovisionHandle({ handle: values.handle, stage: values.stage });
    stdout(JSON.stringify(report, null, 2));
    return 0;
  }

  if (command === "harden-origin") {
    if (!values.handle) {
      stderr("harden-origin requires --handle <slug>");
      return 1;
    }
    if (!isDestructiveStage(values.stage)) {
      stderr(
        values.stage
          ? `Invalid --stage "${values.stage}" for harden-origin. Expected: canary | prod`
          : "harden-origin requires an explicit --stage <canary|prod>",
      );
      return 1;
    }
    const report = await hardenOriginHandle({ handle: values.handle, stage: values.stage });
    stdout(JSON.stringify(report, null, 2));
    return 0;
  }

  const handle = values.handle;
  if (!handle) {
    stderr("Missing required --handle <slug>");
    return 1;
  }

  const baseDomain = values.domain ?? process.env.TURBOSTART_DOMAIN ?? "turbostart.dev";
  const spritesLayer = values["dry-run"] ? SpritesClientDryRun : SpritesClientLive;
  const strictLayer = makeRuntimeLayer(values["dry-run"], true);
  const telemetryLayer = makeRuntimeLayer(values["dry-run"], false);

  switch (command) {
    case "provision": {
      if (!values.name || !values.email) {
        stderr("provision requires --handle, --name, and --email");
        return 1;
      }
      const tier = values.tier ?? "starter";
      if (!Schema.is(MachineTier)(tier)) {
        stderr(`Invalid --tier "${tier}". Expected: starter | standard | pro`);
        return 1;
      }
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
        }).pipe(Effect.provide(strictLayer)),
      );

      if (values.json) {
        stdout(JSON.stringify(result, null, 2));
        return 0;
      }

      const qr = await QRCode.toString(result.pairing.pairUrl, {
        type: "terminal",
        small: true,
      });

      stdout(`\nturbostart instance ready${values["dry-run"] ? " (dry-run)" : ""}`);
      stdout(`  URL:          ${result.publicUrl}`);
      stdout(`  Organization: ${result.orgSlug}`);
      stdout(`  Fly Sprite:   ${result.spriteName} (${result.spriteUrl})`);
      stdout(`  Checkpoint:   ${result.baselineCheckpointId} (baseline rollback)`);
      stdout(`  T3 Version:   ${result.t3Version}`);
      stdout(`  Pair Link:    ${result.pairing.pairUrl}`);
      stdout(`  Open ${result.pairing.mobileAppLink} and paste the private link into Address.`);
      stdout(`  Expires:      ${result.pairing.expiresAt}`);
      if (result.t3Connect?.code) {
        stdout(`  T3 Connect:   ${result.t3Connect.code} (for ${values.email})`);
      }
      stdout("\nScan with the official T3 Code mobile app:\n");
      stdout(qr);
      stdout(`  iOS:     ${result.apps.ios}`);
      stdout(`  Android: ${result.apps.android}\n`);
      return 0;
    }

    case "pair": {
      const result = await Effect.runPromise(
        createPairing({
          handle,
          baseDomain,
          ttl: values.ttl,
          userEmail: values.email,
        }).pipe(Effect.provide(spritesLayer)),
      );
      if (values.json) {
        stdout(JSON.stringify(result, null, 2));
        return 0;
      }
      const qr = await QRCode.toString(result.pairing.pairUrl, {
        type: "terminal",
        small: true,
      });
      stdout(`\nPairing link for ${result.publicUrl}`);
      stdout(`  Pair link:   ${result.pairing.pairUrl}`);
      stdout(`  Open ${result.pairing.mobileAppLink} and paste the private link into Address.`);
      stdout(`  Expires:     ${result.pairing.expiresAt}\n`);
      stdout(qr);
      return 0;
    }

    case "health": {
      const report = await Effect.runPromise(
        healthCheck(handle).pipe(Effect.provide(telemetryLayer)),
      );
      stdout(JSON.stringify(report, null, 2));
      return 0;
    }

    case "restart": {
      const report = await Effect.runPromise(
        restartT3(handle).pipe(Effect.provide(telemetryLayer)),
      );
      stdout(JSON.stringify(report, null, 2));
      return 0;
    }

    case "update": {
      const result = await Effect.runPromise(updateT3(handle).pipe(Effect.provide(telemetryLayer)));
      stdout(JSON.stringify(result, null, 2));
      return 0;
    }

    case "checkpoint": {
      const result = await Effect.runPromise(
        createSnapshot({ handle, comment: values.comment }).pipe(Effect.provide(telemetryLayer)),
      );
      stdout(JSON.stringify(result, null, 2));
      return 0;
    }

    case "snapshots": {
      const result = await Effect.runPromise(
        listSnapshots(handle).pipe(Effect.provide(spritesLayer)),
      );
      stdout(JSON.stringify(result, null, 2));
      return 0;
    }

    case "rollback": {
      if (!values.checkpoint) {
        stderr("rollback requires --checkpoint <id>");
        return 1;
      }
      const result = await Effect.runPromise(
        rollbackSnapshot({ handle, checkpointId: values.checkpoint }).pipe(
          Effect.provide(telemetryLayer),
        ),
      );
      stdout(JSON.stringify(result, null, 2));
      return 0;
    }

    case "teardown": {
      const result = await Effect.runPromise(
        teardownInstance(handle).pipe(Effect.provide(strictLayer)),
      );
      stdout(JSON.stringify(result, null, 2));
      return 0;
    }

    default:
      stderr(`Unknown command: ${command}\n\n${USAGE}`);
      return 1;
  }
}

if (import.meta.main) {
  const exitCode = await runCli(process.argv.slice(2));
  if (exitCode !== 0) process.exit(exitCode);
}
