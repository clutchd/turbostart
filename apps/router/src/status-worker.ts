import type { KVNamespace, ScheduledController } from "@cloudflare/workers-types";
import * as Schema from "effect/Schema";

const HealthResponse = Schema.Struct({
  ok: Schema.Literal(true),
  service: Schema.Literal("turbostart-router"),
  domain: Schema.String,
  checkoutEnabled: Schema.Literal(true),
});

const AuthMeResponse = Schema.Struct({
  account: Schema.Null,
  emailDeliveryConfigured: Schema.Literal(true),
});

const AvailabilityResponse = Schema.Struct({
  handle: Schema.Literal("checkstatus"),
  available: Schema.Boolean,
});

type Env = { HISTORY: KVNamespace; DOMAIN: string };
export type Sample = { at: number; times: Record<string, number | null> };
type Incident = { service: string; start: number; end?: number };
interface ServiceCheck {
  readonly id: string;
  readonly name: string;
  readonly detail: string;
  readonly intervalMs?: number;
  readonly check: (signal: AbortSignal) => Promise<boolean>;
}
const minute = 60_000;
const day = 1440 * minute;
const bucket = 30 * minute;
const historyKey = "v1:samples";
const summaryKey = "v1:summary";

async function checkApp(origin: string, title: string, signal: AbortSignal) {
  const response = await fetch(origin, { redirect: "manual", signal });
  if (!response.ok) return false;
  const html = await response.text();
  const path = html.match(/<script\b[^>]*\bsrc="(\/assets\/[\w.-]+\.js)"/)?.[1];
  if (!html.includes("<title>" + title) || !path) return false;
  const asset = await fetch(origin + path, { method: "HEAD", redirect: "manual", signal });
  return asset.ok && !!asset.headers.get("content-type")?.includes("javascript");
}

async function getJson<S extends Schema.Constraint>(
  url: string,
  signal: AbortSignal,
  schema: S,
): Promise<S["Type"] | null> {
  const response = await fetch(url, { signal, redirect: "manual" });
  if (!response.ok) throw new Error("Unsuccessful health check");
  const data = await response.json();
  return Schema.is(schema)(data) ? data : null;
}

function services(domain: string): readonly ServiceCheck[] {
  const api = `https://api.${domain}/api`;
  return [
    {
      id: "website",
      name: "Website",
      detail: "The TurboStart home page and its application bundle load.",
      check: (signal: AbortSignal) => checkApp(`https://${domain}`, "turbostart", signal),
    },
    {
      id: "api",
      name: "Hosting API",
      detail: "The production router responds and reports that checkout is enabled.",
      async check(signal: AbortSignal) {
        const data = await getJson(api + "/health", signal, HealthResponse);
        return data?.domain === domain;
      },
    },
    {
      id: "signin",
      name: "Sign-in",
      detail: "Session lookup responds and email delivery is configured.",
      async check(signal: AbortSignal) {
        return (await getJson(api + "/auth/me", signal, AuthMeResponse)) !== null;
      },
    },
    {
      id: "addresses",
      name: "Server addresses",
      detail: "Address lookup reads the routing table and account database.",
      async check(signal: AbortSignal) {
        return (
          (await getJson(
            api + "/public/availability?handle=checkstatus",
            signal,
            AvailabilityResponse,
          )) !== null
        );
      },
    },
    {
      id: "workspace",
      name: "Hosted workspace",
      detail:
        "The public Studio workspace wakes on demand and loads its T3 Code bundle every 30 minutes.",
      intervalMs: bucket,
      check: (signal: AbortSignal) => checkApp(`https://studio.${domain}`, "T3 Code", signal),
    },
  ];
}

export function shouldCheckService(
  samples: readonly Sample[],
  id: string,
  intervalMs: number | undefined,
  now: number,
) {
  if (!intervalMs) return true;
  for (let i = samples.length - 1; i >= 0; i--) {
    const sample = samples[i];
    if (!sample) continue;
    const ms = sample.times[id];
    if (ms === undefined) continue;
    // Retry on the next 5-minute tick while recovering from a failed check.
    if (ms === null) return true;
    return now - sample.at >= intervalMs - 30_000;
  }
  return true;
}

