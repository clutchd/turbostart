// Bun --no-env-file scripts/blood-journey.ts --origin=http://127.0.0.1:18649 | --hosted
// Each target gets an empty, isolated sandbox. No real vendor or machine is contacted.
import * as S from "effect/Schema";

const local = "http://127.0.0.1:18649";
const edge = "https://turbostart-blood-preview.clutchd.workers.dev";
const native = "https://ts-blood-preview-b7t4l.sprites.app";
const email = "owner@example.invalid";
const ok = S.Struct({ ok: S.Literal(true) });
const denied = S.Struct({ error: S.NonEmptyString });
const uuid = S.String.check(S.isUUID());
const dashboard = S.Struct({
  account: S.Struct({ email: S.Literal(email) }),
  teams: S.Array(
    S.Struct({
      slug: S.NonEmptyString,
      servers: S.Array(S.Struct({ handle: S.String, status: S.String })),
    }),
  ),
});
const sessionCookie = "__Host-turbostart_session_preview";
const sandboxCookie = "__Host-turbostart_sandbox_preview";
const elapsed = (from: number) => Math.round((performance.now() - from) * 100) / 100;
type Check = { check: string; status: number | null; ms: number; passed: boolean };
type Options = {
  data?: S.Json;
  method?: "DELETE";
  status?: number;
  bearer?: string;
};

