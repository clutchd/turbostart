#!/usr/bin/env bash
# Native preview. Use --no-pgo for plain O2 without a matching llvm-profdata.
set -euo pipefail
if [[ -z ${TURBOSTART_BLOOD_ROOT:-} ]]; then
  cd "$(dirname "$0")"
  exec ./with-t3-reader.sh bash "$PWD/build-release.sh" "$@"
fi
profdata=${LLVM_PROFDATA:-llvm-profdata}
if (( $# > 1 )) || [[ $# == 1 && $1 != --no-pgo ]]; then
  echo "Usage: $0 [--no-pgo]" >&2
  exit 2
fi
if (( $# == 0 )) && ! command -v "$profdata" >/dev/null; then
  echo "Set LLVM_PROFDATA to the llvm-profdata matching Clang, or use --no-pgo." >&2
  exit 1
fi

work=$(mktemp -d "$PWD/.blood/release.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
flags=(--release --frozen --opt 2 --lto thin)
if (( $# == 0 )); then
  mkdir "$work/raw"
  blood build turbostart.main "${flags[@]}" --pgo "generate=$work/raw" -o "$work/train"

  # Synthetic SQLite, routes, and loopback edge → guest → mock T3. No user state.
  train=(env -i HOME="$work" TMPDIR="$work" "$work/train")
  "${train[@]}" bench >"$work/report.json"
  "${train[@]}" cli check-handle acme --canary >/dev/null
  "${train[@]}" mcp --local --read-only --data-dir "$work/mcp" >/dev/null <<'RPC'
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"profile","version":"1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}
RPC

  "$profdata" merge -o "$work/release.profdata" "$work"/raw/*.profraw
  flags+=(--pgo "use=$work/release.profdata")
fi

blood build turbostart.main "${flags[@]}" -o "$work/turbostart"
env -i HOME="$work" TMPDIR="$work" "$work/turbostart" version
install -m 755 "$work/turbostart" "$TURBOSTART_BLOOD_ROOT/turbostart"
