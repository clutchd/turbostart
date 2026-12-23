import { SPRITES2_BETA_HEADER } from "@turbostart/core";
import { spawn } from "bun";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const AttenuatedToken = Schema.Struct({
  token: Schema.NonEmptyString,
});

async function attenuateStandbyToken(key: string): Promise<string> {
  // The standby relay only receives a proxy-only credential restricted to service idle:3792.
  const response = await fetch("https://api.sprites.dev/v1/tokens/attenuate", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + key,
      "Sprites-Api-Beta": SPRITES2_BETA_HEADER,
    },
    body: JSON.stringify({ sprites: { "*": ["proxy"] }, services: { idle: [3792] } }),
  });
  const result = response.ok
    ? Schema.decodeUnknownOption(AttenuatedToken)(await response.json())
    : Option.none();
  if (Option.isNone(result) || result.value.token === key)
    throw Error("Could not restrict the standby relay credential.");
  return result.value.token;
}

// Preserve the existing state key and stage lock. Router changes require an explicit opt-in.
const args = process.argv.slice(2);
const stages = args.flatMap((arg, i) =>
  arg === "--stage" ? [args[i + 1]] : arg.startsWith("--stage=") ? [arg.slice(8)] : [],
);
if (stages.length > 1) throw new Error("Choose one environment.");
const stage = stages.length ? stages[0] : process.env.ALCHEMY_STAGE;
const isDestroy = args[0] === "destroy";
if (stage === "canary" || stage === "staging") {
  if (args.some((arg) => arg === "--include" || arg.startsWith("--include=")))
    throw new Error("Use --with-router to include the Canary API with the web app.");
  const index = args.findIndex((arg) => arg === "--stage" || arg.startsWith("--stage="));
  if (index !== -1) args.splice(index, args[index] === "--stage" ? 2 : 1);
  args.push("--stage", "staging", "--include", "Web", "--include", "VerifyDeployment");
  const router = args.indexOf("--with-router");
  if (router !== -1) args.splice(router, 1);
  if (router !== -1 || process.env.WITH_ROUTER === "true") {
    process.env.WITH_ROUTER = "true";
    args.push(
      "--include",
      "Router",
      "--include",
      "CanaryTenantRoute",
      "--include",
      "CanaryTenantDns",
      "--include",
      "CanaryCallbackDns",
      "--include",
      "BloodCanaryRoute",
      "--include",
      "BloodWake",
      "--include",
      "BloodTestWebhook",
    );
    for (const handle of (process.env.CANARY_SERVER_HANDLES ?? "").split(",")) {
      if (handle.trim())
        args.push(
          "--include",
          "CanaryServerRoute-" + handle.trim(),
          "--include",
          "CanaryServer-" + handle.trim() + "Dns",
        );
    }
  }
} else if ((stage === "prod" || stage === "production") && !isDestroy) {
  const key = process.env.SPRITES2_API_TOKEN;
  if (!key) throw Error("Production standby relay requires SPRITES2_API_TOKEN.");
  process.env.STANDBY_RELAY_TOKEN = await attenuateStandbyToken(key);
}
const child = spawn(["alchemy", ...args], {
  env: { ...process.env },
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
process.exit(await child.exited);
