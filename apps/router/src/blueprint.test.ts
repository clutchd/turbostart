import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GOLDEN_T3_VERSION,
  REMOTE_ORIGIN_SECRET_PATH,
  T3_SETUP_SCRIPT,
  TURBOSTART_HOST_PROXY_GO,
} from "./blueprint.ts";

const standalone = readFileSync(
  new URL("../../../blueprints/t3code/setup.sh", import.meta.url),
  "utf8",
);

test.each([
  ["Worker", T3_SETUP_SCRIPT],
  ["standalone", standalone],
] as const)(
  "%s bootstrap replaces bundled providers once and preserves custom installs",
  (_, setup) => {
    const home = mkdtempSync(join(tmpdir(), "turbostart-bootstrap-"));
    try {
      const script = `
set -euo pipefail
mkdir -p "$HOME/.local/bin" "$HOME/stock" "$HOME/custom"
export PATH="$HOME/.local/bin:$HOME/stock:/usr/bin:/bin"
for cli in codex claude; do cp /bin/true "$HOME/stock/$cli"; done
readlink() {
  case "$2" in
    "$HOME/stock/"*) echo "/opt/s2-default/share/s2-agents/$(basename "$2")" ;;
    *) command readlink "$@" ;;
  esac
}
t3() { echo "t3 v$T3CODE_VERSION"; }
uname() { echo "Linux x86_64"; }
sha256sum() { cat >/dev/null; }
curl() {
  if [[ "$*" == *"releases.openai.com/"* || "$*" == *"downloads.claude.ai/"* ]]; then
    local cli=codex version="codex-cli 0.178.0"
    if [[ "$*" == *"downloads.claude.ai/"* ]]; then cli=claude; version="2.1.348 (Claude Code)"; fi
    echo "$cli" >> "$HOME/downloads"
    printf '#!/bin/sh\\nprintf "%%s" "%s"\\n' "$version" > "$HOME/.local/bin/$cli"
    chmod 700 "$HOME/.local/bin/$cli"
    printf '#!/bin/sh\\nexit 0\\n' > "$tmp/$cli"
    cp "$tmp/$cli" "$tmp/$cli.sh"
    return
  fi
  case "$*" in
    *https://chatgpt.com/codex/install.sh*) cli=codex ;;
    *https://claude.ai/install.sh*) cli=claude ;;
    *) return 1 ;;
  esac
  echo "$cli" >> "$HOME/downloads"
  echo "cp /bin/true $HOME/.local/bin/$cli"
}
bootstrap() {
${setup.replaceAll("/home/sprite", home)}
}
bootstrap
bootstrap
mv "$HOME/.local/bin/"{codex,claude} "$HOME/custom/"
export PATH="$HOME/custom:$PATH"
bootstrap
`;
      const result = spawnSync("bash", ["-c", script], {
        env: { HOME: home, T3CODE_VERSION: GOLDEN_T3_VERSION },
        cwd: home,
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(join(home, "downloads"), "utf8")).toBe("codex\nclaude\n");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test("host-proxy uses ReverseProxy.Rewrite, checks origin secret, and forwards verified client IP without leaking secret to t3", () => {
  expect(TURBOSTART_HOST_PROXY_GO).toContain("Rewrite: func(pr *httputil.ProxyRequest)");
  expect(TURBOSTART_HOST_PROXY_GO).not.toContain("NewSingleHostReverseProxy");
  expect(TURBOSTART_HOST_PROXY_GO).toContain("subtle.ConstantTimeCompare");
  expect(TURBOSTART_HOST_PROXY_GO).toContain("netip.ParseAddr");
  expect(TURBOSTART_HOST_PROXY_GO).toContain('pr.Out.Header.Del("X-Forwarded-For")');
  expect(TURBOSTART_HOST_PROXY_GO).toContain('pr.Out.Header.Set("X-Forwarded-For", meta.clientIP)');
  expect(TURBOSTART_HOST_PROXY_GO).toContain('pr.Out.Header.Set("CF-Ray", meta.cfRay)');
  expect(TURBOSTART_HOST_PROXY_GO).toContain(REMOTE_ORIGIN_SECRET_PATH);
  expect(TURBOSTART_HOST_PROXY_GO).toContain(
    'strings.HasPrefix(entry, "TURBOSTART_ORIGIN_SECRET")',
  );
});