async function journey(origin: typeof edge | typeof native | typeof local) {
  const checks: Check[] = [];
  const cookies = new Map<string, string>();
  const start = performance.now();
  const name = origin === local ? "local" : origin === edge ? "edge" : "native";
  let failure = "transport";
  let code = "";
  let revokePath = "";
  let readyMs: number | null = null;
  function verify(condition: boolean, reason: string): asserts condition {
    if (!condition) {
      failure = reason;
      const last = checks.at(-1);
      if (last) last.passed = false;
      throw Error(reason);
    }
  }

  async function api<A>(
    check: string,
    path: string,
    schema: S.ConstraintDecoder<A>,
    options: Options = {},
  ) {
    const method = options.method ?? (options.data ? "POST" : "GET");
    const headers = new Headers();
    if (method !== "GET") headers.set("origin", origin);
    if (options.data) headers.set("content-type", "application/json");
    if (options.bearer) headers.set("authorization", "Bearer " + options.bearer);
    else if (cookies.size)
      headers.set("cookie", [...cookies.entries()].map(([k, v]) => k + "=" + v).join("; "));
    const sample: Check = { check, status: null, ms: 0, passed: false };
    checks.push(sample);
    const from = performance.now();
    failure = "transport";
    try {
      const response = await fetch(origin + "/api/" + path, {
        headers,
        method,
        body: options.data ? JSON.stringify(options.data) : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
        cache: "no-store",
      });
      sample.status = response.status;
      const body = await response.text();
      sample.ms = elapsed(from);
      verify(response.status === (options.status ?? 200), "unexpected status");
      verify(
        response.headers.get("x-turbostart-sandbox") === "simulated",
        "missing sandbox marker",
      );
      if (!options.bearer)
        for (const raw of response.headers.getSetCookie()) {
          const [key, value] = raw.split(";", 1)[0]!.split("=");
          if (key === sessionCookie || key === sandboxCookie) {
            if (value) {
              verify(/^[a-f0-9]{64}$/.test(value), "invalid preview cookie");
              cookies.set(key, value);
            } else cookies.delete(key);
          }
        }
      if (check === "request-code") code = response.headers.get("x-turbostart-preview-code") ?? "";
      failure = "unexpected response";
      const result = S.decodeUnknownSync(S.fromJsonString(schema))(body);
      sample.passed = true;
      return result;
    } finally {
      if (sample.ms === 0) sample.ms = elapsed(from);
    }
  }

  const handle = "trial" + crypto.randomUUID().slice(0, 8);
  let error: string | null = null;
  try {
    await api("sandbox", "health", S.Struct({ ok: S.Literal(true), stage: S.Literal("preview") }));
    await api("request-code", "auth/request-code", ok, { data: { email } });
    verify(/^\d{6}$/.test(code) && cookies.has(sandboxCookie), "missing simulated challenge");
    await api("wrong-code", "auth/verify-code", denied, {
      data: { email, code: code === "000000" ? "111111" : "000000" },
      status: 401,
    });
    verify(!cookies.has(sessionCookie), "unexpected session");
    await api("verify-code", "auth/verify-code", ok, { data: { email, code } });
    verify(cookies.has(sessionCookie), "missing session");
    const first = await api("dashboard", "dashboard", dashboard);
    verify(
      first.teams.length === 1 && first.teams[0]?.servers.length === 0,
      "expected a clean workspace",
    );
    const slug = "team" + crypto.randomUUID().slice(0, 8);
    await api(
      "create-team",
      "teams",
      S.Struct({ team: S.Struct({ slug: S.Literal(slug), role: S.Literal("owner") }) }),
      { data: { name: "Preview team", slug }, status: 201 },
    );
    await api("operator-denied", "operator/overview", denied, { status: 404 });
    const credentials = "teams/" + slug + "/credentials";
    const keySummary = S.Struct({ version: S.Number, names: S.Array(S.String) });
    const secretName = "DEMO_API_KEY";
    const saved = await api("synthetic-credential", credentials, keySummary, {
      data: {
        action: "save",
        version: 0,
        name: secretName,
        value: "demo-key-not-a-secret",
      },
    });
    verify(saved.names[0] === secretName && saved.version === 1, "credential was not stored");
    await api("stale-version", credentials, denied, {
      status: 409,
      data: { action: "remove", version: 0, name: secretName },
    });
    const removed = await api("remove-credential", credentials, keySummary, {
      data: { action: "remove", version: 1, name: secretName },
    });
    verify(!removed.names.length && removed.version === 2, "credential was not removed");
    const keys = "teams/" + slug + "/keys";
    const key = await api(
      "create-key",
      keys,
      S.Struct({ id: uuid, token: S.String.check(S.isPattern(/^ts_agent_[0-9a-f]{64}$/)) }),
      { data: { name: "Preview read", days: 1, scopes: ["read"] }, status: 201 },
    );
    revokePath = keys + "/" + key.id;
    const scoped = await api("agent-dashboard", "dashboard", dashboard, { bearer: key.token });
    verify(scoped.teams.length === 1 && scoped.teams[0]?.slug === slug, "agent workspace scope");
    await api("revoke-key", revokePath, ok, { method: "DELETE" });
    revokePath = "";
    await api("revoked-key", "dashboard", denied, { bearer: key.token, status: 401 });

    const availability = "public/availability?handle=" + handle;
    await api("available", availability, S.Struct({ available: S.Literal(true) }));
    const signup = await api(
      "signup",
      "public/signup",
      S.Struct({ mode: S.Literal("checkout"), onboardingId: uuid, checkoutUrl: S.NonEmptyString }),
      { data: { email, handle, machineTier: "starter" }, status: 201 },
    );
    const checkout = new URL(signup.checkoutUrl, origin);
    const sessionId = checkout.searchParams.get("session_id");
    // Validate the simulated return value. Never follow a checkout or pairing URL.
    verify(
      (checkout.origin === edge || checkout.origin === origin) &&
        checkout.pathname === "/dashboard" &&
        checkout.searchParams.get("checkout") === "success" &&
        sessionId !== null &&
        /^cs_test_[a-zA-Z0-9_-]+$/.test(sessionId),
      "unexpected checkout destination",
    );
    const provisionStart = performance.now();
    const paid = await api(
      "simulated-checkout",
      "billing/checkout-complete",
      S.Struct({
        ok: S.Literal(true),
        count: S.Literal(1),
        handles: S.Array(S.String),
        setup: S.Struct({ id: uuid, token: S.NonEmptyString }),
      }),
      { data: { sessionId } },
    );
    verify(
      paid.setup.id === signup.onboardingId && paid.handles[0] === handle,
      "checkout mismatch",
    );
    const setup =
      "public/onboarding/" + paid.setup.id + "?token=" + encodeURIComponent(paid.setup.token);
    const poll = S.Struct({
      session: S.Struct({
        handle: S.Literal(handle),
        status: S.String,
        pairing: S.NullOr(S.Struct({ pairUrl: S.NonEmptyString })),
      }),
    });
    while (true) {
      const { session } = await api("provision", setup, poll);
      if (session.status === "ready") {
        verify(
          session.pairing !== null &&
            new URL(session.pairing.pairUrl).hostname.endsWith(".invalid"),
          "expected preview pairing",
        );
        readyMs = elapsed(provisionStart);
        break;
      }
      verify(
        ["creating_sprite", "bootstrapping", "starting_t3"].includes(session.status),
        "provisioning failed",
      );
      verify(elapsed(provisionStart) < 20_000, "provisioning timed out");
      await Bun.sleep(400);
    }
    await api("taken", availability, S.Struct({ available: S.Literal(false) }));
    const final = await api("server-dashboard", "dashboard", dashboard);
    const servers = final.teams.flatMap((t) => t.servers);
    verify(
      servers.length === 1 && servers[0]?.handle === handle && servers[0].status === "running",
      "missing running server",
    );
    const session = cookies.get(sessionCookie);
    verify(session !== undefined, "lost session before logout");
    await api("logout", "auth/logout", ok, { data: {} });
    verify(!cookies.has(sessionCookie), "session cookie not cleared");
    // A stale client retaining the old cookie must lose access too.
    cookies.set(sessionCookie, session);
    await api("signed-out", "dashboard", denied, { status: 401 });
    cookies.delete(sessionCookie);
  } catch {
    error = failure;
    const last = checks.at(-1);
    if (last) last.passed = false;
    if (revokePath)
      await api("cleanup-key", revokePath, ok, { method: "DELETE" }).catch(() => undefined);
    if (cookies.has(sessionCookie))
      await api("cleanup-session", "auth/logout", ok, { data: {} }).catch(() => undefined);
  }
  return {
    target: name,
    simulated: true,
    passed: !error,
    elapsedMs: elapsed(start),
    readyMs,
    error,
    checks,
  };
}

const args = process.argv.slice(2);
const origins =
  args[0] === "--hosted"
    ? ([edge, native] as const)
    : args[0] === "--origin=" + local
      ? ([local] as const)
      : ([] as const);
if (args.length !== 1 || !origins.length) {
  console.error("Specify --origin=http://127.0.0.1:18649 or --hosted");
  process.exit(2);
}
const results = [];
for (const origin of origins) results.push(await journey(origin));
console.log(JSON.stringify({ results }, null, 2));
if (results.some((r) => !r.passed)) process.exitCode = 1;
