#!/usr/bin/env bash
# Pinned upstream release and Linux guest kernel from Firecracker's CI bucket.
set -euo pipefail
umask 077
[[ $# == 1 && -n $1 ]] || { echo "Usage: $0 OUTPUT_DIR" >&2; exit 2; }
[[ $(uname -sm) == 'Linux x86_64' ]] || { echo 'Requires Linux x86_64.' >&2; exit 1; }
mkdir -p -- "$1"
cd -- "$1"
work=$(mktemp -d .fetch.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT

fc=firecracker-v1.19.0-x86_64
release=https://github.com/firecracker-microvm/firecracker/releases/download/v1.19.0
kernel=https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/20261223-b7cee793f541-0/x86_64/vmlinux-6.18.65
download=(curl --disable --fail --silent --show-error --location --proto '=https' --retry 2 --max-time 120)

if [[ ! -e firecracker ]]; then
  "${download[@]}" "$release/$fc.tgz" -o "$work/firecracker.tgz"
  echo "400ed33374acad0ab938d0462bfcc4b86a972ea0ae36c8caaab2cf9dc9df5d4a  $work/firecracker.tgz" | sha256sum -c -
  tar -xOzf "$work/firecracker.tgz" "release-v1.19.0-x86_64/$fc" > "$work/firecracker"
  chmod 700 "$work/firecracker"
  mv -T -- "$work/firecracker" firecracker
fi
echo '2f356bb4eeb6b2a2d7985825f68d88025a15d61b3018143c641c692de9da7c7a  firecracker' | sha256sum -c -

kernel_sha=bb7efee17a28f5b360fc7e60f25e5cc74b0cf12106e6aee05e9b6193b9028569
if [[ ! -e vmlinux ]]; then
  "${download[@]}" "$kernel" -o "$work/vmlinux"
  echo "$kernel_sha  $work/vmlinux" | sha256sum -c -
  mv -T -- "$work/vmlinux" vmlinux
else
  echo "$kernel_sha  vmlinux" | sha256sum -c -
fi
