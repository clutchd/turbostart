#!/usr/bin/env bash
set -euo pipefail

latest=$(gh api "repos/$GITHUB_REPOSITORY/commits/main" --jq .sha)
if [[ "$latest" != "$DEPLOY_SHA" ]]; then
  echo "Skipping $DEPLOY_SHA because main has advanced to $latest"
  echo "skip=true" >> "$GITHUB_OUTPUT"
fi
