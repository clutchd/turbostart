#!/usr/bin/env bash
set -euo pipefail

tracked=$(git ls-files -- '.env' '.env.*' '*/.env' '*/.env.*' ':!*.example')
if [[ -n "$tracked" ]]; then
  printf '::error::Tracked environment files\n%s\n' "$tracked"
  exit 1
fi

if [[ ${GITHUB_EVENT_NAME:-} == pull_request ]]; then
  git diff --name-only -z --diff-filter=ACMR HEAD^1 -- '*.ts' '*.tsx' '*.js' '*.jsx' '*.mjs' |
    xargs -0 -r bun x oxlint --deny-warnings --
fi

if [[ ${GITHUB_REF:-} == refs/heads/main ]]; then
  export TURBO_FORCE=true
fi

# Turbo schedules workspace checks with their build dependencies.
tasks=(typecheck test)
if [[ ${1:-} == --build ]]; then tasks+=(build); fi

bun run --parallel --no-exit-on-error \
  'oxfmt --check .' 'oxlint .' 'tsc -p tsconfig.json' "turbo run ${tasks[*]}"
