import { T3_RELEASE as GOLDEN_T3_VERSION } from "@turbostart/core";
import { T3_BUSY_SQL } from "./work-status.ts";

/**
 * Embedded official T3 Code Sprite bootstrap scripts so the Cloudflare Worker
 * control plane can provision Fly.io Sprites without filesystem reads.
 *
 * Managed images pin the providers below. The portable Linux setup uses upstream installers.
 */

export const T3_SERVICE_NAME = "t3code";
export { GOLDEN_T3_VERSION };
export const T3_SERVICE_PORT = 3773;
export const T3_UPSTREAM_PORT = 3774;
export const STANDBY_SERVICE_NAME = "idle";
export const STANDBY_SERVICE_PORT = 3792;
// Blood requires origin authentication on the public proxy, including loopback.
// Local operations use the official launcher port when configured.
export const T3_LOCAL_PORT = `$(if grep -qx T3CODE_PORT=${T3_UPSTREAM_PORT} /home/sprite/.t3/service.env 2>/dev/null; then echo ${T3_UPSTREAM_PORT}; else echo ${T3_SERVICE_PORT}; fi)`;
export const T3_HEALTH_PATH = "/.well-known/t3/environment";
export const KEEPALIVE_SERVICE_NAME = "turbostart-keepalive";
export const REMOTE_STANDBY_SRC = "/home/sprite/.turbostart/idle-relay.go";
export const REMOTE_STANDBY_BIN = "/home/sprite/.turbostart/idle-relay";
export const REMOTE_SETUP_PATH = "/home/sprite/.turbostart/setup.sh";
export const REMOTE_WRAPPER_PATH = "/home/sprite/.turbostart/run-bootstrap.sh";
export const REMOTE_HOST_PROXY_SRC = "/home/sprite/.turbostart/host-proxy.go";
export const REMOTE_HOST_PROXY_BIN = "/home/sprite/.turbostart/host-proxy";
export const REMOTE_ORIGIN_SECRET_PATH = "/home/sprite/.turbostart/origin-secret";
export const REMOTE_RUN_T3_PATH = "/home/sprite/.turbostart/run-t3.sh";
export const REMOTE_KEEPALIVE_PATH = "/home/sprite/.turbostart/keepalive.py";
export const REMOTE_DONE_PATH = "/home/sprite/.turbostart/bootstrap.done";
export const REMOTE_ERR_PATH = "/home/sprite/.turbostart/bootstrap.err";
export const REMOTE_LOG_PATH = "/home/sprite/.turbostart/bootstrap.log";

// T3 accepts HTTP requests before its provider checks finish. Never snapshot old advisories.
export const GOLDEN_T3_HEALTH_CHECK = `import json, time, urllib.request
from pathlib import Path

boot = Path("${REMOTE_DONE_PATH}").stat().st_mtime
def ready(provider):
    cache = Path("/home/sprite/.t3/caches", provider + ".json")
    if cache.stat().st_mtime < boot:
        return False
    status = json.loads(cache.read_text())
    return (status.get("versionAdvisory") or {}).get("canUpdate") is True

deadline = time.monotonic() + 30
while time.monotonic() < deadline:
    try:
        with urllib.request.urlopen("http://127.0.0.1:${T3_SERVICE_PORT}${T3_HEALTH_PATH}", timeout=2) as response:
            descriptor = json.load(response)
            version = descriptor.get("serverVersion")
            managed = descriptor.get("capabilities", {}).get("serverSelfUpdate") == "boot-service"
        if version == "${GOLDEN_T3_VERSION}" and managed and ready("codex") and ready("claudeAgent"):
            break
    except (OSError, ValueError):
        pass
    time.sleep(0.5)
else:
    raise SystemExit("Timed out waiting for updatable T3 Code, Codex and Claude installs")
`;

