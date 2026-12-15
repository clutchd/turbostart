import { spawn } from "bun";

// Preserve the existing state key and stage lock. Only the Canary web worker
// and its dependencies change here. Billing and Access have separate owners.
const args = process.argv.slice(2);
const stages = args.flatMap((arg, i) =>
  arg === "--stage" ? [args[i + 1]] : arg.startsWith("--stage=") ? [arg.slice(8)] : [],
);
if (stages.length > 1) throw new Error("Choose one environment.");
const stage = stages.length ? stages[0] : process.env.ALCHEMY_STAGE;
if (stage === "canary" || stage === "staging") {
  if (args.some((arg) => arg === "--include" || arg.startsWith("--include=")))
    throw new Error("Canary deploys include the web app and its dependencies.");
  const index = args.findIndex((arg) => arg === "--stage" || arg.startsWith("--stage="));
  if (index !== -1) args.splice(index, args[index] === "--stage" ? 2 : 1);
  args.push("--stage", "staging", "--include", "Web");
}
const child = spawn(["alchemy", ...args], {
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
process.exit(await child.exited);
