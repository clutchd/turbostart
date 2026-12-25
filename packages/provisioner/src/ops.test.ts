import { expect, test } from "bun:test";
import { instances, organizations } from "@turbostart/core/schema";
import { eq } from "drizzle-orm";
import * as Schema from "effect/Schema";
import { deprovisionHandle, remoteDatabase } from "./ops.ts";

const D1RawBody = Schema.Struct({ sql: Schema.String });

test("D1 HTTP keeps joined IDs distinct and separates missing rows from failed queries", async () => {
  const original = globalThis.fetch;
  const results = [
    { success: true, results: { columns: ["id", "id"], rows: [["server", "team"]] } },
    { success: true, results: { columns: ["id", "id"], rows: [] } },
    { success: false },
  ];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input.toString(), init);
      if (request.method === "GET")
        return Response.json({
          result: [{ name: "turbostart-control-plane-staging", uuid: "local" }],
        });
      expect(new URL(request.url).pathname).toEndWith("/d1/database/local/raw");
      expect(await request.json()).toMatchObject({ params: ["test-handle"] });
      return Response.json({ success: true, result: [results.shift()] });
    },
    { preconnect: original.preconnect },
  );
  try {
    const db = await remoteDatabase({
      accountId: "fixture",
      apiToken: "fixture",
      stage: "staging",
      apiBaseUrl: "https://example.invalid",
    });
    const lookup = db
      .select({ server: instances.id, team: organizations.id })
      .from(instances)
      .innerJoin(organizations, eq(organizations.id, instances.orgId))
      .where(eq(instances.handle, "test-handle"));
    expect(await lookup.get()).toEqual({ server: "server", team: "team" });
    expect(await lookup.get()).toBeUndefined();
    await expect(lookup.get()).rejects.toThrow();
  } finally {
    globalThis.fetch = original;
  }
});

test("remoteDatabase coalesces concurrent D1 list lookups across stages and retries after failure", async () => {
  const original = globalThis.fetch;
  let listCalls = 0;
  let shouldFail = true;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input.toString(), init);
      if (request.method === "GET") {
        listCalls += 1;
        if (shouldFail) {
          shouldFail = false;
          return new Response("upstream error", { status: 502 });
        }
        return Response.json({
          result: [
            { name: "turbostart-control-plane", uuid: "d1-prod" },
            { name: "turbostart-control-plane-staging", uuid: "d1-staging" },
          ],
        });
      }
      return Response.json({ success: true, result: [{ success: true, results: { rows: [] } }] });
    },
    { preconnect: original.preconnect },
  );
  const baseEnv = {
    accountId: "fixture",
    apiToken: "fixture",
    apiBaseUrl: "https://example.invalid",
  };
  try {
    await expect(remoteDatabase({ ...baseEnv, stage: "prod" })).rejects.toThrow(
      "Cloudflare D1 list failed (502)",
    );
    await Promise.all([
      remoteDatabase({ ...baseEnv, stage: "prod" }),
      remoteDatabase({ ...baseEnv, stage: "staging" }),
    ]);
    expect(listCalls).toBe(2);
  } finally {
    globalThis.fetch = original;
  }
});

test("deprovisionHandle deletes sprites before parallelizing KV and D1 cleanup", async () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = {
    CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
    SPRITES2_API_TOKEN: process.env.SPRITES2_API_TOKEN,
    FLY_API_TOKEN: process.env.FLY_API_TOKEN,
  };
  process.env.CLOUDFLARE_ACCOUNT_ID = "fixture-account";
  process.env.CLOUDFLARE_API_TOKEN = "fixture-token";
  process.env.SPRITES2_API_TOKEN = "fixture-s2";
  delete process.env.FLY_API_TOKEN;

  let activeSpriteDeletes = 0;
  let maxConcurrentSpriteDeletes = 0;
  let activeCleanupWrites = 0;
  let maxConcurrentCleanupWrites = 0;
  let cleanupStartedWhileSpriteActive = false;

  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input.toString(), init);
      const url = new URL(request.url);
      if (url.hostname === "api.cloudflare.com" && url.pathname.endsWith("/d1/database")) {
        return Response.json({
          result: [{ name: "turbostart-control-plane-staging", uuid: "d1-staging" }],
        });
      }
      if (
        url.hostname === "api.cloudflare.com" &&
        url.pathname.endsWith("/d1/database/d1-staging/raw")
      ) {
        const body = Schema.decodeUnknownSync(D1RawBody)(await request.json());
        if (body.sql.toLowerCase().startsWith("select")) {
          return Response.json({
            success: true,
            result: [
              {
                success: true,
                results: {
                  columns: ["name"],
                  rows: [["ts-canary-bob-1111aaaa"], ["ts-pool-cafebabe"]],
                },
              },
            ],
          });
        }
        if (activeSpriteDeletes > 0) cleanupStartedWhileSpriteActive = true;
        activeCleanupWrites += 1;
        maxConcurrentCleanupWrites = Math.max(maxConcurrentCleanupWrites, activeCleanupWrites);
        await Bun.sleep(25);
        activeCleanupWrites -= 1;
        return Response.json({ success: true, result: [{ success: true }] });
      }
      if (
        url.hostname === "api.cloudflare.com" &&
        url.pathname.endsWith("/storage/kv/namespaces")
      ) {
        if (activeSpriteDeletes > 0) cleanupStartedWhileSpriteActive = true;
        activeCleanupWrites += 1;
        maxConcurrentCleanupWrites = Math.max(maxConcurrentCleanupWrites, activeCleanupWrites);
        await Bun.sleep(25);
        activeCleanupWrites -= 1;
        return Response.json({
          result: [{ id: "kv-staging", title: "turbostart-tenant-routes-staging" }],
        });
      }
      if (url.hostname === "api.cloudflare.com" && request.method === "DELETE") {
        return Response.json({ success: true });
      }
      if (url.hostname === "api.sprites.dev" && request.method === "DELETE") {
        activeSpriteDeletes += 1;
        maxConcurrentSpriteDeletes = Math.max(maxConcurrentSpriteDeletes, activeSpriteDeletes);
        await Bun.sleep(25);
        activeSpriteDeletes -= 1;
        return Response.json({ deleted: true });
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    },
    { preconnect: originalFetch.preconnect },
  );

  try {
    await deprovisionHandle({ handle: "bob", stage: "canary" });
    expect(cleanupStartedWhileSpriteActive).toBe(false);
    expect(maxConcurrentSpriteDeletes).toBe(3);
    expect(maxConcurrentCleanupWrites).toBeGreaterThanOrEqual(5);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