// Only a fork with an assigned handle reports a deadline. The image itself never registers.
export const TURBOSTART_KEEPALIVE_SCRIPT = String.raw`#!/usr/bin/env python3
import hashlib
import hmac
import http.client
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import time

SPRITE_ENV = shutil.which("sprite-env") or "/.sprite/bin/sprite-env"
T3_DB_PATH = "/home/sprite/.t3/userdata/statev2.sqlite"
ORIGIN_KEY = Path("/home/sprite/.turbostart/origin-secret")
POLL_SECONDS = 15
TICKS = os.sysconf("SC_CLK_TCK")
IGNORE_COMMS = frozenset({
    "systemd", "systemd-journal", "systemd-logind", "dbus-daemon",
    "t3-resource-mon", "keepalive.py", "host-proxy",
})


def work_state(db, now):
    busy = bool(db.execute("""${T3_BUSY_SQL}""").fetchone())
    task = db.execute("""
        SELECT MIN(CAST(strftime('%s', next_run_at) AS INTEGER)) FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'
        AND CAST(strftime('%s', next_run_at) AS INTEGER) >= ? - 600
    """, (now,)).fetchone()[0]
    hook = db.execute("""
        SELECT MIN(due_at) FROM scheduled_task_webhook_pending WHERE state = 'pending' AND due_at >= ?
    """, ((now - 600) * 1000,)).fetchone()[0]
    deadlines = []
    if task is not None:
        deadlines.append(task)
    if hook is not None:
        deadlines.append(hook // 1000)
    due = min(deadlines, default=None)
    return busy, due


def read_work():
    db = sqlite3.connect(f"file:{T3_DB_PATH}?mode=ro", uri=True, timeout=1)
    try:
        db.execute("BEGIN")
        return work_state(db, int(time.time()))
    finally:
        db.close()


def publish(handle, domain, deadline, now):
    message = f"{handle} {now} {deadline or 0}"
    signature = hmac.new(ORIGIN_KEY.read_bytes().strip(), b"wake-v1 " + message.encode(), hashlib.sha256)
    conn = http.client.HTTPSConnection("api." + domain, timeout=5)
    try:
        conn.request("POST", "/api/hosting/next-wake", headers={
            "X-Turbostart-Wake": message + " " + signature.hexdigest()
        })
        return conn.getresponse().status == 204
    finally:
        conn.close()


def process_ticks():
    out = {}
    for entry in os.scandir("/proc"):
        if not entry.name.isdigit() or int(entry.name) == os.getpid():
            continue
        try:
            if entry.stat().st_uid != os.getuid():
                continue
            raw = Path(entry.path, "stat").read_text(errors="ignore")
            comm = raw[raw.find("(") + 1:raw.rfind(")")]
            if comm in IGNORE_COMMS:
                continue
            fields = raw[raw.rfind(")") + 2:].split()
            out[(entry.name, fields[19])] = int(fields[11]) + int(fields[12])
        except (OSError, IndexError, ValueError):
            continue
    return out


def keep_awake():
    subprocess.run([SPRITE_ENV, "keep-awake", "--for", "45s"], timeout=5,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)


def main():
    target = sys.argv[1:]
    unknown = object()
    published = unknown
    retry_at = 0
    backoff = POLL_SECONDS
    attempted = unknown
    previous = process_ticks()
    last_warning = 0
    while True:
        now = int(time.time())
        due = unknown
        try:
            busy, due = read_work()
            current = process_ticks()
            # Require sustained CPU consumption, not a short-lived process starting up.
            building = any(key in previous and ticks - previous[key] >= TICKS * POLL_SECONDS * 0.05
                           for key, ticks in current.items())
            previous = current
            if busy or building or (due and -600 <= due - now <= 105):
                keep_awake()
            if target and due != published:
                if due != attempted:
                    backoff = POLL_SECONDS
                    retry_at = 0
                if now >= retry_at:
                    # A lost acknowledgement could have committed a newer deadline.
                    published = unknown
                    attempted = due
                    retry_at = now + backoff
                    backoff = min(backoff * 2, 300)
                    if publish(*target, due, now):
                        published = due
                    else:
                        raise OSError("Schedule not acknowledged")
                if published is unknown and due is not None:
                    keep_awake()
        except (sqlite3.Error, ValueError, OSError, http.client.HTTPException, subprocess.SubprocessError):
            if now - last_warning >= 300:
                print("Turbostart could not verify agent activity or register the next wake", file=sys.stderr)
                last_warning = now
            # Protect in-flight work and a real, unacknowledged task during an outage.
            # Failed cancellations and empty schedules don't require a running machine.
            if os.path.exists(T3_DB_PATH) and due is not None:
                try:
                    keep_awake()
                except (OSError, subprocess.SubprocessError):
                    pass
        time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    if len(sys.argv)>1 and sys.argv[1] in ("--verify","--check"):
        if not ORIGIN_KEY.read_bytes().strip() or not os.access(SPRITE_ENV, os.X_OK):
            raise SystemExit(1)
        _, deadline = read_work()
        if sys.argv[1] == "--verify" and not publish(*sys.argv[2:], deadline, int(time.time())):
            raise SystemExit(1)
    else:
        main()
`;

