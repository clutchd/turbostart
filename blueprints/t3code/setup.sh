#!/usr/bin/env bash
# Idempotent exe.dev VM blueprint for a Clutchd-managed T3 Code server.
#
# Environment variables (all optional):
#   DISPLAY_NAME      Human-friendly machine name shown in T3 Code (default: hostname)
#   PROVIDER_MODE     "byo" (user signs in to Claude/Codex/Antigravity) or "managed" (exe.dev LLM gateway)
#   WORKSPACE_DIR     Default project directory registered in T3 Code (default: "$HOME/workspace")
#   GIT_USER_NAME     Git author name for workspace checkpoints/commits
#   GIT_USER_EMAIL    Git author email for workspace checkpoints/commits
#   SKILLS_REPO       Optional Git URL containing company AGENTS.md and .agents/skills/
#   INSTALL_EXECUTOR  "1" to install Bun + executor CLI for company MCP tools
set -euo pipefail

export PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/bin:$PATH"

DISPLAY_NAME="${DISPLAY_NAME:-$(hostname)}"
PROVIDER_MODE="${PROVIDER_MODE:-byo}"
WORKSPACE_DIR="${WORKSPACE_DIR:-$HOME/workspace}"
GIT_USER_NAME="${GIT_USER_NAME:-$DISPLAY_NAME}"
GIT_USER_EMAIL="${GIT_USER_EMAIL:-user@$(hostname).exe.xyz}"
SKILLS_REPO="${SKILLS_REPO:-}"
INSTALL_EXECUTOR="${INSTALL_EXECUTOR:-0}"

# 1. Configure agent provider mode
if [ "$PROVIDER_MODE" = "managed" ]; then
  if command -v exeuntu >/dev/null 2>&1; then
    exeuntu configure claude || true
    exeuntu configure codex || true
  fi
else
  # Leave personal/company OAuth subscriptions unblocked by exe.dev gateway overrides
  if [ -f "$HOME/.claude/settings.json" ] && command -v jq >/dev/null 2>&1; then
    tmp=$(mktemp)
    jq 'del(.apiKeyHelper, .env.ANTHROPIC_BASE_URL)' "$HOME/.claude/settings.json" > "$tmp" && mv "$tmp" "$HOME/.claude/settings.json"
  fi
  if [ -f "$HOME/.codex/config.toml" ]; then
    sed -i '/model_provider = "exe-llm"/d' "$HOME/.codex/config.toml" || true
  fi
fi

# 2. Install or update official T3 Code CLI + server
if ! command -v t3 >/dev/null 2>&1; then
  curl -fsSL https://t3.codes/install.sh | sh
fi
export PATH="$HOME/.local/bin:$PATH"

# 3. Optional Bun + Executor CLI for company tool integrations
if [ "$INSTALL_EXECUTOR" = "1" ]; then
  if ! command -v bun >/dev/null 2>&1; then
    curl -fsSL https://bun.sh/install | bash
    export PATH="$HOME/.bun/bin:$PATH"
  fi
  if ! command -v executor >/dev/null 2>&1; then
    bun add -g executor@beta
  fi
fi

# 4. Optional company skills & global AGENTS.md sync
if [ -n "$SKILLS_REPO" ]; then
  SKILLS_DIR="$HOME/.clutchd-skills"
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

# 5. Prepare default workspace as a Git repo so checkpoints & undo work out of the box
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
Live web previews started on port 8000 are reachable at https://$(hostname).exe.xyz/.
EOF
fi

# 6. Configure and install the official T3 Code background service on port 3773
mkdir -p "$HOME/.t3"
cat <<'EOF' > "$HOME/.t3/service.env"
T3CODE_HOST=0.0.0.0
T3CODE_PORT=3773
EOF

t3 environment name "$DISPLAY_NAME" || true
t3 service install
t3 project add "$WORKSPACE_DIR" || true

# 7. Wait for T3 Code health endpoint
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:3773/.well-known/t3/environment" >/dev/null 2>&1; then
    t3 --version || echo "installed"
    exit 0
  fi
  sleep 1
done

echo "T3 Code service failed to answer on 127.0.0.1:3773" >&2
t3 service status || true
exit 1
