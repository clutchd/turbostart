import { Database, type SQLQueryBindings } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type {
  Ai,
  AiModels,
  D1Database,
  D1PreparedStatement,
  D1Result,
} from "@cloudflare/workers-types";
import { initialAssistant } from "@turbostart/core";
import { Schema } from "effect";
import worker, { assistantApi, dailyChecks } from "./worker.ts";

type AssistantEnv = Parameters<typeof assistantApi>[1];

type AssistantRequestBody =
  | { readonly revision?: string | null; readonly state?: typeof initialAssistant }
  | { readonly note: string };

const RevisionResponse = Schema.Struct({
  revision: Schema.String,
});

function d1Result<T>(results: T[], changes: number): D1Result<T> {
  return {
    success: true,
    results,
    meta: {
      duration: 0,
      size_after: 0,
      rows_read: results.length,
      rows_written: changes,
      last_row_id: 0,
      changed_db: changes > 0,
      changes,
    },
  };
}

const origin = "https://canary.example.test";
function harness() {
  const sqlite = new Database(":memory:");
  sqlite.exec(
    readFileSync(new URL("../../assistant-migrations/0001_checks.sql", import.meta.url), "utf8"),
  );
  const dbStub: Pick<D1Database, "prepare"> = {
    prepare(sql: string) {
      const bind = (...args: SQLQueryBindings[]): D1PreparedStatement => {
        const statement = {
          first: async <T>() => sqlite.query<T, SQLQueryBindings[]>(sql).get(...args),
          all: async <T>() => d1Result(sqlite.query<T, SQLQueryBindings[]>(sql).all(...args), 0),
          run: async <T>() => d1Result<T>([], sqlite.query(sql).run(...args).changes),
          bind,
        };
        // SAFETY: assistant worker tests only invoke bind/first/all/run on D1PreparedStatement.
        return statement as D1PreparedStatement;
      };
      return bind();
    },
  };
  type TextModel = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
  const aiStub = {
    async run(
      _model: TextModel,
      _inputs: AiModels[TextModel]["inputs"],
    ): Promise<AiModels[TextModel]["postProcessedOutputs"]> {
      return { response: '["Fresh milk"]' };
    },
  };
  const envStub: Partial<AssistantEnv> = {
    // SAFETY: assistant worker tests only invoke prepare on the CHECKS D1Database binding.
    CHECKS: dbStub as D1Database,
    ASSISTANT_ORIGIN: origin,
    // SAFETY: assistant worker tests only invoke run on the AI binding.
    AI: aiStub as Ai,
  };
  // SAFETY: assistant worker tests only exercise CHECKS, ASSISTANT_ORIGIN, and AI bindings.
  const env = envStub as AssistantEnv;
  function request(method: string, body?: AssistantRequestBody, source = origin, route = "state") {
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
  const { revision } = Schema.decodeUnknownSync(RevisionResponse)(await first.json());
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