export const DEFAULT_AGENTS_MD = `# Workspace Agent Guide

You are working inside a private, managed cloud workspace running official T3 Code on turbostart.

## Preferences
- Keep explanations concise and plain-English. Avoid unnecessary terminal jargon unless asked.
- Prefer safe, reversible edits and commit clean checkpoints in Git when asked to build or modify files.
- Never print or exfiltrate local secrets, OAuth tokens, or API keys.
`;

// Sprites supervises the same launcher T3 runs under systemd. The service reads
// its loopback host and port from ~/.t3/service.env and owns update handoff.
export const T3_SERVICE_COMMAND_GO =
  'cmd := exec.Command("t3", "__service-launcher", "--base-dir", os.Getenv("HOME")+"/.t3")';

/**
 * Tiny stdlib Go loopback reverse proxy + process supervisor for the T3 service.
 * Fly.io Sprites rewrites `Host` and `X-Forwarded-Host` to `*.sprites.app` before
 * traffic reaches port 3773, which breaks T3 Code's DPoP `htu` validation on iOS,
 * and Go's legacy Director appends `127.0.0.1` to `X-Forwarded-For`, making T3 Code
 * report `127.0.0.1` for every paired session.
 * This shim listens on 0.0.0.0:3773, runs T3 on 127.0.0.1:3774 (with Linux
 * Pdeathsig so it can never orphan), verifies the per-Sprite origin secret from the
 * Cloudflare edge router when configured, rejects direct `*.sprites.app` callers,
 * and uses `ReverseProxy.Rewrite` to set `Host`, same-origin `Origin`, `CF-Ray`,
 * and `X-Forwarded-For` cleanly from the authenticated edge headers.
 */
