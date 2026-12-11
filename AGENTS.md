# TurboStart

One-click managed cloud hosting for open-source AI tools on `exe.dev` (starting with official T3 Code at `turbostart.dev`).

## Architecture

- `blueprints/<tool>/` — Self-contained `exe.dev` VM blueprints (`setup.sh`, optional `Dockerfile`, Shelley `prompt.txt`).
- `packages/provisioner` — Reusable Effect v4 library & CLI for `POST https://exe.dev/exec` (NDJSON streaming), Cloudflare DNS-only (`proxied: false`) CNAMEs, and official T3 Code pairing (`t3 auth pairing create --json` / `t3 connect --for --json`).
- Keep everything isolated from personal infrastructure via a dedicated `exe.dev` Work team/pool and `--tag=turbostart` scoped API tokens.

## Commands

- `bun run cli --help` — Provisioner CLI
- `bun run test` — Run unit tests
- `bun run typecheck` — TypeScript check
- `bun run lint` — Lint with oxlint
- `bun run format` — Format with oxfmt
