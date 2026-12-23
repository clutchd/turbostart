#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p dist
work=$(mktemp -d "$PWD/dist/engine.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
cp package.blood public_edge.blood ../src/{domain,public,panel,panel_transport,panel_accounts,panel_machines,panel_web}.blood "$work/"
(
  cd "$work"
  blood pkg lock
  blood check
  blood build turbostart.turbostart_public --target wasm32-unknown-unknown --emit cdylib -o edge.wasm
  mv edge.wasm ../edge.wasm
)
