#!/usr/bin/env bash
# Idempotent Fly.io Sprite (and generic Linux) bootstrap for an official T3 Code instance.
#
# Installs official unmodified `t3` so users manage their own updates and pair with the
# official T3 Code iOS, Android, and desktop apps.
#
# Environment variables (all optional):
#   DISPLAY_NAME      Human-friendly machine name shown in T3 Code (default: hostname)
#   PUBLIC_URL        Friendly public URL, e.g. https://jake.turbostart.dev
#   WORKSPACE_DIR     Default project directory registered in T3 Code (default: "$HOME/workspace")
#   GIT_USER_NAME     Git author name for workspace checkpoints/commits
#   GIT_USER_EMAIL    Git author email for workspace checkpoints/commits
#   SKILLS_REPO       Optional Git URL containing organization AGENTS.md and .agents/skills/
#   INSTALL_EXECUTOR  "1" to install Bun + executor CLI for company MCP tools
#   T3_PORT           Port T3 Code listens on inside the Sprite (default: 3773)
#   T3CODE_VERSION    Optional exact T3 Code version for image builds
set -euo pipefail

export HOME="${HOME:-/home/sprite}"
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/bin:$PATH"

DISPLAY_NAME="${DISPLAY_NAME:-$(hostname)}"
PUBLIC_URL="${PUBLIC_URL:-}"
WORKSPACE_DIR="${WORKSPACE_DIR:-$HOME/workspace}"
GIT_USER_NAME="${GIT_USER_NAME:-$DISPLAY_NAME}"
GIT_USER_EMAIL="${GIT_USER_EMAIL:-user@turbostart.dev}"
SKILLS_REPO="${SKILLS_REPO:-}"
INSTALL_EXECUTOR="${INSTALL_EXECUTOR:-0}"
T3_PORT="${T3_PORT:-3773}"

# 1. Install official T3 Code CLI + server
if ! command -v t3 >/dev/null 2>&1 || [[ -n "${T3CODE_VERSION:-}" && "$(t3 --version)" != "t3 v$T3CODE_VERSION" ]]; then
  curl -fsSL https://t3.codes/install.sh | sh
fi
export PATH="$HOME/.local/bin:$PATH"

# T3 can update official user installs, but not the CLIs bundled in the Sprite image.
needs_provider_install() {
  local path
  path=$(command -v "$1") || return 0
  [[ $(readlink -f "$path") == /opt/s2-default/share/s2-agents/* ]]
}

if needs_provider_install codex; then
  curl -fsSL --max-time 40 https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh
  "$HOME/.local/bin/codex" --version
fi
if needs_provider_install claude; then
  curl -fsSL --max-time 40 https://claude.ai/install.sh | bash -s latest
  "$HOME/.local/bin/claude" --version
fi

# 2. Optional Bun + Executor CLI for company tool integrations
if [ "$INSTALL_EXECUTOR" = "1" ]; then
  if ! command -v bun >/dev/null 2>&1; then
    curl -fsSL https://bun.sh/install | bash
    export PATH="$HOME/.bun/bin:$PATH"
  fi
  if ! command -v executor >/dev/null 2>&1; then
    bun add -g executor@beta
  fi
fi

# 3. Optional organization skills & global AGENTS.md sync
if [ -n "$SKILLS_REPO" ]; then
  SKILLS_DIR="$HOME/.turbostart-skills"
  if [ -d "$SKILLS_DIR/.git" ]; then
    git -C "$SKILLS_DIR" pull --ff-only --quiet || true
  else
    git clone --depth 1 --quiet "$SKILLS_REPO" "$SKILLS_DIR"
  fi

  mkdir -p "$HOME/.claude" "$HOME/.codex" "$HOME/.agents"
  if [ -d "$SKILLS_DIR/.agents/skills" ]; then
    ln -sfn "$SKILLS_DIR/.agents/skills" "$HOME/.agents/skills"
    ln -sfn "$SKILLS_DIR/.agents/skills" "$HOME/.claude/skills"
  fi
  if [ -f "$SKILLS_DIR/AGENTS.md" ]; then
    ln -sfn "$SKILLS_DIR/AGENTS.md" "$HOME/.claude/CLAUDE.md"
    ln -sfn "$SKILLS_DIR/AGENTS.md" "$HOME/.codex/AGENTS.md"
  elif [ -f "$SKILLS_DIR/global/AGENTS.md" ]; then
    ln -sfn "$SKILLS_DIR/global/AGENTS.md" "$HOME/.claude/CLAUDE.md"
    ln -sfn "$SKILLS_DIR/global/AGENTS.md" "$HOME/.codex/AGENTS.md"
  fi
fi

# 4. Prepare default workspace as a Git repo so checkpoints and undo work out of the box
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
${PUBLIC_URL:+URL: $PUBLIC_URL}
EOF
fi

# 5. Persist T3 Code service environment and register the environment + workspace
mkdir -p "$HOME/.t3"
cat <<EOF > "$HOME/.t3/service.env"
T3CODE_HOST=0.0.0.0
T3CODE_PORT=${T3_PORT}
EOF

t3 environment name "$DISPLAY_NAME" || true
t3 project add "$WORKSPACE_DIR" || true

# On systemd hosts (non-Sprite VMs), also install the native boot service.
# On Fly Sprites, the Sprite service supervisor runs `t3 serve --host 0.0.0.0 --port 3773`.
if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
  t3 service install
fi

t3 --version || echo "installed"
