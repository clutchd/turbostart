// Run with Bun --no-env-file. Hosted probes send no cookies or credentials.
// Client probes have no network-dependent operations and work in an isolated namespace.
import { isDeepStrictEqual } from "node:util";
import { validateHandle } from "@turbostart/core";
import * as S from "effect/Schema";
import { operations, createClient } from "../packages/client/src/index.ts";

const options = process.argv.slice(2);
let binary = "./blood/turbostart";
const targets = new Map<string, string>();
for (const option of options) {
  if (option === "--hosted") {
    targets.set("edge", "https://turbostart-blood-preview.clutchd.workers.dev");
    targets.set("native", "https://ts-blood-preview-b7t4l.sprites.app");
  } else if (option === "--with-production") {
    targets.set("production", "https://api.turbostart.dev");
  } else if (option.startsWith("--binary=/")) {
    binary = option.slice("--binary=".length);
  } else if (option.startsWith("--origin=")) {
    const origin = option.slice("--origin=".length);
    if (!/^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/.test(origin))
      throw Error("Expected a local HTTP origin");
    targets.set("local", new URL(origin).origin);
  } else if (
    !["--clients", "--reference-clients"].includes(option) &&
    !/^--rounds=([1-9]|1[0-9]|20)$/.test(option)
  ) {
    throw Error("Unexpected option");
  }
}
const rounds = Number(options.find((v) => v.startsWith("--rounds="))?.slice(9) ?? 1);
const clients = options.includes("--clients") || options.includes("--reference-clients");
if (!targets.size && !clients)
  throw Error(
    "Specify --hosted, --origin=http://127.0.0.1:PORT, --with-production, --clients or --reference-clients",
  );

type Sample = {
  target: string;
  check: string;
  round: number;
  ms: number;
  status: number | null;
  error: string | null;
};
const samples: Sample[] = [];
const capabilities = new Map<string, Map<string, string | boolean>>();
function observe(target: string, name: string, value: string | boolean) {
  const row = capabilities.get(target) ?? new Map<string, string | boolean>();
  if (row.has(name) && row.get(name) !== value) throw Error("changed");
  row.set(name, value);
  capabilities.set(target, row);
}

const json = S.decodeUnknownSync(S.fromJsonString(S.Json));
const health = S.decodeUnknownSync(
  S.Struct({
    ok: S.Literal(true),
    service: S.String,
    stage: S.String,
    revision: S.String,
    domain: S.String,
    checkoutEnabled: S.Boolean,
    spritesBackend: S.Literals(["sprites1", "sprites2"]),
    notice: S.String,
  }),
);
const me = S.decodeUnknownSync(
  S.Struct({
    workosConfigured: S.Boolean,
    workosSession: S.Literal(false),
    account: S.Null,
    emailDeliveryConfigured: S.Boolean,
  }),
);

type Probe = {
  name: string;
  path: string;
  status: number;
  validate: (result: S.Json, target: string) => boolean;
};
const denied = (name: string, path: string, status = 401, error = "Sign in required."): Probe => ({
  name,
  path,
  status,
  validate: (result) => isDeepStrictEqual(result, { error }),
});
function address(handle: string): Probe {
  const spec = validateHandle(handle);
  const expected = spec.ok
    ? { handle, available: true }
    : { handle, available: false, reason: spec.reason };
  return {
    name: "address_" + handle,
    path: "/api/public/availability?handle=" + encodeURIComponent(handle),
    status: 200,
    validate: (result) => isDeepStrictEqual(result, expected),
  };
}