export const TURBOSTART_HOST_PROXY_GO = `package main

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
)

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func validTenantHost(raw, baseDomain string) string {
	h := strings.ToLower(strings.TrimSpace(raw))
	suffix := "." + strings.ToLower(strings.TrimSpace(baseDomain))
	if !strings.HasSuffix(h, suffix) {
		return ""
	}
	label := strings.TrimSuffix(h, suffix)
	if len(label) < 1 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
		return ""
	}
	for i := 0; i < len(label); i++ {
		c := label[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
			return ""
		}
	}
	return h
}

func isLoopbackAddr(raw string) bool {
	host, _, err := net.SplitHostPort(strings.TrimSpace(raw))
	if err != nil {
		host = strings.TrimSpace(raw)
	}
	addr, err := netip.ParseAddr(strings.Trim(host, "[]"))
	return err == nil && addr.IsLoopback()
}

func isLoopbackHost(raw string) bool {
	host := strings.ToLower(strings.TrimSpace(raw))
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.Trim(host, "[]")
	if host == "localhost" {
		return true
	}
	addr, err := netip.ParseAddr(host)
	return err == nil && addr.IsLoopback()
}

func isDirectLocalRequest(r *http.Request) bool {
	if !isLoopbackAddr(r.RemoteAddr) || !isLoopbackHost(r.Host) {
		return false
	}
	for _, header := range []string{
		"Fly-Request-Id",
		"Fly-Client-IP",
		"Fly-Region",
		"X-Forwarded-For",
		"Forwarded",
		"X-Turbostart-Host",
		"X-Turbostart-Origin-Secret",
		"X-Turbostart-Client-IP",
		"X-Turbostart-CF-Ray",
	} {
		if r.Header.Get(header) != "" {
			return false
		}
	}
	return true
}

func validClientIP(raw string) string {
	addr, err := netip.ParseAddr(strings.TrimSpace(raw))
	if err != nil {
		return ""
	}
	return addr.Unmap().String()
}

func validCFRay(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) < 4 || len(s) > 64 {
		return ""
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-') {
			return ""
		}
	}
	return s
}

func stripTurbostartHeaders(h http.Header) {
	for key := range h {
		if strings.HasPrefix(strings.ToLower(key), "x-turbostart-") {
			h.Del(key)
		}
	}
}

type secretStore struct {
	mu        sync.RWMutex
	path      string
	secret    string
	modTime   time.Time
	checkedAt time.Time
}

func (s *secretStore) load(force bool) string {
	if s.path == "" {
		return ""
	}
	s.mu.RLock()
	if !force && s.secret != "" && time.Since(s.checkedAt) < 5*time.Second {
		cached := s.secret
		s.mu.RUnlock()
		return cached
	}
	s.mu.RUnlock()

	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	if !force && s.secret != "" && now.Sub(s.checkedAt) < 5*time.Second {
		return s.secret
	}
	info, err := os.Stat(s.path)
	if err != nil {
		if os.IsNotExist(err) {
			s.secret = ""
			s.modTime = time.Time{}
			s.checkedAt = now
			return ""
		}
		return s.secret
	}
	if force || s.secret == "" || !info.ModTime().Equal(s.modTime) {
		raw, readErr := os.ReadFile(s.path)
		if readErr == nil {
			s.secret = strings.TrimSpace(string(raw))
			s.modTime = info.ModTime()
		}
	}
	s.checkedAt = now
	return s.secret
}

type trustedMetaKey struct{}

type trustedMeta struct {
	authenticated bool
	publicHost    string
	sameOrigin    bool
	clientIP      string
	cfRay         string
}

func waitForTCP(addr string, childDone <-chan error, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		select {
		case err := <-childDone:
			return fmt.Errorf("t3 serve exited early: %w", err)
		default:
		}
		conn, err := net.DialTimeout("tcp", addr, 200*time.Millisecond)
		if err == nil {
			_ = conn.Close()
			return nil
		}
		time.Sleep(50 * time.Millisecond)
	}
	return fmt.Errorf("timed out waiting for t3 serve on %s", addr)
}

func main() {
	listenAddr := envOr("TURBOSTART_LISTEN_ADDR", "0.0.0.0:${T3_SERVICE_PORT}")
	upstreamPort := envOr("TURBOSTART_UPSTREAM_PORT", "${T3_UPSTREAM_PORT}")
	baseDomain := envOr("TURBOSTART_BASE_DOMAIN", "turbostart.dev")
	secretFile := envOr("TURBOSTART_ORIGIN_SECRET_FILE", "${REMOTE_ORIGIN_SECRET_PATH}")
	upstreamAddr := "127.0.0.1:" + upstreamPort

	secrets := &secretStore{path: secretFile}
	_ = secrets.load(true)

	${T3_SERVICE_COMMAND_GO}
	var childEnv []string
	for _, entry := range os.Environ() {
		if strings.HasPrefix(entry, "TURBOSTART_ORIGIN_SECRET") {
			continue
		}
		childEnv = append(childEnv, entry)
	}
	cmd.Env = childEnv
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGTERM}

	if err := cmd.Start(); err != nil {
		fmt.Fprintf(os.Stderr, "host-proxy: failed to start t3 serve: %v\\n", err)
		os.Exit(1)
	}

	childDone := make(chan error, 1)
	go func() {
		childDone <- cmd.Wait()
	}()

	stopChild := func() {
		if cmd.Process == nil {
			return
		}
		_ = cmd.Process.Signal(syscall.SIGTERM)
		select {
		case <-childDone:
		case <-time.After(5 * time.Second):
			_ = cmd.Process.Kill()
			<-childDone
		}
	}

	if err := waitForTCP(upstreamAddr, childDone, 15*time.Second); err != nil {
		fmt.Fprintf(os.Stderr, "host-proxy: %v\\n", err)
		stopChild()
		os.Exit(1)
	}

	target, err := url.Parse("http://" + upstreamAddr)
	if err != nil {
		fmt.Fprintf(os.Stderr, "host-proxy: invalid upstream url: %v\\n", err)
		stopChild()
		os.Exit(1)
	}

	proxy := &httputil.ReverseProxy{
		FlushInterval: -1,
		Transport: &http.Transport{
			DialContext: (&net.Dialer{
				Timeout:   10 * time.Second,
				KeepAlive: 30 * time.Second,
			}).DialContext,
			MaxIdleConnsPerHost: 64,
			IdleConnTimeout:     90 * time.Second,
			DisableCompression:  true,
		},
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(target)
			stripTurbostartHeaders(pr.Out.Header)
			pr.Out.Header.Del("Forwarded")
			pr.Out.Header.Del("X-Forwarded-For")

			meta, _ := pr.In.Context().Value(trustedMetaKey{}).(trustedMeta)
			if meta.publicHost != "" {
				pr.Out.Host = meta.publicHost
				pr.Out.Header.Set("X-Forwarded-Host", meta.publicHost)
				pr.Out.Header.Set("X-Forwarded-Proto", "https")
				if meta.sameOrigin {
					pr.Out.Header.Set("Origin", "https://"+meta.publicHost)
				}
			}
			if meta.authenticated {
				if meta.clientIP != "" {
					pr.Out.Header.Set("X-Forwarded-For", meta.clientIP)
				}
				if meta.cfRay != "" {
					pr.Out.Header.Set("CF-Ray", meta.cfRay)
				}
			}
		},
	}

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		secret := secrets.load(false)
		directLocal := isDirectLocalRequest(r)
		authenticated := false
		if secret != "" && !directLocal {
			presented := strings.TrimSpace(r.Header.Get("X-Turbostart-Origin-Secret"))
			if len(presented) == 0 || subtle.ConstantTimeCompare([]byte(presented), []byte(secret)) != 1 {
				http.Error(w, "Forbidden", http.StatusForbidden)
				return
			}
			authenticated = true
		}

		meta := trustedMeta{
			authenticated: authenticated,
			publicHost:    validTenantHost(r.Header.Get("X-Turbostart-Host"), baseDomain),
			sameOrigin:    r.Header.Get("X-Turbostart-Origin-Same") == "1",
			clientIP:      validClientIP(r.Header.Get("X-Turbostart-Client-IP")),
			cfRay:         validCFRay(r.Header.Get("X-Turbostart-CF-Ray")),
		}
		ctx := context.WithValue(r.Context(), trustedMetaKey{}, meta)
		proxy.ServeHTTP(w, r.WithContext(ctx))
	})

	srv := &http.Server{
		Addr:              listenAddr,
		Handler:           handler,
		ReadHeaderTimeout: 15 * time.Second,
	}

	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		fmt.Fprintf(os.Stderr, "host-proxy: listen %s failed: %v\\n", listenAddr, err)
		stopChild()
		os.Exit(1)
	}

	srvErr := make(chan error, 1)
	go func() {
		srvErr <- srv.Serve(ln)
	}()

	hupCh := make(chan os.Signal, 1)
	signal.Notify(hupCh, syscall.SIGHUP)
	go func() {
		for range hupCh {
			_ = secrets.load(true)
		}
	}()

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)

	select {
	case <-sigCh:
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_ = srv.Shutdown(ctx)
		cancel()
		stopChild()
	case err := <-childDone:
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = srv.Shutdown(ctx)
		cancel()
		if err != nil {
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) {
				os.Exit(exitErr.ExitCode())
			}
			os.Exit(1)
		}
	case err := <-srvErr:
		stopChild()
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			fmt.Fprintf(os.Stderr, "host-proxy: server error: %v\\n", err)
			os.Exit(1)
		}
	}
}
`;

