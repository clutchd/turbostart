import { expect, test } from "bun:test";
import type { Ai, AiModels } from "@cloudflare/workers-types";
import { initialAssistant } from "@turbostart/core";
import { Schema } from "effect";
import { testDatabase } from "../test-database.ts";
import worker, { assistantApi, dailyChecks } from "./worker.ts";

type AssistantEnv = Parameters<typeof assistantApi>[1];

type AssistantRequestBody =
  | { readonly revision?: string | null; readonly state?: typeof initialAssistant }
  | { readonly note: string };

const RevisionResponse = Schema.Struct({
  revision: Schema.String,
});

const origin = "https://canary.example.test";
function harness() {
  const { binding } = testDatabase("assistant");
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
    CHECKS: binding,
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
