import { Database, type SQLQueryBindings } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { initialAssistant } from "@turbostart/core";
import worker, { assistantApi, dailyChecks } from "./worker.ts";

const origin = "https://canary.example.test";
function harness() {
  const sqlite = new Database(":memory:");
  sqlite.exec(
    readFileSync(new URL("../../assistant-migrations/0001_checks.sql", import.meta.url), "utf8"),
  );
  const db = {
    prepare(sql: string) {
      const stmt = sqlite.query(sql);
      const bind = (...args: SQLQueryBindings[]) => ({
        first: async () => stmt.get(...args),
        all: async () => ({ results: stmt.all(...args) }),
        run: async () => ({ meta: { changes: stmt.run(...args).changes } }),
      });
      return { ...bind(), bind };
    },
  };
  const env = {
    CHECKS: db,
    ASSISTANT_ORIGIN: origin,
    AI: { run: async () => ({ response: '["Fresh milk"]' }) },
  } as unknown as Parameters<typeof assistantApi>[1];
  function request(method: string, body?: unknown, source = origin, route = "state") {
    const data = JSON.stringify(body);
    return new Request(origin + "/assistant-api/" + route, {
      method,
      body: data,
      headers: {
        origin: source,
        "content-type": "application/json",
      },
    });
  }
  return { env, request };
}
test("assistant requires a verified Access identity and rejects cross-site writes", async () => {
  const { env, request } = harness();
  expect((await worker.fetch(request("GET"), env)).status).toBe(401);
  expect(
    (await assistantApi(request("PUT", {}, "https://other.example.test"), env, "alice")).status,
  ).toBe(403);
});
test("daily check, account isolation, stale writes and erasing the synced copy", async () => {
  const { env, request } = harness();
  const state = {
    ...initialAssistant,
    items: [{ name: "Milk", bought: 1, every: 7 }],
    daily: { time: "09:00", zone: "UTC" },
  };
  const store = (revision: string | null) =>
    assistantApi(request("PUT", { revision, state }), env, "alice");
  const read = async (who: string) => (await assistantApi(request("GET"), env, who)).json();
  const first = await store(null);
  const body = await first.json();
  if (!body || typeof body !== "object" || !("revision" in body))
    throw new Error("Missing revision");
  const { revision } = body;
  expect(revision).toBeString();
  expect((await store(null)).status).toBe(409);
  expect((await store("wrong-revision")).status).toBe(409);
  expect(await read("other")).toMatchObject({ state: null });
  await dailyChecks(env.CHECKS, Date.parse("2026-12-12T08:59Z"));
  expect(await read("alice")).toMatchObject({ report: null });
  await dailyChecks(env.CHECKS, Date.parse("2026-12-12T09:00Z"));
  expect(await read("alice")).toMatchObject({ report: { due: ["Milk"] } });
  expect((await assistantApi(request("DELETE", { revision }), env, "other")).status).toBe(409);
  expect((await assistantApi(request("DELETE", { revision }), env, "alice")).status).toBe(200);
  expect(await read("alice")).toMatchObject({ state: null });
});
test("suggestions are bounded per identity and never change the list", async () => {
  const { env, request } = harness();
  const sort = async (account: string) =>
    assistantApi(request("POST", { note: "milk" }, origin, "suggest"), env, account);
  for (let n = 0; n < 30; n++) expect((await sort("alice")).status).toBe(200);
  expect((await sort("alice")).status).toBe(429);
  expect(await (await sort("bob")).json()).toEqual({ items: ["Fresh milk"] });
  expect(await (await assistantApi(request("GET"), env, "alice")).json()).toMatchObject({
    state: null,
  });
});
