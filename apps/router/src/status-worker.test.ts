import { expect, test } from "bun:test";
import { summarize } from "./status-worker.ts";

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
