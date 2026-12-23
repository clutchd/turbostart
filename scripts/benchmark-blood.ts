import { Schema } from "effect";

const decodeHealth = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      ok: Schema.Literal(true),
      revision: Schema.String,
    }),
  ),
);
const decodeAvailable = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      available: Schema.Literal(true),
      handle: Schema.Literal("acme"),
    }),
  ),
);

// A small, interleaved public read test. No cookies, credentials or cache busting.
type Deployment = "production" | "native" | "edge";
const deployments: Deployment[] = ["native", "edge"];
if (process.argv.includes("--with-production")) deployments.unshift("production");
const probes = ["health", "homepage", "availability"] as const;
type Probe = (typeof probes)[number];
const previews = {
  native: "https://ts-blood-preview-b7t4l.sprites.app",
  edge: "https://turbostart-blood-preview.clutchd.workers.dev",
};
const paths = {
  health: "/api/health",
  homepage: "/",
  availability: "/api/public/availability?handle=acme",
};
const results: {
  deployment: Deployment;
  probe: Probe;
  round: number;
  ms: number;
  colo: string | null;
}[] = [];
const revisions = new Map<Deployment, string>();

async function run(deployment: Deployment, probe: Probe, round: number) {
  const host =
    deployment === "production"
      ? probe === "homepage"
        ? "https://turbostart.dev"
        : "https://api.turbostart.dev"
      : previews[deployment];
  const start = performance.now();
  const response = await fetch(host + paths[probe], {
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.text();
  const ms = performance.now() - start;
  if (response.status !== 200) throw new Error(`${deployment} ${probe} HTTP ${response.status}`);
  if (probe === "homepage") {
    const expected =
      deployment === "production"
        ? body.includes("/assets/")
        : body.includes("Managed T3 Code") && !/<script\b/i.test(body);
    if (!body.includes('<div id="root">') || !expected) throw new Error("Unexpected web build");
  } else if (probe === "availability") {
    decodeAvailable(body);
    if (deployment === "edge" && response.headers.get("x-blood-source") !== "index")
      throw new Error("Preview fell back to the native server");
  } else {
    const { revision } = decodeHealth(body);
    if (revisions.has(deployment) && revisions.get(deployment) !== revision)
      throw new Error("Deployment changed during run");
    revisions.set(deployment, revision);
  }
  results.push({
    deployment,
    probe,
    round,
    ms,
    colo: response.headers.get("cf-ray")?.split("-")[1] ?? null,
  });
}

const rounds = 21;
for (let round = 0; round <= rounds; round++) {
  for (const [index, probe] of probes.entries()) {
    const first = (round + index) % deployments.length;
    for (const deployment of [...deployments.slice(first), ...deployments.slice(0, first)]) {
      const started = performance.now();
      try {
        await run(deployment, probe, round);
      } catch (error) {
        console.log(
          JSON.stringify({
            at: new Date(),
            incomplete: true,
            failure: { deployment, probe, round, ms: performance.now() - started },
            revisions: Object.fromEntries(revisions),
            results,
          }),
        );
        throw error;
      }
    }
  }
  await Bun.sleep(250);
}

const summary = probes.flatMap((probe) =>
  deployments.map((deployment) => {
    const times = results
      .flatMap((r) =>
        r.probe === probe && r.deployment === deployment && r.round > 0 ? [r.ms] : [],
      )
      .sort((a, b) => a - b);
    const percentile = (p: number) => Number(times[Math.ceil(times.length * p) - 1]?.toFixed(2));
    return { probe, deployment, n: times.length, p50: percentile(0.5), p95: percentile(0.95) };
  }),
);
console.log(
  JSON.stringify({ at: new Date(), revisions: Object.fromEntries(revisions), summary, results }),
);