const probes: Probe[] = [
  {
    name: "health",
    path: "/api/health",
    status: 200,
    validate(result, target) {
      const data = health(result);
      if (!/^[a-z0-9._-]{1,90}$/i.test(data.revision)) return false;
      observe(target, "revision", data.revision);
      observe(target, "checkoutEnabled", data.checkoutEnabled);
      observe(target, "spritesBackend", data.spritesBackend);
      return true;
    },
  },
  {
    name: "auth_me",
    path: "/api/auth/me",
    status: 200,
    validate(result, target) {
      const data = me(result);
      observe(target, "workosConfigured", data.workosConfigured);
      observe(target, "emailDeliveryConfigured", data.emailDeliveryConfigured);
      return true;
    },
  },
  {
    name: "auth_providers",
    path: "/api/auth/providers",
    status: 200,
    validate: (result) => isDeepStrictEqual(result, { providers: [] }),
  },
  address("acme"),
  address("admin"),
  address("loro"),
  address("Bad-Name"),
  denied("retired_login", "/api/auth/workos/login", 410, "Sign in with your email code."),
  denied(
    "unknown_setup",
    "/api/public/onboarding/bloodparitymissing",
    404,
    "Onboarding session not found.",
  ),
  denied("dashboard", "/api/dashboard"),
  denied("credentials", "/api/teams/parity/credentials"),
  denied("server", "/api/servers/parity"),
  denied("billing", "/api/billing/portal"),
  denied("approval", "/api/agent/approvals/parity"),
  denied("operator", "/api/operator/overview", 404, "Not found"),
  denied("admin", "/api/admin/metrics", 401, "Unauthorized"),
];

function record(target: string, check: string, round: number, start: number) {
  const sample: Sample = {
    target,
    check,
    round,
    ms: performance.now() - start,
    status: null,
    error: null,
  };
  samples.push(sample);
  return sample;
}

async function probe(target: string, base: string, spec: Probe, round: number) {
  const start = performance.now();
  try {
    const response = await fetch(base + spec.path, {
      credentials: "omit",
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    });
    const body = await response.text();
    const sample = record(target, spec.name, round, start);
    sample.status = response.status;
    if (response.status !== spec.status) sample.error = "status";
    else if (!response.headers.get("content-type")?.includes("application/json"))
      sample.error = "content-type";
    else if (!response.headers.get("cache-control")?.includes("no-store"))
      sample.error = "cache-control";
    else {
      try {
        if (!spec.validate(json(body), target)) sample.error = "contract";
      } catch {
        sample.error = "decode-or-drift";
      }
    }
  } catch {
    record(target, spec.name, round, start).error = "transport";
  }
}

const plans = await createClient({ token: "", readOnly: true }).run("list_plans", {});
const rpc = (id: number, method: string, params: S.Json) =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params });
const packet =
  [
    rpc(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "parity", version: "1" },
    }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    rpc(2, "tools/list", {}),
    rpc(3, "tools/call", { name: "list_plans", arguments: {} }),
  ].join("\n") + "\n";
const commands = S.decodeUnknownSync(
  S.Struct({ commands: S.Array(S.Struct({ name: S.String, scopes: S.Array(S.String) })) }),
);
const rpcReply = S.decodeUnknownSync(
  S.Struct({ id: S.Number, jsonrpc: S.Literal("2.0"), result: S.Json }),
);
const init = S.decodeUnknownSync(
  S.Struct({ protocolVersion: S.Literal("2024-11-05"), capabilities: S.Struct({ tools: S.Json }) }),
);
const tools = S.decodeUnknownSync(
  S.Struct({
    tools: S.Array(
      S.Struct({
        name: S.String,
        inputSchema: S.Json,
        annotations: S.Struct({
          readOnlyHint: S.Boolean,
          destructiveHint: S.Boolean,
          openWorldHint: S.Boolean,
        }),
      }),
    ),
  }),
);
const structured = S.decodeUnknownSync(S.Struct({ structuredContent: S.Json }));

