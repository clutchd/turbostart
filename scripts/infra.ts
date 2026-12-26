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
const valueFlags = new Set([
  "--log-level",
  "--log-format",
  "--env-file",
  "--stage",
  "--config",
  "-c",
]);
let command: string | undefined;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (!arg || arg === "--") break;
  if (valueFlags.has(arg)) {
    i++;
    continue;
  }
  if (!arg.startsWith("-")) {
    command = arg;
    break;
  }
}
const isDestroy = command === "destroy";
const hasDetectDrift = args.some((arg) => /^--detect-drift(?:=(?:true|yes|on|1|y))?$/i.test(arg));
const isSelectionCommand = command === "deploy" || command === "plan";
const setStage = (target: string) => {
  const index = args.findIndex((arg) => arg === "--stage" || arg.startsWith("--stage="));
  if (index !== -1) args.splice(index, args[index] === "--stage" ? 2 : 1);
  args.push("--stage", target);
};
if (stage === "canary" || stage === "staging") {
  if (args.some((arg) => /^--(?:include|exclude)(?:=|$)/.test(arg)))
    throw new Error("Use --with-router to include the Canary API with the web app.");
  setStage("staging");
  let withRouter = false;
  for (let i = args.length - 1; i >= 0; i--) {
    if (args[i] === "--with-router") {
      args.splice(i, 1);
      withRouter = true;
    }
  }
  const enableRouter = withRouter || process.env.WITH_ROUTER === "true";
  if ((hasDetectDrift || command === "drift") && !isDestroy && !enableRouter) {
    throw new Error("Staging drift checks require --with-router.");
  }
  if (isSelectionCommand && !isDestroy && !hasDetectDrift) {
    // VerifyDeployment pulls in the router, routes and DNS through its dependencies.
    args.push("--include", "Web", "--include", "VerifyDeployment");
  }
  process.env.WITH_ROUTER = String(enableRouter);
} else if (stage === "prod" || stage === "production") {
  setStage("prod");
  if (!isDestroy) {
    const key = process.env.SPRITES2_API_TOKEN;
    if (!key) throw Error("Production standby relay requires SPRITES2_API_TOKEN.");
    process.env.STANDBY_RELAY_TOKEN = await attenuateStandbyToken(key);
  }
}
const child = spawn(["alchemy", ...args], {
  env: { ...process.env },
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
process.exit(await child.exited);
