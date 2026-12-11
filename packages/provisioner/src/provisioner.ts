import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Effect } from "effect";
import { DnsClient, type DnsApiError } from "./dns";
import { ExeClient, type ExeError } from "./exe";
import {
  buildDirectPairUrl,
  buildMobileAppPairLink,
  parseConnectRequestJson,
  parsePairingJson,
  shellQuote,
  type T3ConnectRequestResult,
  type T3OutputParseError,
} from "./t3";

export type ProviderMode = "byo" | "managed";
export type PairingStrategy = "direct" | "connect" | "both";

export interface ProvisionUserInput {
  /** Short URL-safe handle, e.g. `jake` -> VM `t3-jake` & optional `jake.<baseDomain>`. */
  readonly handle: string;
  readonly displayName: string;
  readonly email: string;
  readonly providerMode: ProviderMode;
  readonly pairingStrategy: PairingStrategy;
  readonly image?: string;
  readonly pool?: string;
  readonly customBaseDomain?: string;
  readonly skillsRepo?: string;
  readonly installExecutor?: boolean;
}

export interface DirectPairingBundle {
  readonly pairingId: string;
  readonly token: string;
  readonly expiresAt: string;
  readonly browserPairUrl: string;
  readonly mobileDeepLink: string;
}

export interface ProvisionUserResult {
  readonly vmName: string;
  readonly exeHostname: string;
  readonly friendlyUrl: string;
  readonly customDomain?: string;
  readonly previewUrl: string;
  readonly engineVersion: string;
  readonly providerMode: ProviderMode;
  readonly directPairing?: DirectPairingBundle;
  readonly connectRequest?: T3ConnectRequestResult;
  readonly dryRun: boolean;
}

export type ProvisionError = ExeError | DnsApiError | T3OutputParseError;

export function sanitizeHandle(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned.length > 0 ? cleaned : "user";
}

export function vmNameForHandle(handle: string): string {
  return `t3-${sanitizeHandle(handle)}`.slice(0, 48).replace(/-+$/, "");
}

function loadBlueprintSetupScript(): string {
  const path = resolve(import.meta.dir, "../../../blueprints/t3code/setup.sh");
  return readFileSync(path, "utf8");
}

function wrapSetupWithEnv(baseScript: string, env: Record<string, string>): string {
  const exports = Object.entries(env)
    .filter(([, value]) => value.length > 0)
    .map(([key, value]) => `export ${key}=${shellQuote(value)}`)
    .join("\n");
  return `#!/usr/bin/env bash\nset -euo pipefail\n${exports}\n${baseScript}`;
}

export const provisionUserServer = Effect.fn("Provisioner.provisionUserServer")(function* (
  input: ProvisionUserInput,
): Effect.fn.Return<ProvisionUserResult, ProvisionError, ExeClient | DnsClient> {
  const exe = yield* ExeClient;
  const dns = yield* DnsClient;

  const handle = sanitizeHandle(input.handle);
  const vmName = vmNameForHandle(handle);
  const exeHostname = `${vmName}.exe.xyz`;
  const image = input.image?.trim() || "exeuntu26";

  // 1. Create the exe.dev VM
  const createFlags = [`--name=${vmName}`, `--image=${image}`];
  if (input.pool?.trim()) {
    createFlags.push(`--pool=${input.pool.trim()}`);
  }
  yield* exe.execControl(`new ${createFlags.join(" ")}`);

  // 2. Run the idempotent blueprint/setup.sh on the VM
  const setupScript = wrapSetupWithEnv(loadBlueprintSetupScript(), {
    DISPLAY_NAME: input.displayName.trim() || `${handle}'s T3 Code`,
    PROVIDER_MODE: input.providerMode,
    GIT_USER_NAME: input.displayName.trim() || handle,
    GIT_USER_EMAIL: input.email.trim(),
    SKILLS_REPO: input.skillsRepo?.trim() ?? "",
    INSTALL_EXECUTOR: input.installExecutor ? "1" : "0",
  });
  const boot = yield* exe.execVmBash(vmName, setupScript);
  const engineVersion = boot.stdout.trim().split(/\r?\n/).at(-1)?.trim() || "installed";

  // 3. Configure HTTPS routing (+ friendly custom domain on your domain if enabled)
  const usePublicDirect =
    input.pairingStrategy === "direct" ||
    input.pairingStrategy === "both" ||
    Boolean(input.customBaseDomain?.trim());

  let customDomain: string | undefined;
  let friendlyUrl = `https://${exeHostname}:3773`;

  if (usePublicDirect) {
    yield* exe.execControl(`share port ${vmName} 3773`);
    yield* exe.execControl(`share set-public ${vmName}`);
    friendlyUrl = `https://${exeHostname}`;

    if (input.customBaseDomain?.trim()) {
      const domain = `${handle}.${input.customBaseDomain.trim().replace(/^\.+/, "")}`;
      yield* dns.upsertExeCname({ fqdn: domain, targetExeHost: exeHostname });
      yield* exe.execControl(`domain add --wildcard ${vmName} ${domain}`);
      customDomain = domain;
      friendlyUrl = `https://${domain}`;
    }
  } else {
    // Keep VM completely private behind exe.dev SSO + T3 Connect relay
    yield* exe.execControl(`share add ${vmName} ${input.email.trim()}`);
  }

  // 4. Generate direct pairing link + mobile deep link (`t3code://pair?...`)
  let directPairing: DirectPairingBundle | undefined;
  if (input.pairingStrategy === "direct" || input.pairingStrategy === "both") {
    directPairing = yield* mintPairing({
      vmName,
      publicBaseUrl: friendlyUrl,
      label: `${input.displayName.trim() || handle} Phone`,
      ttl: "30m",
    });
  }

  // 5. Optionally enroll via T3 Connect (`t3 connect --for <email> --json`)
  let connectRequest: T3ConnectRequestResult | undefined;
  if (input.pairingStrategy === "connect" || input.pairingStrategy === "both") {
    connectRequest = yield* requestT3Connect({
      vmName,
      email: input.email.trim(),
    });
  }

  return {
    vmName,
    exeHostname,
    friendlyUrl,
    customDomain,
    previewUrl: `https://${exeHostname}:8000`,
    engineVersion,
    providerMode: input.providerMode,
    directPairing,
    connectRequest,
    dryRun: exe.mode === "dry-run",
  };
});

