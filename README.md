# TurboStart (`turbostart.dev`)

One-click managed cloud hosting for open-source AI tools on `exe.dev` — built by Clutchd, LLC for normal people who just want things working on their phone in 60 seconds.

> **Attribution:** TurboStart is an independent, unofficial hosting service by Clutchd, LLC. T3 Code is MIT-licensed software by T3 Tools, Inc. (`pingdotgg/t3code`); TurboStart is not affiliated with or endorsed by T3 Tools, Inc.

## Structure

```text
turbostart/
├── blueprints/
│   └── t3code/               # Blueprint #1: Official T3 Code server on exe.dev
│       ├── setup.sh          # Idempotent VM bootstrap (t3 service, workspace, skills, BYO/managed LLMs)
│       ├── Dockerfile        # Optional pre-baked exeuntu image for sub-5s boots
│       ├── prompt.txt        # Native exe.dev Shelley recipe
│       └── skills-template/  # Starter AGENTS.md template for company skill packs
└── packages/
    └── provisioner/          # Effect v4 exe.dev + Cloudflare DNS + T3 pairing/connect library & CLI
```

## Quick Start

```bash
bun install
cp .env.example .env
```

### Dry-run a full user rollout (zero API calls)

```bash
bun run cli provision \
  --handle jake \
  --name "Jake's Cloud Box" \
  --email jake@citymechanical.com \
  --domain turbostart.dev \
  --providers byo \
  --pairing both \
  --dry-run
```

### One-time `*.turbostart.dev` wildcard TLS setup (`exe.dev` Work + Cloudflare)

```bash
bun run cli dns-setup --domain turbostart.dev
```

### Mint a scoped `exe.dev` API token

Run inside `exe.dev` **Lobby** (or prefix with `ssh exe.dev` in your terminal):

```sh
ssh-key generate-api-key \
  --label=turbostart \
  --tag=turbostart \
  --cmds=new,ls,ssh,rm,pause,resume,"share port","share set-public","share set-private","share add","share show","domain add","domain rm","domain ls" \
  --exp=90d
```

Set `EXE_TOKEN`, `CLOUDFLARE_API_TOKEN`, and `CLOUDFLARE_ZONE_ID` in `.env`, then run `provision` without `--dry-run`.