// The key file is data, never a shell program. Keep secrets out of exec URLs, logs and command arguments.
export const keyPath = "/home/sprite/.turbostart/provider-keys.env";
export const providerKeyLoader = `if [[ -f ${keyPath} ]]; then
  while IFS= read -r entry; do
    if [[ "$entry" =~ ^[A-Z][A-Z0-9_]*_API_KEY= ]]; then export "$entry"; fi
  done < ${keyPath}
  unset entry
fi`;

export const TURBOSTART_RUN_T3_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail

export HOME="\${HOME:-/home/sprite}"
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/share/mise/shims:/usr/local/bin:$PATH"

PROXY_BIN="${REMOTE_HOST_PROXY_BIN}"
if [ -x "$PROXY_BIN" ]; then
  exec "$PROXY_BIN"
fi

exec t3 serve --host 0.0.0.0 --port ${T3_SERVICE_PORT}
`;

export const PINNED_PROVIDERS = `test "$(uname -sm)" = "Linux x86_64"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
download() {
  curl --proto '=https' --proto-redir '=https' -fsSL --max-time 150 "$1" -o "$tmp/$2"
  echo "$3  $tmp/$2" | sha256sum -c -
}
needs_provider_install() {
  local path
  path=$(command -v "$1") || return 0
  [[ $(readlink -f "$path") == /opt/s2-default/share/s2-agents/* ]]
}
if needs_provider_install codex; then
  download https://releases.openai.com/codex/releases/0.178.0/install.sh codex.sh a1b306ce2341477eb7d1394055936020e2e1e2889ef02381b2265b57b37b991d
  CODEX_NON_INTERACTIVE=1 sh "$tmp/codex.sh" --release 0.178.0
  test "$("$HOME/.local/bin/codex" --version)" = "codex-cli 0.178.0"
fi
if needs_provider_install claude; then
  download https://downloads.claude.ai/claude-code-releases/2.1.348/linux-x64/claude claude 4b9d91c439fe61367d06c797a894a59838b82b8b381425660361cf04cfcc5257
  chmod 700 "$tmp/claude"
  "$tmp/claude" install 2.1.348
  test "$("$HOME/.local/bin/claude" --version)" = "2.1.348 (Claude Code)"
fi`;

export const T3_SETUP_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail

export HOME="\${HOME:-/home/sprite}"
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/share/mise/shims:/usr/local/bin:$PATH"

DISPLAY_NAME="\${DISPLAY_NAME:-$(hostname)}"
PUBLIC_URL="\${PUBLIC_URL:-}"
WORKSPACE_DIR="\${WORKSPACE_DIR:-$HOME/workspace}"
GIT_USER_NAME="\${GIT_USER_NAME:-$DISPLAY_NAME}"
GIT_USER_EMAIL="\${GIT_USER_EMAIL:-user@turbostart.dev}"
T3_PORT="\${T3_PORT:-3773}"

# 1. Install official T3 Code CLI + server
if ! command -v t3 >/dev/null 2>&1 || [[ -n "\${T3CODE_VERSION:-}" && "$(t3 --version)" != "t3 v$T3CODE_VERSION" ]]; then
  curl -fsSL https://t3.codes/install.sh | sh
fi
export PATH="$HOME/.local/bin:$PATH"

# Install pinned upstream CLIs on managed Linux x64 images. Preserve user installs.
(
${PINNED_PROVIDERS}
)

# 2. Build loopback host-proxy shim if source is present (restores Host for iOS DPoP auth)
if [ -f "${REMOTE_HOST_PROXY_SRC}" ] && command -v go >/dev/null 2>&1; then
  if [ ! -x "${REMOTE_HOST_PROXY_BIN}" ] || [ "${REMOTE_HOST_PROXY_SRC}" -nt "${REMOTE_HOST_PROXY_BIN}" ]; then
    GOCACHE="\${TMPDIR:-/tmp}/turbostart-go-build" go build -ldflags="-s -w" -o "${REMOTE_HOST_PROXY_BIN}" "${REMOTE_HOST_PROXY_SRC}"
    rm -rf "\${TMPDIR:-/tmp}/turbostart-go-build"
  fi
fi

# 3. Prepare default workspace as a Git repo so checkpoints and undo work out of the box
mkdir -p "$WORKSPACE_DIR"
if [ ! -d "$WORKSPACE_DIR/.git" ]; then
  git init -b main "$WORKSPACE_DIR" >/dev/null
  git -C "$WORKSPACE_DIR" config user.name "$GIT_USER_NAME"
  git -C "$WORKSPACE_DIR" config user.email "$GIT_USER_EMAIL"
fi

if [ ! -f "$WORKSPACE_DIR/README.md" ]; then
  cat <<EOF > "$WORKSPACE_DIR/README.md"
# $DISPLAY_NAME

Your managed T3 Code cloud workspace is ready.
\${PUBLIC_URL:+URL: $PUBLIC_URL}
EOF
fi

# 4. Persist T3 Code service environment and register the environment + workspace
mkdir -p "$HOME/.t3"
if [ -x "${REMOTE_HOST_PROXY_BIN}" ]; then
  cat <<EOF > "$HOME/.t3/service.env"
T3CODE_HOST=127.0.0.1
T3CODE_PORT=${T3_UPSTREAM_PORT}
EOF
else
  cat <<EOF > "$HOME/.t3/service.env"
T3CODE_HOST=0.0.0.0
T3CODE_PORT=\${T3_PORT}
EOF
fi

t3 environment name "$DISPLAY_NAME" || true
t3 project add "$WORKSPACE_DIR" || true

t3 --version || echo "installed"
`;

export function buildBootstrapWrapper(input: {
  readonly displayName: string;
  readonly publicUrl: string;
  readonly ownerEmail: string;
}): string {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  return `#!/usr/bin/env bash
set -euo pipefail
mkdir -p /home/sprite/.turbostart
rm -f ${REMOTE_DONE_PATH} ${REMOTE_ERR_PATH}
export DISPLAY_NAME=${quote(input.displayName)}
export PUBLIC_URL=${quote(input.publicUrl)}
export GIT_USER_NAME=${quote(input.displayName)}
export GIT_USER_EMAIL=${quote(input.ownerEmail)}
export T3_PORT=${T3_SERVICE_PORT}
if VERSION=$(bash ${REMOTE_SETUP_PATH} 2>&1 | tee ${REMOTE_LOG_PATH} | tail -n 1); then
  printf '%s\\n' "$VERSION" > ${REMOTE_DONE_PATH}
else
  printf 'Bootstrap failed\\n' > ${REMOTE_ERR_PATH}
  exit 1
fi
`;
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
