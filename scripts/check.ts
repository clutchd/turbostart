import { delimiter, resolve } from "node:path";

interface CheckLane {
  readonly name: string;
  readonly cmd: readonly string[];
  readonly expectEmptyStdout?: boolean;
}

const includeBuild = process.argv.includes("--build");
const rootDir = resolve(import.meta.dir, "..");
const binDir = resolve(rootDir, "node_modules/.bin");
const env = {
  ...process.env,
  PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
};

const lanes: readonly CheckLane[] = [
  { name: "format", cmd: ["oxfmt", "--check", "."] },
  { name: "lint", cmd: ["oxlint", "--deny-warnings", "."] },
  { name: "typecheck:root", cmd: ["tsc", "-p", "tsconfig.json"] },
  {
    name: includeBuild ? "typecheck+build:workspaces" : "typecheck:workspaces",
    cmd: includeBuild ? ["turbo", "run", "typecheck", "build"] : ["turbo", "run", "typecheck"],
  },
  { name: "test", cmd: ["bun", "test"] },
  {
    name: "env-files",
    cmd: ["git", "ls-files", "--", ".env", ".env.*", "*/.env", "*/.env.*", ":!*.example"],
    expectEmptyStdout: true,
  },
];

const startedAt = performance.now();

const results = await Promise.all(
  lanes.map(async (lane) => {
    const laneStart = performance.now();
    const proc = Bun.spawn([...lane.cmd], {
      cwd: rootDir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const durationMs = performance.now() - laneStart;
    const failed = exitCode !== 0 || (lane.expectEmptyStdout === true && stdout.trim().length > 0);
    return { lane, stdout, stderr, exitCode, durationMs, failed };
  }),
);

let anyFailed = false;
for (const result of results) {
  const status = result.failed ? "FAIL" : "PASS";
  console.log(`[${status}] ${result.lane.name} (${(result.durationMs / 1000).toFixed(2)}s)`);
  if (result.failed) {
    anyFailed = true;
    if (result.stdout.trim()) console.error(result.stdout.trimEnd());
    if (result.stderr.trim()) console.error(result.stderr.trimEnd());
    if (result.lane.expectEmptyStdout && result.stdout.trim()) {
      console.error("Tracked .env files are not allowed in git.");
    }
  } else if (result.lane.name === "test") {
    const summary = result.stderr.trim().split("\n").slice(-5).join("\n");
    if (summary) console.log(summary);
  }
}

const totalSec = ((performance.now() - startedAt) / 1000).toFixed(2);
console.log(`Checks finished in ${totalSec}s`);
if (anyFailed) process.exit(1);
