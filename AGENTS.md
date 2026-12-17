# AGENTS.md

- Never fork or rebrand T3 Code binaries. Customer VMs install official `t3` and users manage their own updates.
- Keep it simple (YAGNI): organization-first schema supports both 1-VM personal subscribers and multi-VM business orgs without UI bloat.
- `health_events` records operational metadata only (latency, HTTP status, recovery events) — never user prompts, code, or credentials.
- Strict TypeScript (zero `any`), Effect v4, verified with `bun run check`.
