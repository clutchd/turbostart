#!/usr/bin/env bun
import { Effect, Layer } from "effect";
import QRCode from "qrcode";
import { makeCloudflareDnsLayer, makeDnsNoopLayer } from "./dns";
import { makeExeDryRunLayer, makeExeLiveLayer } from "./exe";
import {
  destroyServer,
  mintPairing,
  pauseServer,
  provisionUserServer,
  requestT3Connect,
  resumeServer,
  updateServer,
  type PairingStrategy,
  type ProviderMode,
} from "./provisioner";
import { OFFICIAL_MOBILE_APPS } from "./t3";

function flagValue(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(`--${name}`);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  const prefix = `--${name}=`;
  const match = args.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length) : undefined;
}

function hasFlag(args: readonly string[], name: string): boolean {
  return args.includes(`--${name}`);
}

function buildRuntimeLayer(dryRun: boolean, recorded?: string[]) {
  const exeToken = process.env.EXE_TOKEN?.trim() ?? "";
  const cfToken = process.env.CLOUDFLARE_API_TOKEN?.trim() ?? "";
  const cfZone = process.env.CLOUDFLARE_ZONE_ID?.trim() ?? "";

  const exeLayer = dryRun ? makeExeDryRunLayer(recorded) : makeExeLiveLayer({ token: exeToken });
  const dnsLayer =
    !dryRun && cfToken && cfZone
      ? makeCloudflareDnsLayer({ apiToken: cfToken, zoneId: cfZone })
      : makeDnsNoopLayer(recorded);

  return Layer.merge(exeLayer, dnsLayer);
}

function printUsage() {
  console.log(`Usage: bun run cli <command> [options]

Commands:
  provision   Create & configure a T3 Code VM on exe.dev + custom domain + pairing QR
    --handle <slug>                 Required (e.g. jake -> t3-jake / jake.<domain>)
    --name <display name>           Friendly machine name (e.g. "Jake's Cloud Box")
    --email <email>                 Required user email
    --providers <byo|managed>       Default: byo (user links Claude/Codex/Antigravity)
    --pairing <direct|connect|both> Default: direct
    --domain <base domain>          Overrides CUSTOM_BASE_DOMAIN
    --skills-repo <git url>         Overrides DEFAULT_SKILLS_REPO
    --executor                      Install Bun + Executor CLI on the VM
    --dry-run                       Print planned commands without calling exe.dev

  pair        Mint a fresh 30-min phone QR & browser pairing URL
    --vm <vm-name>                  Required
    --url <public base url>         Required (e.g. https://jake.turbostart.dev)
    --label <label>                 Default: "Phone"

  connect     Send a T3 Connect approval request to the user's T3 account
    --vm <vm-name>                  Required
    --email <email>                 Required

  update      Run t3 update --yes and update Claude/Codex on a VM
    --vm <vm-name>

  pause       Pause VM compute (preserves disk)
    --vm <vm-name>

  resume      Resume a paused VM
    --vm <vm-name>

  destroy     Delete VM (and optional custom domain CNAME)
    --vm <vm-name>
    --custom-domain <fqdn>

  dns-setup   Print one-time exe.dev Work team wildcard TLS + Cloudflare DNS setup
    --domain <base domain>          Default: turbostart.dev
`);
}

const args = process.argv.slice(2);
const command = args[0];
const dryRun = hasFlag(args, "dry-run");
const recorded: string[] = [];

if (!command || command === "--help" || command === "-h") {
  printUsage();
  process.exit(0);
}

if (command === "dns-setup") {
  const domain = flagValue(args, "domain") ?? process.env.CUSTOM_BASE_DOMAIN ?? "turbostart.dev";
  console.log(`One-time wildcard TLS setup for *.${domain} on exe.dev Work:

1. In Cloudflare DNS for your zone, ensure CNAME flattening is set to "Flatten CNAME at root" (NOT "Flatten all CNAMEs").
2. Boot one bootstrap VM (or pick any VM) and create a temporary grey-cloud (DNS-only) CNAME:
     bootstrap.${domain}  CNAME  <vmname>.exe.xyz   (Proxied: OFF)
3. Request wildcard certificate delegation from exe.dev:
     ssh exe.dev domain add --wildcard <vmname> bootstrap.${domain}
4. exe.dev will print an _acme-challenge.${domain} CNAME target. Add that single DNS-only CNAME in Cloudflare.
5. Re-run step 3 once DNS propagates. Every future user subdomain (<handle>.${domain}) will get instant HTTPS via:
     domain add --wildcard t3-<handle> <handle>.${domain}
`);
  process.exit(0);
}

const layer = buildRuntimeLayer(dryRun, recorded);

