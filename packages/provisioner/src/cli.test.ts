import { describe, expect, test } from "bun:test";
import * as Schema from "effect/Schema";
import { runCli } from "./cli.ts";
import { deprovisionHandle } from "./ops.ts";

const D1RawRequest = Schema.Struct({ sql: Schema.String });

const withBlockedFetch = async (fn: () => Promise<void>) => {
  const originalFetch = globalThis.fetch;
  const originalEnv = {
    CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
    TURBOSTART_API_URL: process.env.TURBOSTART_API_URL,
    ROUTER_ADMIN_TOKEN: process.env.ROUTER_ADMIN_TOKEN,
    SPRITES2_API_TOKEN: process.env.SPRITES2_API_TOKEN,
    FLY_API_TOKEN: process.env.FLY_API_TOKEN,
  };
  let fetchCalls = 0;

  process.env.CLOUDFLARE_ACCOUNT_ID = "fixture-account";
  process.env.CLOUDFLARE_API_TOKEN = "fixture-token";
  process.env.TURBOSTART_API_URL = "https://api.example.invalid";
  process.env.ROUTER_ADMIN_TOKEN = "fixture-admin";
  process.env.SPRITES2_API_TOKEN = "fixture-s2";
  process.env.FLY_API_TOKEN = "fixture-fly";

  globalThis.fetch = Object.assign(
    async () => {
      fetchCalls += 1;
      throw new Error("Unexpected external network call");
    },
    { preconnect: originalFetch.preconnect },
  );

  try {
    await fn();
    expect(fetchCalls).toBe(0);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

describe("turbostart CLI guardrails", () => {
  test("rejects --dry-run on unsupported commands before making external calls", async () => {
    await withBlockedFetch(async () => {
      const unsupported: ReadonlyArray<ReadonlyArray<string>> = [
        ["deprovision", "--handle", "alice", "--stage", "prod", "--dry-run"],
        ["deprovision", "--handle", "alice", "--stage", "canary", "--dry-run"],
        ["pool", "warm", "--count", "1", "--dry-run"],
        ["pool", "status", "--dry-run"],
        ["harden-origin", "--handle", "alice", "--stage", "prod", "--dry-run"],
        ["usage", "--dry-run"],
        ["funnel", "--dry-run"],
        ["auth", "code", "--email", "a@example.com", "--dry-run"],
        ["db", "studio", "--dry-run"],
      ];

      for (const argv of unsupported) {
        const errors: string[] = [];
        const code = await runCli(argv, {
          stdout: () => {},
          stderr: (line) => errors.push(line),
        });
        expect(code).toBe(1);
        expect(errors.join("\n")).toContain("--dry-run is not supported");
      }
    });
  });

  test("requires an explicit --stage (canary or prod) for destructive commands", async () => {
    await withBlockedFetch(async () => {
      for (const command of ["deprovision", "harden-origin"] as const) {
        const missingErrors: string[] = [];
        const missingCode = await runCli([command, "--handle", "alice"], {
          stdout: () => {},
          stderr: (line) => missingErrors.push(line),
        });
        expect(missingCode).toBe(1);
        expect(missingErrors.join("\n")).toContain("explicit --stage <canary|prod>");

        const invalidErrors: string[] = [];
        const invalidCode = await runCli([command, "--handle", "alice", "--stage", "staging"], {
          stdout: () => {},
          stderr: (line) => invalidErrors.push(line),
        });
        expect(invalidCode).toBe(1);
        expect(invalidErrors.join("\n")).toContain('Invalid --stage "staging"');
      }
    });
  });

  test("provision refuses to create a Fly Sprite when router URL or admin token is missing", async () => {
    await withBlockedFetch(async () => {
      delete process.env.TURBOSTART_API_URL;
      await expect(
        runCli(["provision", "--handle", "alice", "--name", "Alice", "--email", "a@example.com"], {
          stdout: () => {},
          stderr: () => {},
        }),
      ).rejects.toThrow("TURBOSTART_API_URL");

      process.env.TURBOSTART_API_URL = "https://api.example.invalid";
      process.env.ROUTER_ADMIN_TOKEN = "   ";
      await expect(
        runCli(["provision", "--handle", "alice", "--name", "Alice", "--email", "a@example.com"], {
          stdout: () => {},
          stderr: () => {},
        }),
      ).rejects.toThrow("ROUTER_ADMIN_TOKEN");

      delete process.env.TURBOSTART_API_URL;
      delete process.env.ROUTER_ADMIN_TOKEN;
      await expect(
        runCli(["teardown", "--handle", "alice"], {
          stdout: () => {},
          stderr: () => {},
        }),
      ).rejects.toThrow("TURBOSTART_API_URL");

      const dryRunCode = await runCli(
        [
          "provision",
          "--handle",
          "alice",
          "--name",
          "Alice",
          "--email",
          "a@example.com",
          "--dry-run",
          "--json",
        ],
        { stdout: () => {}, stderr: () => {} },
      );
      expect(dryRunCode).toBe(0);
    });

    // Verify RouterClientLive observes live process.env changes (not a stale ConfigProvider snapshot)
    // and that telemetry-only commands like health still proceed when router env is unset.
    const originalFetch = globalThis.fetch;
    const originalEnv = {
      TURBOSTART_API_URL: process.env.TURBOSTART_API_URL,
      ROUTER_ADMIN_TOKEN: process.env.ROUTER_ADMIN_TOKEN,
      FLY_API_TOKEN: process.env.FLY_API_TOKEN,
    };
    const seenUrls: Array<string> = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        seenUrls.push(String(input));
        return Response.json({ tornDown: true, handle: "alice", spriteName: "ts-alice-1234abcd" });
      },
      { preconnect: originalFetch.preconnect },
    );
    try {
      process.env.TURBOSTART_API_URL = "https://api.example.invalid";
      process.env.ROUTER_ADMIN_TOKEN = "fixture-admin";
      process.env.FLY_API_TOKEN = "fixture-fly";
      const code = await runCli(["teardown", "--handle", "alice"], {
        stdout: () => {},
        stderr: () => {},
      });
      expect(code).toBe(0);
      expect(seenUrls[0]).toBe("https://api.example.invalid/api/instances/alice/teardown");

      seenUrls.length = 0;
      delete process.env.TURBOSTART_API_URL;
      delete process.env.ROUTER_ADMIN_TOKEN;
      await expect(
        runCli(["health", "--handle", "alice"], { stdout: () => {}, stderr: () => {} }),
      ).rejects.not.toThrow("TURBOSTART_API_URL");
    } finally {
      globalThis.fetch = originalFetch;
      for (const [key, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe("deprovisionHandle stage isolation", () => {
  test("canary deprovision targets only canary sprites and never deletes prod sprite names", async () => {
    const originalFetch = globalThis.fetch;
    const originalEnv = {
      CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
      CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
      SPRITES2_API_TOKEN: process.env.SPRITES2_API_TOKEN,
      FLY_API_TOKEN: process.env.FLY_API_TOKEN,
    };
    const deletedSprites: string[] = [];

    process.env.CLOUDFLARE_ACCOUNT_ID = "fixture-account";
    process.env.CLOUDFLARE_API_TOKEN = "fixture-token";
    process.env.SPRITES2_API_TOKEN = "fixture-s2";
    delete process.env.FLY_API_TOKEN;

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
          const body = Schema.decodeUnknownSync(D1RawRequest)(await request.json());
          if (body.sql.toLowerCase().startsWith("select")) {
            return Response.json({
              success: true,
              result: [
                {
                  success: true,
                  results: {
                    columns: ["name"],
                    rows: [["ts-canary-alice-1234abcd"], ["ts-alice"], ["ts-pool-deadbeef"]],
                  },
                },
              ],
            });
          }
          return Response.json({ success: true, result: [{ success: true }] });
        }
        if (
          url.hostname === "api.cloudflare.com" &&
          url.pathname.endsWith("/storage/kv/namespaces")
        ) {
          return Response.json({
            result: [{ id: "kv-staging", title: "turbostart-tenant-routes-staging" }],
          });
        }
        if (url.hostname === "api.cloudflare.com" && request.method === "DELETE") {
          return Response.json({ success: true });
        }
        if (url.hostname === "api.sprites.dev" && request.method === "DELETE") {
          deletedSprites.push(decodeURIComponent(url.pathname.split("/").at(-1) ?? ""));
          return Response.json({ deleted: true });
        }
        throw new Error(`Unexpected request: ${request.method} ${request.url}`);
      },
      { preconnect: originalFetch.preconnect },
    );

    try {
      const report = await deprovisionHandle({ handle: "alice", stage: "canary" });
      expect(report.deletedSprites).toEqual([
        "ts-canary-alice",
        "ts-canary-alice-1234abcd",
        "ts-pool-deadbeef",
      ]);
      expect(deletedSprites).toEqual([
        "ts-canary-alice",
        "ts-canary-alice-1234abcd",
        "ts-pool-deadbeef",
      ]);
      expect(deletedSprites).not.toContain("ts-alice");
    } finally {
      globalThis.fetch = originalFetch;
      for (const [key, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("deprovisionHandle preserves KV and D1 records when sprite deletion fails or sprite tokens are missing", async () => {
    const originalFetch = globalThis.fetch;
    const originalEnv = {
      CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
      CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
      SPRITES2_API_TOKEN: process.env.SPRITES2_API_TOKEN,
      FLY_API_TOKEN: process.env.FLY_API_TOKEN,
    };
    let erasedKvOrDb = false;
    let mockRows: Array<Array<string | null>> = [["ts-canary-alice-1234abcd", "fly-sprite-v2"]];

    process.env.CLOUDFLARE_ACCOUNT_ID = "fixture-account";
    process.env.CLOUDFLARE_API_TOKEN = "fixture-token";
    delete process.env.SPRITES2_API_TOKEN;
    delete process.env.FLY_API_TOKEN;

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
          const body = Schema.decodeUnknownSync(D1RawRequest)(await request.json());
          if (body.sql.toLowerCase().startsWith("select")) {
            return Response.json({
              success: true,
              result: [
                {
                  success: true,
                  results: { columns: ["name", "provider"], rows: mockRows },
                },
              ],
            });
          }
          erasedKvOrDb = true;
          return Response.json({ success: true, result: [{ success: true }] });
        }
        if (url.hostname === "api.cloudflare.com" && request.method === "DELETE") {
          erasedKvOrDb = true;
          return Response.json({ success: true });
        }
        if (url.hostname === "api.sprites.dev" && request.method === "DELETE") {
          return new Response("upstream failure", { status: 500 });
        }
        throw new Error(`Unexpected request: ${request.method} ${request.url}`);
      },
      { preconnect: originalFetch.preconnect },
    );

    try {
      await expect(deprovisionHandle({ handle: "alice", stage: "canary" })).rejects.toThrow(
        "Missing SPRITES2_API_TOKEN or FLY_API_TOKEN",
      );
      expect(erasedKvOrDb).toBe(false);

      process.env.SPRITES2_API_TOKEN = "fixture-s2";
      mockRows = [["ts-canary-alice", "fly-sprite"]];
      await expect(deprovisionHandle({ handle: "alice", stage: "canary" })).rejects.toThrow(
        "Missing FLY_API_TOKEN for fly-sprite instance",
      );
      expect(erasedKvOrDb).toBe(false);

      mockRows = [["ts-canary-alice-1234abcd", "fly-sprite-v2"]];
      await expect(deprovisionHandle({ handle: "alice", stage: "canary" })).rejects.toThrow(
        "Sprites 2 delete(",
      );
      expect(erasedKvOrDb).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      for (const [key, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