export const mintPairing = Effect.fn("Provisioner.mintPairing")(function* (input: {
  readonly vmName: string;
  readonly publicBaseUrl: string;
  readonly label: string;
  readonly ttl?: string;
}): Effect.fn.Return<DirectPairingBundle, ExeError | T3OutputParseError, ExeClient> {
  const exe = yield* ExeClient;
  const ttl = input.ttl ?? "30m";
  const script = `#!/usr/bin/env bash
set -euo pipefail
export PATH="$HOME/.local/bin:$PATH"
t3 auth pairing create --base-url ${shellQuote(input.publicBaseUrl)} --ttl ${shellQuote(ttl)} --label ${shellQuote(input.label)} --json
`;
  const res = yield* exe.execVmBash(input.vmName, script);
  const parsed = yield* parsePairingJson(res.stdout);
  const browserPairUrl =
    parsed.pairUrl ?? buildDirectPairUrl(input.publicBaseUrl, parsed.credential);

  return {
    pairingId: parsed.id,
    token: parsed.credential,
    expiresAt: parsed.expiresAt,
    browserPairUrl,
    mobileDeepLink: buildMobileAppPairLink(browserPairUrl),
  };
});

export const requestT3Connect = Effect.fn("Provisioner.requestT3Connect")(function* (input: {
  readonly vmName: string;
  readonly email: string;
}): Effect.fn.Return<T3ConnectRequestResult, ExeError | T3OutputParseError, ExeClient> {
  const exe = yield* ExeClient;
  const script = `#!/usr/bin/env bash
set -euo pipefail
export PATH="$HOME/.local/bin:$PATH"
t3 connect --for ${shellQuote(input.email)} --json
`;
  const res = yield* exe.execVmBash(input.vmName, script);
  return yield* parseConnectRequestJson(res.stdout);
});

export const updateServer = Effect.fn("Provisioner.updateServer")(function* (vmName: string) {
  const exe = yield* ExeClient;
  const script = `#!/usr/bin/env bash
set -euo pipefail
export PATH="$HOME/.local/bin:$PATH"
t3 update --yes
if command -v exeuntu >/dev/null 2>&1; then
  sudo exeuntu update claude || true
  sudo exeuntu update codex || true
fi
t3 service restart
t3 --version || echo "updated"
`;
  const res = yield* exe.execVmBash(vmName, script);
  return { version: res.stdout.trim().split(/\r?\n/).at(-1)?.trim() || "updated" };
});

export const pauseServer = Effect.fn("Provisioner.pauseServer")(function* (vmName: string) {
  const exe = yield* ExeClient;
  yield* exe.execControl(`pause ${vmName}`);
});

export const resumeServer = Effect.fn("Provisioner.resumeServer")(function* (vmName: string) {
  const exe = yield* ExeClient;
  yield* exe.execControl(`resume ${vmName}`);
});

export const destroyServer = Effect.fn("Provisioner.destroyServer")(function* (input: {
  readonly vmName: string;
  readonly customDomain?: string;
}) {
  const exe = yield* ExeClient;
  const dns = yield* DnsClient;
  if (input.customDomain?.trim()) {
    yield* dns.deleteCname(input.customDomain.trim());
  }
  yield* exe.execControl(`rm ${input.vmName}`);
});
