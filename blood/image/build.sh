#!/usr/bin/env bash
# The allowlisted root filesystem is the entire build context.
set -euo pipefail
cd "$(dirname "$0")"
[[ $(uname -sm) == 'Linux x86_64' ]] || { echo 'Build on Linux x86_64.' >&2; exit 1; }
runtime=${CONTAINER_ENGINE:-podman}
tag=${IMAGE_TAG:-localhost/turbostart-blood:preview}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
install -Dm755 ../turbostart "$work/root/turbostart"
install -Dm644 /etc/ssl/certs/ca-certificates.crt "$work/root/etc/ssl/certs/ca-certificates.crt"
# Bring the matched loader and C runtime with the binary. Fail closed on new dependencies.
while read -r lib op file _; do
  case "$lib" in
    linux-vdso.so.*) continue ;;
    libc.so.6|libm.so.6) dest="$file" ;;
    /lib64/ld-linux-x86-64.so.2) file=$lib; dest=$lib ;;
    *) echo "Unexpected dependency $lib" >&2; exit 1 ;;
  esac
  [[ $file == /* ]] || { echo "Missing library $lib" >&2; exit 1; }
  install -Dm755 "$file" "$work/root$dest"
done < <(ldd ../turbostart)
mkdir -m 755 "$work/data"
touch "$work/data/.keep"
chmod 755 "$work"/root
find "$work/root" -type d -exec chmod 755 {} +
"$runtime" build --network=none --pull=never --file Containerfile --tag "$tag" "$work"
"$runtime" run --rm --network=none --cap-drop=ALL --read-only "$tag" version