async function measure(check: (signal: AbortSignal) => Promise<boolean>) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 2000));
    const start = Date.now();
    try {
      if (await check(AbortSignal.timeout(10_000))) return Date.now() - start;
    } catch {
      // Network errors and invalid responses are failed checks. Never store response bodies.
    }
  }
  return null;
}

export function summarize(samples: Sample[], domain: string) {
  const checkedAt = samples.at(-1)!.at;
  const incidents: Incident[] = [];
  const components = services(domain).map(({ id, name, detail, intervalMs }) => {
    const bars: (boolean | null)[] = Array(48).fill(null);
    let checks = 0;
    let passed = 0;
    let incident: Incident | undefined;
    let latestMs: number | null = null;
    const recorded: Array<{ at: number; ok: boolean }> = [];
    for (const sample of samples) {
      const ms = sample.times[id];
      if (ms === undefined) continue;
      latestMs = ms;
      const ok = ms !== null;
      recorded.push({ at: sample.at, ok });
      checks++;
      if (!ok && !incident) {
        incident = { service: name, start: sample.at };
        incidents.push(incident);
      }
      if (ok) {
        passed++;
        if (incident) incident.end = sample.at;
        incident = undefined;
      }
      const index = 47 - Math.floor((checkedAt - sample.at) / bucket);
      if (index >= 0 && bars[index] !== false) bars[index] = ok;
    }
    if (intervalMs && recorded.length) {
      // Carry throttled probes across jitter-shifted empty bars without masking real missed intervals.
      let cursor = 0;
      for (let i = 0; i < bars.length; i++) {
        if (bars[i] !== null) continue;
        const barEnd = checkedAt - (47 - i) * bucket;
        while (cursor + 1 < recorded.length && recorded[cursor + 1]!.at <= barEnd) cursor++;
        const prev = recorded[cursor]!;
        if (prev.at <= barEnd && barEnd - prev.at <= intervalMs + 5 * minute) {
          bars[i] = prev.ok;
        }
      }
    }
    return { name, detail, ms: latestMs, checks, passed, bars };
  });
  return {
    checkedAt,
    since: samples[0]!.at,
    components,
    incidents: incidents.sort((a, b) => b.start - a.start).slice(0, 10),
  };
}

export default {
  async scheduled(_event: ScheduledController, { HISTORY, DOMAIN }: Env) {
    const previous = await HISTORY.get<Sample[]>(historyKey, "json");
    const at = Date.now();
    const samples = (previous ?? []).filter((item) => item.at > at - 30 * day);
    const due = services(DOMAIN).filter(({ id, intervalMs }) =>
      shouldCheckService(samples, id, intervalMs, at),
    );
    const results = await Promise.all(
      due.map(async ({ id, check }) => [id, await measure(check)] as const),
    );
    samples.push({ at, times: Object.fromEntries(results) });
    await HISTORY.put(historyKey, JSON.stringify(samples));
    await HISTORY.put(summaryKey, JSON.stringify(summarize(samples, DOMAIN)));
  },

  async fetch(request: Request, { HISTORY }: Env) {
    if (new URL(request.url).pathname !== "/api/status")
      return new Response("Not found", { status: 404 });
    if (request.method !== "GET")
      return new Response(null, { status: 405, headers: { Allow: "GET" } });
    const data = await HISTORY.get<ReturnType<typeof summarize>>(summaryKey, "json");
    if (!data) return Response.json({ status: "pending" }, { status: 503 });
    const down = data.components.filter((component) => component.ms === null).length;
    const status =
      Date.now() - data.checkedAt > 15 * minute
        ? "stale"
        : down === 0
          ? "operational"
          : down === data.components.length
            ? "outage"
            : "partial";
    return Response.json(
      { status, ...data },
      { headers: { "cache-control": "public, max-age=30" } },
    );
  },
};
