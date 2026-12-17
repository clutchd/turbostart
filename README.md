# turbostart

Managed hosting control plane for running official, unmodified T3 Code instances on isolated Fly.io Sprites behind a Cloudflare edge router.

## Quickstart

```sh
cp .env.example .env
bun install
bun run check
bun run dev
```

Deploy through Alchemy (`bun run deploy -- --stage canary` or tag a verified canary commit `v*.*.*` for prod). CLI entrypoints: `bun run turbostart`, `bun run turboctl`, `bun run mcp`, `bun run fleet`.

## License

MIT. See [LICENSE](./LICENSE).
