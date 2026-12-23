#!/usr/bin/env bash
# Build a disposable, read-only x86_64 disk without a host mount or root.
set -euo pipefail
umask 077
if [[ $# != 2 || ! -f $1 || ! -x $1 || -e $2 || -L $2 || $(uname -sm) != "Linux x86_64" ]]; then
  echo "Usage: $0 GUEST_EXECUTABLE NEW_ROOT.ext4 (Linux x86_64)" >&2
  exit 2
fi
guest=$(realpath -- "$1")
out=$(realpath -m -- "$2")
repo=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d "$(dirname "$out")/.image.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
root=$work/root
mkdir -p "$root"/{bin,dev,etc,opt/t3,proc,run,sys,tmp}
chmod 755 "$root" "$root"/* "$root/opt/t3"

# Keep the checked bytes private until extraction, even when reusing a cached download.
fetch() {
  local output=$1 cache=$2 url=$3 digest=$4
  if [[ -f $cache ]]; then
    cp --reflink=auto -- "$cache" "$output"
  else
    curl --disable -fsSL --proto '=https' --proto-redir '=https' --max-time 180 -o "$output" "$url"
  fi
  if [[ $(sha256sum < "$output") != "$digest  -" ]]; then
    echo "Unexpected checksum for $url" >&2
    exit 1
  fi
}
archive=t3-0.1.16-linux-x64.tar.gz
release=$work/$archive
busybox=$work/busybox.deb
fetch "$release" "${T3_ARCHIVE:-$repo/.alchemy/$archive}" \
  "https://github.com/pingdotgg/t3code/releases/download/v0.1.16/$archive" \
  f1ba7ef3a640126cfdffd328e2ddbc3d634aa251189889f10b2242a481d413ca
fetch "$busybox" "${BUSYBOX_DEB:-}" \
  'https://deb.debian.org/debian/pool/main/b/busybox/busybox-static_1.37.0-6+b10_amd64.deb' \
  70bc72272e4bd964482eda7414864ba307c0aabc703977d7c5a37f140e710d00
tar --extract --gzip --file "$release" --strip-components=1 --no-same-owner -C "$root/opt/t3"
chmod -R a+rX "$root/opt/t3"
ln -s ../opt/t3/t3 "$root/bin/t3"
bsdtar xOf "$busybox" data.tar.xz | bsdtar xOf - ./usr/bin/busybox > "$root/bin/busybox"
chmod 755 "$root/bin/busybox"
ln -s busybox "$root/bin/sh"
install -m 755 /usr/bin/setpriv "$root/bin/setpriv"
install -m 755 "$guest" "$root/guest"

# Inspect the supplied Blood executable without invoking its dynamic loader.
LC_ALL=C readelf -d "$root/guest" > "$work/guest.libs"
while read -r lib; do
  case $lib in
    libc.so.6|libm.so.6) ;;
    *) echo "Unexpected Blood dependency: $lib" >&2; exit 1 ;;
  esac
done < <(sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p' "$work/guest.libs")

for binary in "$root/opt/t3/t3" "$root/bin/setpriv"; do
  env -i PATH=/usr/bin:/bin LC_ALL=C ldd "$binary" > "$work/libs"
  while read -r lib _ file _; do
    case $lib in
      linux-vdso.so.*) continue ;;
      libatomic.so.1) [[ $binary == "$root/opt/t3/t3" ]] && continue ;;
      libc.so.6) glibc_dir=$(dirname "$file") ;;
      /lib64/ld-linux-x86-64.so.2) file=$lib ;;
    esac
    case $file in
      /lib/*|/lib64/*|/usr/lib/*|/usr/lib64/*)
        install -Dm755 "$file" "$root$file" ;;
      *) echo "Unexpected library for $binary: $lib" >&2; exit 1 ;;
    esac
  done < "$work/libs"
done
# T3 loads FFI and PTY native modules dynamically after startup.
for lib in librt.so.1 libutil.so.1; do
  install -Dm755 "$glibc_dir/$lib" "$root$glibc_dir/$lib"
done

printf '127.0.0.1 localhost\n' > "$root/etc/hosts"
printf 'root:x:0:0:root:/root:/bin/sh\nguest:x:1000:1000:guest:/tmp/home:/bin/sh\n' > "$root/etc/passwd"
printf 'root:x:0:\nguest:x:1000:\n' > "$root/etc/group"
chmod 644 "$root/etc/"*
cat > "$root/init" <<'INIT'
#!/bin/sh
set -eu
export PATH=/bin
bb=/bin/busybox
[ -c /dev/ttyS0 ] || $bb mount -t devtmpfs devtmpfs /dev
exec </dev/ttyS0 >/dev/ttyS0 2>&1
$bb stty raw -echo
$bb mount -t proc proc /proc
$bb mount -t sysfs sysfs /sys
$bb mount -t tmpfs -o nodev,nosuid,mode=1777 tmpfs /tmp
$bb mount -t tmpfs tmpfs /run
$bb mkdir -p /dev/shm /dev/pts
$bb mount -t tmpfs -o nodev,nosuid,mode=1777 tmpfs /dev/shm
$bb mount -t devpts devpts /dev/pts
$bb ip link set lo up
export HOME=/tmp/home USER=guest SHELL=/bin/sh CI=true
export T3CODE_TELEMETRY_ENABLED=false T3CODE_HOME=$HOME/.t3
umask 077
exec /bin/setpriv --reuid=1000 --regid=1000 --clear-groups --no-new-privs /bin/sh -ec '
  busybox mkdir "$HOME"
  cd "$HOME"
  t3 serve --no-browser --host 127.0.0.1 --port 3774 </dev/null >server.log 2>&1 &
  exec /guest
'
INIT
chmod 755 "$root/init"
# Library directories created by install inherit the private build umask.
find "$root" -type d -exec chmod 755 {} +
truncate -s 768M "$work/disk"
mke2fs -q -F -t ext4 -b 4096 -m 0 -O ^has_journal -d "$root" "$work/disk"
ln -T "$work/disk" "$out"
echo "Created $out"