type ClientCheck = "cli_help" | "cli_plans" | "cli_read_only" | "mcp_list" | "mcp_read_only";
function runClient(target: string, check: ClientCheck, round: number) {
  const mcp = check.startsWith("mcp");
  const readOnly = check.endsWith("read_only");
  const command =
    target === "production"
      ? [
          process.execPath,
          "--no-env-file",
          mcp ? "packages/mcp/src/index.ts" : "packages/client/src/cli.ts",
        ]
      : [binary, mcp ? "mcp" : "cli"];
  if (readOnly) command.push("--read-only");
  if (!mcp) command.push(check === "cli_plans" ? "list-plans" : "--help");
  const start = performance.now();
  let proc: Bun.SyncSubprocess<"pipe", "pipe">;
  try {
    proc = Bun.spawnSync(command, {
      cwd: import.meta.dir + "/..",
      env: { PATH: process.env.PATH },
      stdin: mcp ? Buffer.from(packet) : "ignore",
      timeout: 15000,
    });
  } catch {
    record(target, check, round, start).error = "spawn";
    return;
  }
  const sample = record(target, check, round, start);
  sample.status = proc.exitCode;
  if (!proc.success) {
    sample.error = "exit";
    return;
  }
  const text = proc.stdout.toString().trim();
  const expected = operations.filter((op) => !readOnly || op.readOnly);
  try {
    if (!mcp) {
      if (check === "cli_plans") {
        if (!isDeepStrictEqual(json(text), plans)) sample.error = "plans";
      } else {
        const { commands: list } = commands(json(text));
        const specs = expected.map(({ name, scopes }) => ({
          name: name.replaceAll("_", "-"),
          scopes,
        }));
        if (!isDeepStrictEqual(list, specs)) sample.error = "commands-or-scopes";
      }
      return;
    }
    const replies = new Map(
      text.split("\n").map((line) => {
        const r = rpcReply(json(line));
        return [r.id, r.result];
      }),
    );
    init(replies.get(1));
    const { tools: list } = tools(replies.get(2));
    const specs = expected.map(({ name, inputSchema, readOnly, destructive }) => ({
      name,
      inputSchema,
      annotations: { readOnlyHint: readOnly, destructiveHint: destructive, openWorldHint: true },
    }));
    if (!isDeepStrictEqual(list, specs)) sample.error = "tools-or-schemas";
    else if (!isDeepStrictEqual(structured(replies.get(3)).structuredContent, { result: plans }))
      sample.error = "plans";
  } catch {
    sample.error = "contract";
  }
}

for (let round = rounds > 1 ? 0 : 1; round <= rounds; round++) {
  if (targets.size) {
    const deployments = [...targets];
    for (const [i, spec] of probes.entries()) {
      const first = (round + i) % deployments.length;
      for (const [target, base] of [...deployments.slice(first), ...deployments.slice(0, first)])
        await probe(target, base, spec, round);
    }
  }
  if (clients) {
    const sides = options.includes("--clients") ? ["production", "blood"] : ["production"];
    if (round % 2 === 0) sides.reverse();
    for (const check of [
      "cli_help",
      "cli_read_only",
      "cli_plans",
      "mcp_list",
      "mcp_read_only",
    ] as const) {
      for (const side of sides) runClient(side, check, round);
    }
  }
}
const failures = samples.filter((s) => s.error);
const groups = new Map<string, Sample[]>();
for (const row of samples) {
  if (!row.round) continue;
  const key = row.target + "/" + row.check;
  const bucket = groups.get(key) ?? [];
  bucket.push(row);
  groups.set(key, bucket);
}
const summary = [...groups].map(([check, group]) => {
  const times = group.flatMap((s) => (s.error ? [] : [s.ms])).sort((a, b) => a - b);
  const percentile = (p: number) => times[Math.ceil(times.length * p) - 1] ?? null;
  return {
    check,
    passed: times.length,
    failed: group.length - times.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
  };
});
console.log(
  JSON.stringify({
    at: new Date(),
    rounds,
    capabilities: Object.fromEntries([...capabilities].map(([k, v]) => [k, Object.fromEntries(v)])),
    summary,
    failures,
    samples,
  }),
);
if (failures.length) process.exitCode = 1;