if (command === "provision") {
  const handle = flagValue(args, "handle");
  const email = flagValue(args, "email");
  if (!handle || !email) {
    console.error("Missing required flags: --handle and --email");
    process.exit(1);
  }

  const providersRaw = flagValue(args, "providers") ?? "byo";
  const providerMode: ProviderMode = providersRaw === "managed" ? "managed" : "byo";
  const pairingRaw = flagValue(args, "pairing") ?? "direct";
  const pairingStrategy: PairingStrategy =
    pairingRaw === "connect" || pairingRaw === "both" ? pairingRaw : "direct";

  const result = await Effect.runPromise(
    provisionUserServer({
      handle,
      displayName: flagValue(args, "name") ?? handle,
      email,
      providerMode,
      pairingStrategy,
      image: flagValue(args, "image") ?? process.env.EXE_IMAGE,
      pool: flagValue(args, "pool") ?? process.env.EXE_POOL,
      customBaseDomain: flagValue(args, "domain") ?? process.env.CUSTOM_BASE_DOMAIN,
      skillsRepo: flagValue(args, "skills-repo") ?? process.env.DEFAULT_SKILLS_REPO,
      installExecutor: hasFlag(args, "executor") || process.env.INSTALL_EXECUTOR === "1",
    }).pipe(Effect.provide(layer)),
  );

  if (dryRun) {
    console.log("DRY RUN — planned commands:");
    for (const cmd of recorded) console.log(`  • ${cmd}`);
    console.log("");
  }

  console.log(`Server ready${result.dryRun ? " (DRY RUN)" : ""}:`);
  console.log(`  VM:           ${result.vmName} (${result.exeHostname})`);
  console.log(`  Friendly URL: ${result.friendlyUrl}`);
  console.log(`  Live Preview: ${result.previewUrl}`);
  console.log(`  Providers:    ${result.providerMode}`);
  console.log(`  Engine:       ${result.engineVersion}`);

  if (result.directPairing) {
    console.log("");
    console.log("Official T3 Code Mobile App:");
    console.log(`  iOS:          ${OFFICIAL_MOBILE_APPS.ios}`);
    console.log(`  Android:      ${OFFICIAL_MOBILE_APPS.android}`);
    console.log(`  Mobile link:  ${result.directPairing.mobileDeepLink}`);
    console.log(`  Browser pair: ${result.directPairing.browserPairUrl}`);
    console.log(`  Expires:      ${result.directPairing.expiresAt}`);
    console.log("");
    const qr = await QRCode.toString(result.directPairing.mobileDeepLink, {
      type: "terminal",
      small: true,
    });
    console.log(qr);
  }

  if (result.connectRequest?.code) {
    console.log(
      "T3 Connect Approval Code (approve in official T3 Code app → Account → T3 Connect):",
    );
    console.log(`  Code:         ${result.connectRequest.code}`);
    console.log(`  For:          ${result.connectRequest.for ?? email}`);
  }
  process.exit(0);
}

if (command === "pair") {
  const vmName = flagValue(args, "vm");
  const publicBaseUrl = flagValue(args, "url");
  if (!vmName || !publicBaseUrl) {
    console.error("Missing required flags: --vm and --url");
    process.exit(1);
  }
  const bundle = await Effect.runPromise(
    mintPairing({
      vmName,
      publicBaseUrl,
      label: flagValue(args, "label") ?? "Phone",
    }).pipe(Effect.provide(layer)),
  );
  console.log(`Browser pair: ${bundle.browserPairUrl}`);
  console.log(`Mobile link:  ${bundle.mobileDeepLink}`);
  console.log(`Expires:      ${bundle.expiresAt}`);
  const qr = await QRCode.toString(bundle.mobileDeepLink, { type: "terminal", small: true });
  console.log(qr);
  process.exit(0);
}

if (command === "connect") {
  const vmName = flagValue(args, "vm");
  const email = flagValue(args, "email");
  if (!vmName || !email) {
    console.error("Missing required flags: --vm and --email");
    process.exit(1);
  }
  const res = await Effect.runPromise(
    requestT3Connect({ vmName, email }).pipe(Effect.provide(layer)),
  );
  console.log(JSON.stringify(res, null, 2));
  process.exit(0);
}

if (command === "update") {
  const vmName = flagValue(args, "vm");
  if (!vmName) {
    console.error("Missing --vm");
    process.exit(1);
  }
  const res = await Effect.runPromise(updateServer(vmName).pipe(Effect.provide(layer)));
  console.log(`Updated ${vmName} -> ${res.version}`);
  process.exit(0);
}

if (command === "pause" || command === "resume") {
  const vmName = flagValue(args, "vm");
  if (!vmName) {
    console.error("Missing --vm");
    process.exit(1);
  }
  await Effect.runPromise(
    (command === "pause" ? pauseServer(vmName) : resumeServer(vmName)).pipe(Effect.provide(layer)),
  );
  console.log(`${command === "pause" ? "Paused" : "Resumed"} ${vmName}`);
  process.exit(0);
}

if (command === "destroy") {
  const vmName = flagValue(args, "vm");
  if (!vmName) {
    console.error("Missing --vm");
    process.exit(1);
  }
  await Effect.runPromise(
    destroyServer({
      vmName,
      customDomain: flagValue(args, "custom-domain"),
    }).pipe(Effect.provide(layer)),
  );
  console.log(`Destroyed ${vmName}`);
  process.exit(0);
}

console.error(`Unknown command: ${command}`);
printUsage();
process.exit(1);
