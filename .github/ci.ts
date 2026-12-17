import { appendFileSync } from "node:fs";
import { $ } from "bun";

const { GITHUB_EVENT_NAME, GITHUB_REPOSITORY, GITHUB_OUTPUT } = process.env;
if (!GITHUB_OUTPUT) throw new Error("Expected a GitHub Actions output file.");

// Include changes from failed or superseded pushes. PRs use the merge commit's first parent.
const runs = `repos/${GITHUB_REPOSITORY}/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=1`;
const base =
  GITHUB_EVENT_NAME === "pull_request"
    ? "HEAD^1"
    : (await $`gh api ${runs} --jq '.workflow_runs[0].head_sha // empty'`.text()).trim();

const tasks: { name: string; fullName: string }[] | undefined =
  base && (await $`git merge-base --is-ancestor ${base} HEAD`.quiet().nothrow()).exitCode === 0
    ? (await $`bun turbo query affected --base ${base} --head HEAD`.json()).data.affectedTasks.items
    : undefined;

function affected(task: string) {
  return tasks === undefined || tasks.some(({ name }) => name === task);
}

appendFileSync(GITHUB_OUTPUT, `deploy=${affected("deploy")}\n`);

const builds =
  GITHUB_EVENT_NAME === "pull_request"
    ? (tasks?.flatMap((task) => (task.name === "build" ? [task.fullName] : [])) ?? ["build"])
    : [];
await $`bun run check ${builds}`;
