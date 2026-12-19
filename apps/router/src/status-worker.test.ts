import { expect, test } from "bun:test";
import { type Sample, shouldCheckService, summarize } from "./status-worker.ts";

test("the status report keeps failed intervals, recoveries and gaps distinct", () => {
  const minute = 60_000;
  const data = summarize(
    [
      { at: 0, times: { website: null, api: 120 } },
      { at: minute * 5, times: { website: null, api: 112 } },
      { at: minute * 10, times: { website: 42, api: 94 } },
      { at: minute * 70, times: { website: 44, api: null } },
    ],
    "turbostart.dev",
  );
  expect(data.incidents).toEqual([
    { service: "Hosting API", start: minute * 70 },
    { service: "Website", start: 0, end: minute * 10 },
  ]);
  const website = data.components.find((component) => component.name === "Website");
  expect(website).toMatchObject({ ms: 44, checks: 4, passed: 2 });
  expect(website?.bars.slice(-3)).toEqual([false, null, true]);
});

test("throttled workspace probes stay operational between 30-minute ticks and retry immediately when down", () => {
  const minute = 60_000;
  const interval = 30 * minute;
  const samples: Sample[] = [
    { at: 0, times: { website: 40, workspace: 2450 } },
    { at: 5 * minute, times: { website: 38 } },
    { at: 25 * minute, times: { website: 41 } },
  ];
  expect(shouldCheckService(samples, "workspace", interval, 25 * minute)).toBe(false);
  expect(shouldCheckService(samples, "workspace", interval, 30 * minute)).toBe(true);

  const mid = summarize(samples, "turbostart.dev");
  const workspace = mid.components.find((component) => component.name === "Hosted workspace");
  expect(workspace).toMatchObject({ ms: 2450, checks: 1, passed: 1 });
  expect(workspace?.bars.at(-1)).toBe(true);

  // If workspace stops reporting beyond its interval + grace, mark it unavailable.
  const stale = summarize(
    [...samples, { at: 50 * minute, times: { website: 39 } }],
    "turbostart.dev",
  );
  expect(stale.components.find((c) => c.name === "Hosted workspace")?.ms).toBeNull();

  // Failed checks retry on the very next 5-minute tick rather than waiting 30 minutes.
  const failed: Sample[] = [
    ...samples,
    { at: 30 * minute, times: { website: 40, workspace: null } },
  ];
  expect(shouldCheckService(failed, "workspace", interval, 35 * minute)).toBe(true);
});
