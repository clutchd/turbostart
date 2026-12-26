import { delimiter, resolve } from "node:path";
import { spawn } from "bun";

interface CheckStep {
  readonly name: string;
  readonly command: readonly string[];
  readonly requireEmptyStdout?: boolean;
}

const rootDir = resolve(import.meta.dir, "..");
const binDir = resolve(rootDir, "node_modules/.bin");
const stepEnv = {
  ...process.env,
  PATH: process.env.PATH ? `${binDir}${delimiter}${process.env.PATH}` : binDir,
};

const steps: readonly CheckStep[] = [
  { name: "format", command: ["oxfmt", "--check", "."] },
  { name: "lint", command: ["oxlint", "--deny-warnings", "."] },
  { name: "typecheck", command: ["turbo", "run", "typecheck", "typecheck:root"] },
  { name: "test", command: ["bun", "test"] },
  {
    name: "env-files",
    command: ["git", "ls-files", "--", ".env", ".env.*", "*/.env", "*/.env.*", ":!*.example"],
    requireEmptyStdout: true,
  },
];

async function runStep(step: CheckStep) {
  const startedAt = performance.now();
  const proc = spawn([...step.command], {
    cwd: rootDir,
    env: stepEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const ms = Math.round(performance.now() - startedAt);
  const trackedEnv = step.requireEmptyStdout && stdout.trim().length > 0;
  const ok = exitCode === 0 && !trackedEnv;
  return { name: step.name, ok, exitCode, ms, stdout, stderr, trackedEnv };
}

const startedAt = performance.now();
const results = await Promise.all(steps.map(runStep));
const totalMs = Math.round(performance.now() - startedAt);

for (const result of results) {
  const status = result.ok ? "pass" : "FAIL";
  console.log(`[${status}] ${result.name} (${result.ms}ms)`);
  if (!result.ok) {
    if (result.trackedEnv) {
      console.error(`Tracked .env files detected:\n${result.stdout.trim()}`);
    } else {
      if (result.stdout.trim()) console.error(result.stdout.trimEnd());
      if (result.stderr.trim()) console.error(result.stderr.trimEnd());
    }
  }
}

console.log(`check finished in ${totalMs}ms`);
if (results.some((result) => !result.ok)) {
  process.exit(1);
}
