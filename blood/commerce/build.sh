#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp package.blood ../src/{domain,public,commerce}.blood entry.blood "$work/"
(
 cd "$work"
 blood pkg lock
 blood check
 blood build turbostart.turbostart_commerce --target wasm32-unknown-unknown --emit cdylib -o commerce.wasm
)
install -m 644 "$work/commerce.wasm" commerce.wasm
