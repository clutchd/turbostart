import { describe, expect, test } from "bun:test";
import type * as cf from "@cloudflare/workers-types";
import { handleControlRequest, verifyStripeSignature } from "./control-api.ts";
import { buildUpstreamRequest, classifyHost } from "./routing.ts";

describe("edge host classification & proxying", () => {
  test("routes customer subdomains to tenant and reserves control hosts", () => {
    expect(classifyHost("jake.turbostart.dev", "turbostart.dev")).toEqual({
      kind: "tenant",
      handle: "jake",
    });
    expect(classifyHost("ops-west.turbostart.dev", "turbostart.dev")).toEqual({
      kind: "tenant",
      handle: "ops-west",
    });
    expect(classifyHost("api.turbostart.dev", "turbostart.dev")).toEqual({ kind: "control" });
    expect(classifyHost("api-dev-will.turbostart.dev", "turbostart.dev")).toEqual({
      kind: "control",
    });
    expect(classifyHost("turbostart.dev", "turbostart.dev")).toEqual({ kind: "control" });
    expect(classifyHost("turbostart-router.clutchd.workers.dev", "turbostart.dev")).toEqual({
      kind: "control",
    });
  });

  test("rewrites upstream Sprite URL while preserving path, query, and WebSocket upgrade headers", () => {
    const incoming = new Request("https://jake.turbostart.dev/ws?token=abc", {
      method: "GET",
      headers: {
        host: "jake.turbostart.dev",
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    });
    const upstream = buildUpstreamRequest(incoming, "https://ts-jake-xyz.sprites.app");
    expect(upstream.url).toBe("https://ts-jake-xyz.sprites.app/ws?token=abc");
    expect(upstream.headers.get("upgrade")).toBe("websocket");
    expect(upstream.headers.get("x-forwarded-host")).toBe("jake.turbostart.dev");
    expect(upstream.headers.get("x-forwarded-proto")).toBe("https");
    expect(upstream.headers.get("host")).toBeNull();
  });
});

describe("Stripe webhook HMAC verification", () => {
  test("accepts valid recent signatures and rejects tampered or expired ones", async () => {
    const secret = "whsec_test_secret";
    const payload = JSON.stringify({ type: "checkout.session.completed" });
    const nowMs = 1_750_000_000_000;
    const ts = Math.floor(nowMs / 1000);

    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sigBytes = await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`${ts}.${payload}`),
    );
    const sigHex = Array.from(new Uint8Array(sigBytes))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    expect(await verifyStripeSignature(payload, `t=${ts},v1=${sigHex}`, secret, nowMs)).toBe(true);
    expect(await verifyStripeSignature(`${payload} `, `t=${ts},v1=${sigHex}`, secret, nowMs)).toBe(
      false,
    );
    expect(await verifyStripeSignature(payload, `t=${ts - 400},v1=${sigHex}`, secret, nowMs)).toBe(
      false,
    );
  });
});

describe("control API auth & routes", () => {
  const makeFakeKv = () => {
    const store = new Map<string, string>();
    return {
      store,
      kv: {
        get: async (key: string, type?: string) => {
          const val = store.get(key) ?? null;
          if (val === null) return null;
          return type === "json" ? JSON.parse(val) : val;
        },
        put: async (key: string, value: string) => {
          store.set(key, value);
        },
        delete: async (key: string) => {
          store.delete(key);
        },
      } as unknown as cf.KVNamespace,
    };
  };

  const unusedDb = {} as cf.D1Database;

  test("serves public health check and gates route mutations behind admin bearer token", async () => {
    const { kv, store } = makeFakeKv();
    const deps = {
      kv,
      db: unusedDb,
      adminToken: "secret-admin-token",
      stage: "test",
      baseDomain: "turbostart.dev",
    };

    const health = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/health"),
      deps,
    );
    expect(health.status).toBe(200);

    const denied = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/routes/jake", {
        method: "PUT",
        body: JSON.stringify({
          spriteName: "ts-jake",
          spriteUrl: "https://ts-jake.sprites.app",
        }),
      }),
      deps,
    );
    expect(denied.status).toBe(401);

    const allowed = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/routes/jake", {
        method: "PUT",
        headers: {
          authorization: "Bearer secret-admin-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          orgSlug: "city-mechanical",
          spriteName: "ts-jake",
          spriteUrl: "https://ts-jake.sprites.app",
        }),
      }),
      deps,
    );
    expect(allowed.status).toBe(200);
    expect(store.has("route:jake")).toBe(true);
  });
});
