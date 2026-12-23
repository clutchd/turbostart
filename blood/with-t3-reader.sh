#!/usr/bin/env bash
# Blood 0.0.19 rejects T3's JSON partial indexes when opening a read-only
# catalog. Exclude those two optional indexes from the reader's query planner.
# Use a temporary workspace so the pinned package and T3 database stay intact.
set -euo pipefail
cd "$(dirname "$0")"
blood pkg fetch
reader=.blood/pkgs/4f8d49e138781d56a61c6bc8e8cb867a8845fe0a57c2ec169cd82258ec859717
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/app" "$work/.blood"
cp -R src "$work/app/"
cp -R .blood/pkgs "$work/.blood/"
cp -R "$reader" "$work/bsqlite"
chmod u+w "$work/bsqlite/storage/admit/catalog.blood"
patch -s -d "$work/bsqlite" -p0 --fuzz=0 < t3-reader.patch
# The dependency's own test harness is outside its package.
find "$work/bsqlite" -name '*_tests.blood' -delete
sed -i '/test_deps/d' "$work/bsqlite/package.blood"
sed '/^    grants:/,$d;s/name: "bsqlite", source: .Blood/name: "bsqlite"/' package.blood > "$work/app/package.blood"
echo '}' >> "$work/app/package.blood"
{
  echo 'Workspace { members: ["app", "bsqlite"]'
  sed -n '/^    grants:/,$p' package.blood
} >"$work/workspace.blood"
export TURBOSTART_BLOOD_ROOT="$PWD"
cd "$work"
blood pkg lock --offline
blood check
"$@"
