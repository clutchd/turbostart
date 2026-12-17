import { appendFileSync } from "node:fs";
import { $ } from "bun";

const { GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_EVENT_NAME, INPUT_REF, GITHUB_ENV, STAGE } =
  process.env;
if (!GITHUB_ENV || !GITHUB_SHA || !GITHUB_REPOSITORY) throw new Error("Expected GitHub Actions.");
const repo = `repos/${GITHUB_REPOSITORY}`;
let sha = GITHUB_SHA;
if (STAGE === "prod") {
  if (GITHUB_EVENT_NAME === "workflow_dispatch") {
    sha = INPUT_REF
      ? (await $`gh api ${repo}/commits/${encodeURIComponent(INPUT_REF)} --jq .sha`.text()).trim()
      : (
          await $`gh api ${repo}/actions/workflows/ci.yml/runs -X GET -f branch=main -f event=push -f status=success -F per_page=1 --jq ".workflow_runs[0].head_sha"`.text()
        ).trim();
  }
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("Expected a full commit SHA.");
  const status = (await $`gh api ${repo}/compare/${sha}...main --jq .status`.text()).trim();
  if (status !== "ahead" && status !== "identical") throw new Error(`${sha} is outside main`);
} else if (STAGE !== "canary") {
  throw new Error("Expected canary or prod.");
} else {
  const latest = (await $`gh api ${repo}/commits/main --jq .sha`.text()).trim();
  if (sha !== latest) {
    console.log(`Skipping outdated canary ${sha}. Main is at ${latest}.`);
    appendFileSync(GITHUB_ENV, "SKIP_DEPLOY=true\n");
  }
}
appendFileSync(
  GITHUB_ENV,
  `DEPLOY_SHA=${sha}\nDEPLOY_DIR=${sha === GITHUB_SHA ? "." : "release"}\n`,
);
