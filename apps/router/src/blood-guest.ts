import { sprites2NameForSession } from "@turbostart/core";
import {
  providerKeyLoader,
  REMOTE_ORIGIN_SECRET_PATH,
  STANDBY_SERVICE_PORT,
  T3_SERVICE_PORT,
  T3_UPSTREAM_PORT,
} from "./blueprint.ts";
import type { Sprites2Client } from "./sprites2-worker.ts";

export const guestDigest = "4920af4831b197e94da5e6b603ca37d0782c746d6e61152022a2e3c52cdb115c";
export interface GuestStore {
  get(key: string, type: "arrayBuffer"): Promise<ArrayBuffer | null>;
}
const root = "/home/sprite/.turbostart";
const binary = root + "/turbostart-" + guestDigest.slice(0, 12);
const database = "/home/sprite/.t3/userdata/statev2.sqlite";
const canaryDomain = "canary.turbostart.dev";

export function guestKey(name: string, handle: string, domain: string) {
  const canary = domain === canaryDomain;
  const suffix = name.split("-").at(-1) ?? "";
  if (
    (!canary && domain !== "turbostart.dev") ||
    !/^[a-z0-9-]+$/.test(handle) ||
    !/^[a-z0-9]{8}$/.test(suffix) ||
    name.startsWith("ts-canary-") !== canary ||
    name !== sprites2NameForSession(handle, suffix, canary)
  )
    throw Error("Unexpected Blood guest target");
  return (canary ? "canary" : "prod") + ":guest:" + guestDigest;
}

export function t3Launcher(baseDomain: string) {
  return [
    "env",
    "HOME=/home/sprite",
    "TURBOSTART_BASE_DOMAIN=" + baseDomain,
    "bash",
    "-c",
    providerKeyLoader +
      "\n" +
      'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/share/mise/shims:/usr/local/bin:$PATH"; exec t3 __service-launcher --base-dir "$HOME/.t3"',
  ] as const;
}

export function guestArgs(handle: string, baseDomain: string) {
  return [
    "HOME=/home/sprite",
    binary,
    "guest",
    "--bind",
    "0.0.0.0",
    "--proxy-port",
    String(T3_SERVICE_PORT),
    "--upstream-port",
    String(T3_UPSTREAM_PORT),
    "--relay-port",
    String(STANDBY_SERVICE_PORT),
    "--base-domain",
    baseDomain,
    "--handle",
    handle,
    "--edge-url",
    baseDomain === canaryDomain
      ? "https://api-canary.turbostart.dev"
      : "https://api.turbostart.dev",
    "--sqlite",
    database,
    "--secret-file",
    REMOTE_ORIGIN_SECRET_PATH,
  ];
}

export async function installBloodGuest(
  sprites: Sprites2Client,
  name: string,
  handle: string,
  domain: string,
  kv: GuestStore,
) {
  const launcher = t3Launcher(domain);
  const data = await kv.get(guestKey(name, handle, domain), "arrayBuffer");
  if (!data || !data.byteLength) throw Error("Missing Blood guest build");
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  if (Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("") !== guestDigest)
    throw Error("Blood guest build mismatch");
  const temp = binary + "-" + crypto.randomUUID();
  await sprites.writeFile({ name, path: temp, content: new Uint8Array(data), mode: "0644" });
  const result = await sprites.exec({
    name,
    cmd: [
      "bash",
      "-ceu",
      [
        "trap 'rm -f \"$1\"' EXIT",
        'echo "' + guestDigest + '  $1" | sha256sum -c -',
        'grep -qx T3CODE_HOST=127.0.0.1 "$HOME/.t3/service.env"',
        "grep -qx T3CODE_PORT=" + T3_UPSTREAM_PORT + ' "$HOME/.t3/service.env"',
        'sudo -n chown sprite:sprite "$1"',
        'chmod 755 "$1"',
        '"$1" guest --check --sqlite ' + database,
        'mv -f "$1" ' + binary,
      ].join("\n"),
      "install-blood",
      temp,
    ],
  });
  if (result.exitCode !== 0) throw Error("Blood guest preflight failed");
  await sprites.putService({
    name,
    serviceName: "http",
    cmd: launcher[0],
    args: launcher.slice(1),
    httpPort: T3_SERVICE_PORT,
  });
  await sprites.restartService(name, "http");
  await sprites.putService({
    name,
    serviceName: "idle",
    cmd: "env",
    args: guestArgs(handle, domain),
    dir: "/home/sprite",
    httpPort: STANDBY_SERVICE_PORT,
  });
  await sprites.restartService(name, "idle");
}
