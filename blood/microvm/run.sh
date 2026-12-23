#!/usr/bin/env bash
# Build a trusted local fixture. The Blood controller owns the VM lifecycle and timing.
set -euo pipefail
umask 077
if [[ $(uname -sm) != 'Linux x86_64' || $EUID == 0 || ! -r /dev/kvm || ! -w /dev/kvm ]]; then
  echo "Run as an unprivileged Linux x86_64 user with access to /dev/kvm." >&2
  exit 1
fi
usage() {
  echo "Usage: $0 [all|warm|cold|lazy] [rounds] [both|fresh|saved]" >&2
  echo "       $0 fleet ROUNDS fresh|saved VM_CPUS [LOAD_CPUS]" >&2
  exit 2
}

load_cpus=()
load_nice=${WAKE_LOAD_NICE:-0}
[[ $load_nice =~ ^([0-9]|1[0-9])$ ]] || usage
if [[ ${1:-} == fleet ]]; then
  [[ ( $# == 4 || $# == 5 ) && $2 =~ ^[1-9][0-9]{0,2}$ && $2 -le 250 ]] || usage
  [[ $3 == fresh || $3 == saved ]] || usage
  [[ $4 =~ ^[0-9]+(,[0-9]+){0,7}$ ]] || usage
  IFS=, read -ra vm_cpus <<< "$4"
  if (( $# == 5 )); then
    [[ $5 =~ ^[0-9]+(,[0-9]+){0,3}$ ]] || usage
    IFS=, read -ra load_cpus <<< "$5"
  fi
  # The stress test may intentionally place load on the VM cores.
  for group in "$4" "${5:-}"; do
    seen=,
    IFS=, read -ra ids <<< "$group"
    for cpu in "${ids[@]}"; do
      [[ $cpu =~ ^(0|[1-9][0-9]{0,4})$ && $seen != *",$cpu,"* ]] || usage
      taskset -c "$cpu" true
      seen+="$cpu,"
    done
  done
elif (( $# > 3 )); then
  usage
fi
here=$(cd "$(dirname "$0")" && pwd)
base=${WAKE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}}
mkdir -p -- "$base"
base=$(realpath -- "$base")
fs=$(stat -f -c %T "$base")
case $fs in
  tmpfs|ramfs) echo "Set WAKE_DIR to a directory on local disk." >&2; exit 1 ;;
esac
work=$(mktemp -d "$base/turbostart-wake.XXXXXXXX")
load_pids=()
cleanup() {
  for pid in "${load_pids[@]}"; do
    if [[ /proc/$pid/exe -ef "$work/cpu-load" ]]; then kill "$pid" 2>/dev/null || true; fi
    wait "$pid" 2>/dev/null || true
  done
  rm -rf -- "$work"
}
trap cleanup EXIT
# Keep the volatile checkpoint on plain extents when the host normally compresses files.
if [[ $fs == btrfs ]]; then chattr +C "$work"; fi
(
  "$here/fetch.sh" "$work"
  (cd "$here/host"; blood build wake.main --release -o "$work/wake")
  (cd "$here/guest"; blood pkg fetch; blood build responder.main --release -o "$work/responder")
  if (( ${#load_cpus[@]} )); then
    (cd "$here/load"; blood build contention.main --release -o "$work/cpu-load")
  fi
  "$here/image.sh" "$work/responder" "$work/root.ext4"
) >&2
cd "$work"
if [[ ${1:-} != fleet ]]; then
  ./wake "${1:-all}" "${2:-100}" "${3:-both}"
  exit
fi

# Each file has a private inode and page cache, even with copy-on-write extents.
for i in "${!vm_cpus[@]}"; do
  mkdir "vm$i"
  cp --reflink=auto firecracker vmlinux root.ext4 "vm$i/"
done
for cpu in "${load_cpus[@]}"; do
  taskset -c "$cpu" nice -n "$load_nice" ./cpu-load 120 95 &
  load_pids+=("$!")
done
./wake fleet "$2" "$3" "$4"
for pid in "${load_pids[@]}"; do
  if [[ ! /proc/$pid/exe -ef "$work/cpu-load" ]]; then
    echo "Background load ended early. Use fewer rounds." >&2
    exit 1
  fi
done
