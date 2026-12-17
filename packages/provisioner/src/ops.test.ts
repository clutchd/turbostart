import { expect, test } from "bun:test";
import { instances, organizations } from "@turbostart/core/schema";
import { eq } from "drizzle-orm";
import { remoteDatabase } from "./ops.ts";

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
