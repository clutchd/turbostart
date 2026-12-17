#!/usr/bin/env bash
set -euo pipefail

if [[ "$STAGE" == canary ]]; then
  sha=$GITHUB_SHA
elif [[ "$STAGE" != prod ]]; then
  echo "::error::Expected canary or prod"
  exit 1
elif [[ "$GITHUB_EVENT_NAME" == push && "$GITHUB_REF" == refs/tags/v* ]]; then
  sha=$GITHUB_SHA
elif [[ -n "${INPUT_REF:-}" ]]; then
  ref=$(jq -rn --arg ref "$INPUT_REF" '$ref | @uri')
  sha=$(gh api "repos/$GITHUB_REPOSITORY/commits/$ref" --jq .sha)
else
  # Cloudflare Access protects canary. Use the last successful main run.
  sha=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=1" \
    --jq '.workflow_runs[0] | select(.conclusion == "success") | .head_sha')
fi

if [[ ! "$sha" =~ ^[0-9a-f]{40}$ ]]; then
  echo "::error::Expected a full commit SHA"
  exit 1
fi

if [[ "$STAGE" == prod ]]; then
  status=$(gh api "repos/$GITHUB_REPOSITORY/compare/$sha...main" --jq .status)
  if [[ "$status" != identical && "$status" != ahead ]]; then
    echo "::error::Commit $sha is outside main"
    exit 1
  fi
fi

# Keep the workflow's scripts when the selected release predates them.
scripts=.github/scripts
if [[ "$sha" != "$GITHUB_SHA" ]]; then
  scripts=$(mktemp -d)
  cp .github/scripts/*.sh "$scripts/"
fi

printf 'DEPLOY_SHA=%s\nSCRIPTS=%s\n' "$sha" "$scripts" >> "$GITHUB_ENV"
echo "Selected $sha for $STAGE" >> "$GITHUB_STEP_SUMMARY"
