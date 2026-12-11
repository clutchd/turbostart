/**
 * Embedded official T3 Code Sprite bootstrap scripts so the Cloudflare Worker
 * control plane can provision Fly.io Sprites without filesystem reads.
 *
 * Kept in sync with `blueprints/t3code/setup.sh` and `blueprints/t3code/skills-template/AGENTS.md`.
 */

export const T3_SERVICE_NAME = "t3code";
export const T3_SERVICE_PORT = 3773;
export const T3_HEALTH_PATH = "/.well-known/t3/environment";
export const KEEPALIVE_SERVICE_NAME = "turbostart-keepalive";
export const REMOTE_SETUP_PATH = "/home/sprite/.turbostart/setup.sh";
export const REMOTE_WRAPPER_PATH = "/home/sprite/.turbostart/run-bootstrap.sh";
export const REMOTE_KEEPALIVE_PATH = "/home/sprite/.turbostart/keepalive.py";
export const REMOTE_DONE_PATH = "/home/sprite/.turbostart/bootstrap.done";
export const REMOTE_ERR_PATH = "/home/sprite/.turbostart/bootstrap.err";
export const REMOTE_LOG_PATH = "/home/sprite/.turbostart/bootstrap.log";

/**
 * Lightweight active-agent keepalive daemon for Fly.io Sprites 2.
 * Holds a rolling 90s `sprite-env keep-awake` lease while T3 Code has an active
 * turn/stream/workflow or a non-idle agent/build process is burning CPU, and
 * releases the lease immediately on idle so auto-suspend kicks in cleanly.
 */
export const TURBOSTART_KEEPALIVE_SCRIPT = `#!/usr/bin/env python3
import os
import signal
import sqlite3
import subprocess
import sys
import time

SPRITE_ENV = "/.sprite/bin/sprite-env"
T3_DB_PATH = "/home/sprite/.t3/userdata/statev2.sqlite"
POLL_SECONDS = 15
HOLD_DURATION = "90s"
IGNORE_COMMS = frozenset({
    "systemd",
    "systemd-journal",
    "systemd-logind",
    "dbus-daemon",
    "t3-resource-mon",
    "keepalive.py",
})


def t3_has_active_work() -> bool:
    if not os.path.exists(T3_DB_PATH):
        return False
    conn = None
    try:
        conn = sqlite3.connect(f"file:{T3_DB_PATH}?mode=ro", uri=True, timeout=0.5)
        cur = conn.cursor()
        checks = (
            "SELECT 1 FROM projection_thread_sessions WHERE active_turn_id IS NOT NULL OR status IN ('running', 'starting', 'busy') LIMIT 1",
            "SELECT 1 FROM projection_thread_messages WHERE is_streaming = 1 LIMIT 1",
            "SELECT 1 FROM workflow_runs WHERE ended_at IS NULL AND status IN ('running', 'starting', 'queued') LIMIT 1",
        )
        for sql in checks:
            try:
                if cur.execute(sql).fetchone() is not None:
                    return True
            except sqlite3.OperationalError:
                continue
        return False
    except Exception:
        return False
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def sample_user_process_ticks() -> dict[int, tuple[str, int]]:
    out: dict[int, tuple[str, int]] = {}
    my_pid = os.getpid()
    try:
        entries = os.listdir("/proc")
    except OSError:
        return out
    for name in entries:
        if not name.isdigit():
            continue
        pid = int(name)
        if pid == my_pid or pid <= 2:
            continue
        try:
            with open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="ignore") as f:
                raw = f.read()
            lparen = raw.find("(")
            rparen = raw.rfind(")")
            if lparen < 0 or rparen < 0:
                continue
            comm = raw[lparen + 1 : rparen]
            fields = raw[rparen + 2 :].split()
            if len(fields) < 13:
                continue
            ticks = int(fields[11]) + int(fields[12])
            out[pid] = (comm, ticks)
        except (OSError, ValueError):
            continue
    return out


def has_active_cpu_work(
    prev: dict[int, tuple[str, int]], curr: dict[int, tuple[str, int]]
) -> bool:
    for pid, (comm, ticks) in curr.items():
        if comm in IGNORE_COMMS:
            continue
        prev_entry = prev.get(pid)
        delta = ticks - prev_entry[1] if prev_entry is not None else ticks
        if delta >= 15:
            return True
    return False


def call_sprite_env(*args: str) -> None:
    if not os.path.exists(SPRITE_ENV):
        return
    try:
        subprocess.run(
            [SPRITE_ENV, *args],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
            check=False,
        )
    except Exception:
        pass


def main() -> None:
    holding = False

    def handle_stop(_signum: int, _frame: object) -> None:
        if holding:
            call_sprite_env("keep-awake", "--release")
        sys.exit(0)

    signal.signal(signal.SIGTERM, handle_stop)
    signal.signal(signal.SIGINT, handle_stop)

    prev_ticks = sample_user_process_ticks()
    while True:
        time.sleep(POLL_SECONDS)
        curr_ticks = sample_user_process_ticks()
        active = t3_has_active_work() or has_active_cpu_work(prev_ticks, curr_ticks)
        prev_ticks = curr_ticks

        if active:
            call_sprite_env("keep-awake", "--for", HOLD_DURATION)
            holding = True
        elif holding:
            call_sprite_env("keep-awake", "--release")
            holding = False


if __name__ == "__main__":
    main()
`;

export const DEFAULT_AGENTS_MD = `# Workspace Agent Guide

You are working inside a private, managed cloud workspace running official T3 Code on turbostart.

## Preferences
- Keep explanations concise and plain-English. Avoid unnecessary terminal jargon unless asked.
- Prefer safe, reversible edits and commit clean checkpoints in Git when asked to build or modify files.
- Never print or exfiltrate local secrets, OAuth tokens, or API keys.
`;

export const T3_SETUP_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail

export HOME="\${HOME:-/home/sprite}"
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/bin:$PATH"

DISPLAY_NAME="\${DISPLAY_NAME:-$(hostname)}"
PUBLIC_URL="\${PUBLIC_URL:-}"
WORKSPACE_DIR="\${WORKSPACE_DIR:-$HOME/workspace}"
GIT_USER_NAME="\${GIT_USER_NAME:-$DISPLAY_NAME}"
GIT_USER_EMAIL="\${GIT_USER_EMAIL:-user@turbostart.dev}"
T3_PORT="\${T3_PORT:-3773}"

# 1. Install official T3 Code CLI + server
if ! command -v t3 >/dev/null 2>&1; then
  curl -fsSL https://t3.codes/install.sh | sh
fi
export PATH="$HOME/.local/bin:$PATH"

# 2. Prepare default workspace as a Git repo so checkpoints and undo work out of the box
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

# 3. Persist T3 Code service environment and register the environment + workspace
mkdir -p "$HOME/.t3"
cat <<EOF > "$HOME/.t3/service.env"
T3CODE_HOST=0.0.0.0
T3CODE_PORT=\${T3_PORT}
EOF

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

export function buildDirectPairUrl(baseUrl: string, token: string): string {
  const url = new URL("/pair", baseUrl);
  url.searchParams.delete("token");
  url.hash = new URLSearchParams([["token", token]]).toString();
  return url.toString();
}

export function buildMobileAppPairLink(pairUrl: string): string {
  return `t3code://pair?${new URLSearchParams([["pairingUrl", pairUrl]]).toString()}`;
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
