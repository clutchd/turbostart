/**
 * Embedded official T3 Code Sprite bootstrap scripts so the Cloudflare Worker
 * control plane can provision Fly.io Sprites without filesystem reads.
 *
 * Kept in sync with `blueprints/t3code/setup.sh` and `blueprints/t3code/skills-template/AGENTS.md`.
 */

export const T3_SERVICE_NAME = "t3code";
export const T3_SERVICE_PORT = 3773;
export const T3_HEALTH_PATH = "/.well-known/t3/environment";
export const REMOTE_SETUP_PATH = "/home/sprite/.turbostart/setup.sh";
export const REMOTE_WRAPPER_PATH = "/home/sprite/.turbostart/run-bootstrap.sh";
export const REMOTE_DONE_PATH = "/home/sprite/.turbostart/bootstrap.done";
export const REMOTE_ERR_PATH = "/home/sprite/.turbostart/bootstrap.err";
export const REMOTE_LOG_PATH = "/home/sprite/.turbostart/bootstrap.log";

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
