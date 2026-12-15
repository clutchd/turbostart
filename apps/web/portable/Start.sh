#!/bin/sh
set -eu
cd "$(dirname "$0")"
if command -v node >/dev/null 2>&1 && node -e 'process.exit(Number(process.versions.node.split(".")[0])>=22 ? 0 : 1)'; then
  exec node host.mjs "$@"
elif command -v bun >/dev/null 2>&1; then
  exec bun host.mjs "$@"
else
  echo "Install Node.js 22 or newer from https://nodejs.org/ or Bun from https://bun.sh/ and open Start.sh again." >&2
  exit 1
fi
