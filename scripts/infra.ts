import { spawn } from "bun";

// Preserve the existing state key and stage lock. Router changes require an explicit opt-in.
const args = process.argv.slice(2);
const stages = args.flatMap((arg, i) =>
  arg === "--stage" ? [args[i + 1]] : arg.startsWith("--stage=") ? [arg.slice(8)] : [],
);
if (stages.length > 1) throw new Error("Choose one environment.");
const stage = stages.length ? stages[0] : process.env.ALCHEMY_STAGE;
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
    args.push("--include", "Router");
    for (const handle of (process.env.CANARY_SERVER_HANDLES ?? "").split(",")) {
      if (handle.trim()) args.push("--include", "CanaryServerRoute-" + handle.trim());
    }
  }
}
const child = spawn(["alchemy", ...args], {
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
process.exit(await child.exited);
