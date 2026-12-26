import { expect, test } from "bun:test";
import { type InventorySprite, readSpriteInventory, readSpriteUsage } from "@turbostart/core";
import { auditUsage } from "./usage.ts";

const now = new Date("2026-12-12T12:00:00Z");
const studio: InventorySprite = {
  name: "ts-studio",
  status: "suspended",
  config: { auto_idle: "suspend", idle_timeout_ms: 60_000 },
};
const server: InventorySprite = {
  name: "ts-clutchd",
  status: "suspended",
  config: { auto_idle: "suspend", idle_timeout_ms: 60_000, max_cpus: 4, max_ram_gb: 4 },
};

test("treats a sleeping demo as healthy, accounts for deleted VMs and flags runaway compute", () => {
  const registered = [{ name: server.name, kind: "nonbillable", tier: "starter" }] as const;
  const costs = new Map([
    [studio.name, { costUsd: 0.084 }],
    [server.name, { costUsd: 0.003 }],
    ["removed", { costUsd: 0.004 }],
  ]);
  expect(auditUsage(now, [studio, server], registered, costs, costs)).toMatchObject({
    running: 0,
    total: 2,
    alerts: [],
    cost24hUsd: 0.09,
  });
  for (const sleepingStatus of ["warm", "warm_stopped"]) {
    expect(
      auditUsage(now, [{ ...studio, status: sleepingStatus }, server], registered, costs, costs)
        .alerts,
    ).toEqual([]);
  }
  const stuck = {
    ...server,
    status: "running",
    last_start: { at_ms: now.getTime() - 7 * 3600_000 },
    config: { ...server.config, auto_idle: false },
  };
  const alwaysOnDemo: InventorySprite = {
    ...studio,
    status: "running",
    last_start: { at_ms: now.getTime() - 8 * 3600_000 },
    config: { auto_idle: false },
  };
  const report = auditUsage(
    now,
    [alwaysOnDemo, stuck, { ...server, name: "ts-orphan" }],
    registered,
    new Map([
      [studio.name, { costUsd: 0.85 }],
      [server.name, { costUsd: 0.35 }],
    ]),
    costs,
  );
  expect(report.alerts.join("\n")).toContain("ts-studio: demo cost exceeded");
  expect(report.alerts.join("\n")).toContain("ts-studio: idle suspension");
  expect(report.alerts.join("\n")).toContain("no registration");
  expect(report.alerts.join("\n")).toContain("ts-clutchd: idle suspension");
  expect(report.alerts.join("\n")).toContain("ts-clutchd: continuously running");
  expect(report.alerts.join("\n")).toContain("daily budget");
});

test("uses organization GETs only, follows pagination and fails closed on missing data", async () => {
  const original = globalThis.fetch;
  const requests: string[] = [];
  const stubFetch: typeof fetch = Object.assign(
    async (input: string | Request | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      requests.push([init?.method ?? "GET", url.pathname + url.search].join(" "));
      if (url.pathname === "/v1/usage")
        return Response.json({
          partial: true,
          usage: [
            {
              sprite_ref: "team/ts-studio",
              cpu_time_sec: 3600,
              reserved_memory_byte_sec: 0,
              storage_write_requests: 2000,
              hot_storage_byte_sec: 0,
              storage_byte_sec: 0,
            },
          ],
        });
      if (requests.length === 1)
        return Response.json({
          data: [studio],
          pagination: { next_page_token: "page/2" },
          has_more: true,
        });
      if (requests.length === 2) return Response.json({ sprites: [server] });
      return Response.json({ data: [], has_more: true });
    },
    { preconnect: original.preconnect },
  );
  globalThis.fetch = stubFetch;
  try {
    expect(await readSpriteInventory("fixture")).toEqual([studio, server]);
    expect(requests).toEqual(["GET /v1/sprites", "GET /v1/sprites?page_token=page%2F2"]);
    const usage = await readSpriteUsage("fixture", new Date(now.getTime() - 3600_000), now);
    expect(usage.byName.get(studio.name)?.costUsd).toBeCloseTo(0.0485, 5);
    expect(usage.partial).toBe(true);
    await expect(readSpriteInventory("fixture")).rejects.toThrow("Incomplete Sprites inventory");
  } finally {
    globalThis.fetch = original;
  }
});
