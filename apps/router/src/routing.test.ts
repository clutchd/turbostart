import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type * as cf from "@cloudflare/workers-types";
import { validateHandle } from "@turbostart/core";
import { buildSessionCookie, createLoginCodeRecord, sessionCookieName } from "./auth.ts";
import { handleControlRequest, verifyStripeSignature } from "./control-api.ts";
import {
  buildPublicDemoUpstreamRequest,
  buildUpstreamRequest,
  classifyHost,
  decoratePublicDemoResponse,
  isAllowedPublicDemoRequest,
  shouldAllowTenantRequest,
} from "./routing.ts";
import { parseSpritesExecFrames } from "./sprites-worker.ts";
import { syncTeamStripeQuantity } from "./stripe-billing.ts";
import { claimWarmSprite } from "./warm-pool.ts";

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
    expect(classifyHost("canary.turbostart.dev", "turbostart.dev")).toEqual({ kind: "control" });
    expect(classifyHost("api-canary.turbostart.dev", "turbostart.dev")).toEqual({
      kind: "control",
    });
    expect(classifyHost("api-dev-will.turbostart.dev", "turbostart.dev")).toEqual({
      kind: "control",
    });
    expect(validateHandle("canary").ok).toBe(false);
    expect(validateHandle("api-canary").ok).toBe(false);
    expect(validateHandle("studio").ok).toBe(false);
    expect(classifyHost("studio.turbostart.dev", "turbostart.dev")).toEqual({
      kind: "tenant",
      handle: "studio",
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
        origin: "https://jake.turbostart.dev",
        "x-turbostart-host": "spoofed.example",
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    });
    const upstream = buildUpstreamRequest(incoming, "https://ts-jake-xyz.sprites.app");
    expect(upstream.url).toBe("https://ts-jake-xyz.sprites.app/ws?token=abc");
    expect(upstream.headers.get("upgrade")).toBe("websocket");
    expect(upstream.headers.get("origin")).toBe("https://ts-jake-xyz.sprites.app");
    expect(upstream.headers.get("x-forwarded-host")).toBe("jake.turbostart.dev");
    expect(upstream.headers.get("x-turbostart-host")).toBe("jake.turbostart.dev");
    expect(upstream.headers.get("x-turbostart-origin-same")).toBe("1");
    expect(upstream.headers.get("x-forwarded-proto")).toBe("https");
    expect(upstream.headers.get("host")).toBeNull();

    const crossOrigin = new Request("https://jake.turbostart.dev/ws?orchestrationProtocol=2", {
      method: "GET",
      headers: {
        host: "jake.turbostart.dev",
        origin: "https://evil.example",
        "x-turbostart-origin-same": "1",
      },
    });
    const crossUpstream = buildUpstreamRequest(crossOrigin, "https://ts-jake-xyz.sprites.app");
    expect(crossUpstream.headers.get("origin")).toBe("https://evil.example");
    expect(crossUpstream.headers.get("x-turbostart-host")).toBe("jake.turbostart.dev");
    expect(crossUpstream.headers.get("x-turbostart-origin-same")).toBeNull();
  });

  test("enforces read-only public demo guard, bearer injection, and framing headers", async () => {
    expect(isAllowedPublicDemoRequest(new Request("https://studio.turbostart.dev/"))).toBe(true);
    expect(
      isAllowedPublicDemoRequest(
        new Request("https://studio.turbostart.dev/api/auth/websocket-ticket", { method: "POST" }),
      ),
    ).toBe(true);
    expect(
      isAllowedPublicDemoRequest(
        new Request("https://studio.turbostart.dev/api/auth/browser-session", { method: "POST" }),
      ),
    ).toBe(false);
    expect(
      isAllowedPublicDemoRequest(
        new Request("https://studio.turbostart.dev/api/projects", { method: "DELETE" }),
      ),
    ).toBe(false);

    const upstream = buildPublicDemoUpstreamRequest(
      new Request("https://studio.turbostart.dev/api/auth/session", {
        headers: {
          cookie: "evil=1",
          authorization: "Bearer client-forged",
        },
      }),
      "https://ts-studio-xyz.sprites.app",
      "demo-ro-secret",
    );
    expect(upstream.headers.get("cookie")).toBeNull();
    expect(upstream.headers.get("authorization")).toBe("Bearer demo-ro-secret");

    const htmlRes = await decoratePublicDemoResponse(
      new Response("<!doctype html><html><head><title>T3</title></head><body>ok</body></html>", {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "x-frame-options": "DENY",
          "content-security-policy": "frame-ancestors 'none'",
          "set-cookie": "t3_session_abc=secret; HttpOnly",
        },
      }),
      new Request("https://studio.turbostart.dev/"),
      "turbostart.dev",
    );
    expect(htmlRes.headers.get("x-frame-options")).toBeNull();
    expect(htmlRes.headers.get("set-cookie")).toBeNull();
    expect(htmlRes.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'self' https://turbostart.dev https://canary.turbostart.dev",
    );
    const body = await htmlRes.text();
    expect(body).toContain(".chat-banner-lane{display:none!important}");
    expect(body).toContain("turbostart:theme");
    expect(body).toContain("HTMLElement.prototype.focus");

    const assetHtml = await decoratePublicDemoResponse(
      new Response("<html><head></head><body>chart</body></html>", {
        status: 200,
        headers: { "content-type": "text/html", "x-frame-options": "DENY" },
      }),
      new Request("https://studio.turbostart.dev/api/assets/abc/chart.html"),
      "turbostart.dev",
    );
    expect(assetHtml.headers.get("x-frame-options")).toBeNull();
    expect(await assetHtml.text()).not.toContain("data-turbostart-demo");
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
          orgSlug: "acme",
          spriteName: "ts-jake",
          spriteUrl: "https://ts-jake.sprites.app",
        }),
      }),
      deps,
    );
    expect(allowed.status).toBe(200);
    expect(store.has("route:jake")).toBe(true);
  });

  test("redeems a single-use 100% off invite code once and rejects reuse", async () => {
    const { kv } = makeFakeKv();
    const sqlite = new Database(":memory:");
    const migrationsDir = resolve(import.meta.dir, "../../../migrations");
    sqlite.exec(readFileSync(resolve(migrationsDir, "0001_initial.sql"), "utf8"));
    sqlite.exec(readFileSync(resolve(migrationsDir, "0002_onboarding.sql"), "utf8"));
    sqlite.exec(readFileSync(resolve(migrationsDir, "0004_accounts_and_sprites2.sql"), "utf8"));

    const d1 = {
      prepare: (sql: string) => {
        const makeBound = (args: ReadonlyArray<unknown>) => ({
          first: async <T>() => (sqlite.query(sql).get(...(args as never[])) as T | null) ?? null,
          all: async <T>() => ({
            results: sqlite.query(sql).all(...(args as never[])) as T[],
          }),
          run: async () => {
            const info = sqlite.query(sql).run(...(args as never[]));
            return { meta: { changes: info.changes } };
          },
        });
        return {
          ...makeBound([]),
          bind: (...args: unknown[]) => makeBound(args),
        };
      },
    } as unknown as cf.D1Database;

    const deps = {
      kv,
      db: d1,
      adminToken: "secret-admin-token",
      stage: "test",
      baseDomain: "turbostart.dev",
    };

    const createCode = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/promo-codes", {
        method: "POST",
        headers: {
          authorization: "Bearer secret-admin-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          code: "TEST-FOUNDER",
          percentOff: 100,
          maxRedemptions: 1,
          note: "Founder test",
        }),
      }),
      deps,
    );
    expect(createCode.status).toBe(201);

    const firstSignup = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/public/signup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          handle: "acme-box",
          email: "owner@acme.example",
          promoCode: "test-founder",
          returnOrigin: "https://turbostart.dev",
        }),
      }),
      deps,
    );
    expect(firstSignup.status).toBe(201);
    const body = (await firstSignup.json()) as {
      readonly mode: string;
      readonly onboardingId: string;
      readonly accessToken: string;
    };
    expect(body.mode).toBe("comp");
    expect(body.onboardingId.length).toBeGreaterThan(10);

    const secondSignup = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/public/signup", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          handle: "acme-box2",
          email: "other@acme.example",
          promoCode: "TEST-FOUNDER",
          returnOrigin: "https://turbostart.dev",
        }),
      }),
      deps,
    );
    expect(secondSignup.status).toBe(400);
  });

  test("parses interleaved Fly Sprites stderr and stdout binary frames cleanly", () => {
    const encoder = new TextEncoder();
    const stderrBytes = encoder.encode("warning: bashrc\n");
    const stdoutBytes = encoder.encode('{"ok":true}');
    const payload = new Uint8Array(1 + stderrBytes.length + 1 + stdoutBytes.length + 2);
    let offset = 0;
    payload[offset++] = 2;
    payload.set(stderrBytes, offset);
    offset += stderrBytes.length;
    payload[offset++] = 1;
    payload.set(stdoutBytes, offset);
    offset += stdoutBytes.length;
    payload[offset++] = 3;
    payload[offset++] = 0;

    expect(parseSpritesExecFrames(payload)).toEqual({
      stdout: '{"ok":true}',
      stderr: "warning: bashrc\n",
      exitCode: 0,
    });
  });

  test("atomically claims a standby warm Sprite once and returns null when empty", async () => {
    const sqlite = new Database(":memory:");
    const migrationsDir = resolve(import.meta.dir, "../../../migrations");
    sqlite.exec(readFileSync(resolve(migrationsDir, "0003_warm_pool.sql"), "utf8"));
    sqlite.exec(
      `INSERT INTO warm_sprites (sprite_name, package, sprite_url, t3_version, baseline_checkpoint_id, status, created_at)
       VALUES ('ts-pool-aaaa', 't3code', 'https://ts-pool-aaaa.sprites.app', 't3 v0.1.15', 'v2', 'ready', '2026-12-11T00:00:00Z')`,
    );

    const d1 = {
      prepare: (sql: string) => {
        const makeBound = (args: ReadonlyArray<unknown>) => ({
          first: async <T>() => (sqlite.query(sql).get(...(args as never[])) as T | null) ?? null,
          all: async <T>() => ({
            results: sqlite.query(sql).all(...(args as never[])) as T[],
          }),
          run: async () => {
            const info = sqlite.query(sql).run(...(args as never[]));
            return { meta: { changes: info.changes } };
          },
        });
        return {
          ...makeBound([]),
          bind: (...args: unknown[]) => makeBound(args),
        };
      },
    } as unknown as cf.D1Database;

    const first = await claimWarmSprite(d1, "alice");
    expect(first?.sprite_name).toBe("ts-pool-aaaa");
    expect(first?.status).toBe("claimed");

    const second = await claimWarmSprite(d1, "bob");
    expect(second).toBeNull();
  });

  test("edge wake-protection gate blocks unauthenticated scanners while allowing paired sessions and pairing routes", () => {
    expect(shouldAllowTenantRequest(new Request("https://clutchd.turbostart.dev/"))).toBe(false);
    expect(shouldAllowTenantRequest(new Request("https://clutchd.turbostart.dev/wp-admin"))).toBe(
      false,
    );
    expect(shouldAllowTenantRequest(new Request("https://clutchd.turbostart.dev/.env"))).toBe(
      false,
    );

    expect(shouldAllowTenantRequest(new Request("https://clutchd.turbostart.dev/pair"))).toBe(true);
    expect(
      shouldAllowTenantRequest(
        new Request("https://clutchd.turbostart.dev/oauth/token", { method: "POST" }),
      ),
    ).toBe(true);
    expect(
      shouldAllowTenantRequest(
        new Request("https://clutchd.turbostart.dev/api/auth/session", {
          headers: { dpop: "eyJ0eXAiOiJkcG9wK2p3dCJ9.e30.sig" },
        }),
      ),
    ).toBe(true);
    expect(
      shouldAllowTenantRequest(
        new Request("https://clutchd.turbostart.dev/.well-known/t3/environment"),
      ),
    ).toBe(true);
    expect(
      shouldAllowTenantRequest(
        new Request("https://clutchd.turbostart.dev/api/auth/browser-session", { method: "POST" }),
      ),
    ).toBe(true);
    expect(
      shouldAllowTenantRequest(
        new Request("https://clutchd.turbostart.dev/", {
          headers: { cookie: "t3_session_abc123=secret" },
        }),
      ),
    ).toBe(true);
    expect(
      shouldAllowTenantRequest(
        new Request("https://clutchd.turbostart.dev/ws?orchestrationProtocol=2", {
          headers: { authorization: "Bearer some-mobile-token" },
        }),
      ),
    ).toBe(true);
    expect(
      shouldAllowTenantRequest(
        new Request("https://clutchd.turbostart.dev/ws?token=ws-ticket-123", {
          headers: { upgrade: "websocket" },
        }),
      ),
    ).toBe(true);
    expect(
      shouldAllowTenantRequest(
        new Request(
          "https://clutchd.turbostart.dev/ws?wsTicket=ws-ticket-123&orchestrationProtocol=2",
          {
            headers: { upgrade: "websocket" },
          },
        ),
      ),
    ).toBe(true);
    expect(
      shouldAllowTenantRequest(
        new Request("https://clutchd.turbostart.dev/ws", {
          headers: { upgrade: "websocket" },
        }),
      ),
    ).toBe(false);
  });

  test("passwordless email login issues session cookie, loads dashboard, and creates isolated teams", async () => {
    const sqlite = new Database(":memory:");
    const migrationsDir = resolve(import.meta.dir, "../../../migrations");
    for (const file of [
      "0001_initial.sql",
      "0002_onboarding.sql",
      "0003_warm_pool.sql",
      "0004_accounts_and_sprites2.sql",
      "0005_team_permissions.sql",
    ]) {
      sqlite.exec(readFileSync(resolve(migrationsDir, file), "utf8"));
    }

    const d1 = {
      prepare: (sql: string) => {
        const makeBound = (args: ReadonlyArray<unknown>) => ({
          first: async <T>() => (sqlite.query(sql).get(...(args as never[])) as T | null) ?? null,
          all: async <T>() => ({
            results: sqlite.query(sql).all(...(args as never[])) as T[],
          }),
          run: async () => {
            const info = sqlite.query(sql).run(...(args as never[]));
            return { meta: { changes: info.changes } };
          },
        });
        return {
          ...makeBound([]),
          bind: (...args: unknown[]) => makeBound(args),
        };
      },
    } as unknown as cf.D1Database;

    const kv = {
      get: async () => null,
      put: async () => undefined,
      delete: async () => undefined,
    } as unknown as cf.KVNamespace;

    const deps = {
      kv,
      db: d1,
      adminToken: "admin-secret",
      stage: "test",
      baseDomain: "turbostart.dev",
    };

    const { code } = await createLoginCodeRecord(d1, "owner@acme.example");

    const badVerify = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/auth/verify-code", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://turbostart.dev" },
        body: JSON.stringify({ email: "owner@acme.example", code: "000000" }),
      }),
      deps,
    );
    expect(badVerify.status).toBe(401);

    const goodVerify = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/auth/verify-code", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://turbostart.dev" },
        body: JSON.stringify({ email: "owner@acme.example", code }),
      }),
      deps,
    );
    expect(goodVerify.status).toBe(200);
    const setCookie = goodVerify.headers.get("set-cookie");
    expect(setCookie).toContain("turbostart_session_test=");
    expect(sessionCookieName("prod")).toBe("turbostart_session");
    expect(sessionCookieName("staging")).toBe("turbostart_session_staging");
    expect(
      buildSessionCookie(
        new Request("https://api-canary.turbostart.dev/api/auth/verify-code"),
        "tok123",
        "turbostart.dev",
        "staging",
      ),
    ).toContain("turbostart_session_staging=tok123");
    const cookiePair = setCookie!.split(";")[0]!;

    const dashRes = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/dashboard", {
        headers: { cookie: cookiePair, origin: "https://turbostart.dev" },
      }),
      deps,
    );
    expect(dashRes.status).toBe(200);
    const dash = (await dashRes.json()) as {
      readonly account: { readonly email: string };
      readonly teams: ReadonlyArray<{ readonly slug: string }>;
    };
    expect(dash.account.email).toBe("owner@acme.example");
    expect(dash.teams.length).toBe(1);

    const teamRes = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/teams", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookiePair,
          origin: "https://turbostart.dev",
        },
        body: JSON.stringify({ name: "Acme Inc" }),
      }),
      deps,
    );
    expect(teamRes.status).toBe(201);

    const dashAfter = (await (
      await handleControlRequest(
        new Request("https://api.turbostart.dev/api/dashboard", {
          headers: { cookie: cookiePair, origin: "https://turbostart.dev" },
        }),
        deps,
      )
    ).json()) as { readonly teams: ReadonlyArray<{ readonly name: string }> };
    expect(dashAfter.teams.length).toBe(2);
    expect(dashAfter.teams.some((t) => t.name === "Acme Inc")).toBe(true);

    // Security regression: unauthenticated signup must NEVER issue a session cookie or attach to an existing email.
    sqlite.exec(
      `INSERT INTO promo_codes (code, percent_off, max_redemptions, redeemed_count, created_at)
       VALUES ('TEST-SEC', 100, 5, 0, '2026-12-11T00:00:00Z')`,
    );

    const hijackAttempt = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/public/signup", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://turbostart.dev" },
        body: JSON.stringify({
          handle: "evil-box",
          email: "owner@acme.example",
          promoCode: "TEST-SEC",
        }),
      }),
      deps,
    );
    expect(hijackAttempt.status).toBe(409);
    expect(hijackAttempt.headers.get("set-cookie")).toBeNull();

    const freshSignup = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/public/signup", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://turbostart.dev" },
        body: JSON.stringify({
          handle: "brand-new",
          email: "brandnew@example.com",
          promoCode: "TEST-SEC",
        }),
      }),
      deps,
    );
    expect(freshSignup.status).toBe(201);
    expect(freshSignup.headers.get("set-cookie")).toBeNull();
  });

  test("Stripe proration helper increments, decrements, and prorate-cancels at zero servers", async () => {
    const skipped = await syncTeamStripeQuantity({
      stripeApiKey: "rk_test_123",
      stripeSubscriptionId: null,
      nextQuantity: 2,
    });
    expect(skipped.action).toBe("skipped");

    const calls: Array<{ readonly url: string; readonly method: string; readonly body?: string }> =
      [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = init?.body instanceof URLSearchParams ? init.body.toString() : undefined;
      calls.push({ url, method, body });

      if (method === "GET") {
        return new Response(
          JSON.stringify({ items: { data: [{ id: "si_item_1", quantity: 2 }] } }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ id: "sub_123" }), { status: 200 });
    }) as typeof fetch;

    try {
      const inc = await syncTeamStripeQuantity({
        stripeApiKey: "rk_test_123",
        stripeSubscriptionId: "sub_123",
        nextQuantity: 3,
      });
      expect(inc.action).toBe("incremented");
      expect(inc.quantity).toBe(3);
      expect(calls[1]?.body).toContain("items%5B0%5D%5Bquantity%5D=3");
      expect(calls[1]?.body).toContain("proration_behavior=create_prorations");

      const dec = await syncTeamStripeQuantity({
        stripeApiKey: "rk_test_123",
        stripeSubscriptionId: "sub_123",
        nextQuantity: 1,
      });
      expect(dec.action).toBe("decremented");
      expect(dec.quantity).toBe(1);

      const canceled = await syncTeamStripeQuantity({
        stripeApiKey: "rk_test_123",
        stripeSubscriptionId: "sub_123",
        nextQuantity: 0,
      });
      expect(canceled.action).toBe("canceled");
      expect(calls.at(-1)?.method).toBe("DELETE");
      expect(calls.at(-1)?.url).toContain("prorate=true");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("teammate assignment, server spin-down deletion, and Prometheus admin metrics", async () => {
    const sqlite = new Database(":memory:");
    const migrationsDir = resolve(import.meta.dir, "../../../migrations");
    for (const file of [
      "0001_initial.sql",
      "0002_onboarding.sql",
      "0003_warm_pool.sql",
      "0004_accounts_and_sprites2.sql",
      "0005_team_permissions.sql",
    ]) {
      sqlite.exec(readFileSync(resolve(migrationsDir, file), "utf8"));
    }

    const d1 = {
      prepare: (sql: string) => {
        const makeBound = (args: ReadonlyArray<unknown>) => ({
          first: async <T>() => (sqlite.query(sql).get(...(args as never[])) as T | null) ?? null,
          all: async <T>() => ({
            results: sqlite.query(sql).all(...(args as never[])) as T[],
          }),
          run: async () => {
            const info = sqlite.query(sql).run(...(args as never[]));
            return { meta: { changes: info.changes } };
          },
        });
        return {
          ...makeBound([]),
          bind: (...args: unknown[]) => makeBound(args),
        };
      },
    } as unknown as cf.D1Database;

    const deletedKvKeys: string[] = [];
    const kv = {
      get: async () => null,
      put: async () => undefined,
      delete: async (key: string) => {
        deletedKvKeys.push(key);
      },
    } as unknown as cf.KVNamespace;

    const scheduled: Array<Promise<unknown>> = [];
    const deps = {
      kv,
      db: d1,
      adminToken: "admin-secret",
      stage: "test",
      baseDomain: "turbostart.dev",
      scheduleBackground: (task: Promise<unknown>) => {
        // Swallow background errors in offline unit test where no Fly token is set.
        scheduled.push(task.catch(() => undefined));
      },
    };

    const { code } = await createLoginCodeRecord(d1, "admin@acme.example");
    const verifyRes = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/auth/verify-code", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://turbostart.dev" },
        body: JSON.stringify({ email: "admin@acme.example", code }),
      }),
      deps,
    );
    const cookiePair = verifyRes.headers.get("set-cookie")!.split(";")[0]!;

    const teamRes = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/teams", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookiePair,
          origin: "https://turbostart.dev",
        },
        body: JSON.stringify({ name: "Acme Inc" }),
      }),
      deps,
    );
    const { team } = (await teamRes.json()) as {
      readonly team: { readonly id: string; readonly slug: string };
    };

    sqlite.exec(
      `INSERT INTO promo_codes (code, percent_off, max_redemptions, redeemed_count, created_at)
       VALUES ('TEAM-COMP', 100, 10, 0, '2026-12-11T00:00:00Z')`,
    );

    const assignRes = await handleControlRequest(
      new Request(`https://api.turbostart.dev/api/teams/${team.slug}/servers`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookiePair,
          origin: "https://turbostart.dev",
        },
        body: JSON.stringify({
          handle: "alex-box",
          assigneeEmail: "alex@acme.example",
          promoCode: "TEAM-COMP",
        }),
      }),
      deps,
    );
    expect(assignRes.status).toBe(201);
    const assignPayload = (await assignRes.json()) as {
      readonly assigneeEmail: string;
      readonly shareText: string;
    };
    expect(assignPayload.assigneeEmail).toBe("alex@acme.example");
    expect(assignPayload.shareText).toContain("https://alex-box.turbostart.dev");
    const memberRow = sqlite
      .query("SELECT role FROM members WHERE org_id = ? AND email = ?")
      .get(team.id, "alex@acme.example") as { readonly role: string } | null;
    expect(memberRow?.role).toBe("member");

    // Seed a live instance and verify Prometheus metrics + spin-down deletion.
    sqlite.exec(
      `INSERT INTO instances (id, org_id, owner_email, handle, display_name, provider, machine_tier, sprite_name, sprite_url, public_url, status, created_at, updated_at)
       VALUES ('inst-1', '${team.id}', 'alex@acme.example', 'alex-box', 'alex-box', 'fly-sprite-v2', 'starter', 'ts-alex-box', 'https://ts-alex-box.sprites.app', 'https://alex-box.turbostart.dev', 'running', '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z')`,
    );

    const unauthMetrics = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/admin/metrics"),
      deps,
    );
    expect(unauthMetrics.status).toBe(401);

    const metricsRes = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/admin/metrics", {
        headers: { authorization: "Bearer admin-secret" },
      }),
      deps,
    );
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.headers.get("content-type")).toContain("text/plain");
    const metricsText = await metricsRes.text();
    expect(metricsText).toContain("turbostart_teams_total 2");
    expect(metricsText).toContain(
      'turbostart_servers_total{status="running",provider="fly-sprite-v2"} 1',
    );

    const deleteRes = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/servers/alex-box", {
        method: "DELETE",
        headers: { cookie: cookiePair, origin: "https://turbostart.dev" },
      }),
      deps,
    );
    expect(deleteRes.status).toBe(200);
    expect(deletedKvKeys).toContain("route:alex-box");
    const remaining = sqlite.query("SELECT id FROM instances WHERE handle = 'alex-box'").get();
    expect(remaining).toBeNull();

    // Team provisioning policy: disabling self-serve blocks regular members from spinning up servers.
    const policyOff = await handleControlRequest(
      new Request(`https://api.turbostart.dev/api/teams/${team.slug}/settings`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: cookiePair,
          origin: "https://turbostart.dev",
        },
        body: JSON.stringify({ membersCanProvision: false }),
      }),
      deps,
    );
    expect(policyOff.status).toBe(200);

    const { code: alexCode } = await createLoginCodeRecord(d1, "alex@acme.example");
    const alexVerify = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/auth/verify-code", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://turbostart.dev" },
        body: JSON.stringify({ email: "alex@acme.example", code: alexCode }),
      }),
      deps,
    );
    const alexCookie = alexVerify.headers.get("set-cookie")!.split(";")[0]!;

    const blockedMemberProvision = await handleControlRequest(
      new Request(`https://api.turbostart.dev/api/teams/${team.slug}/servers`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: alexCookie,
          origin: "https://turbostart.dev",
        },
        body: JSON.stringify({ handle: "alex-self", promoCode: "TEAM-COMP" }),
      }),
      deps,
    );
    expect(blockedMemberProvision.status).toBe(403);

    // Re-enabling self-serve lets the member spin up their own server.
    const policyOn = await handleControlRequest(
      new Request(`https://api.turbostart.dev/api/teams/${team.slug}/settings`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: cookiePair,
          origin: "https://turbostart.dev",
        },
        body: JSON.stringify({ membersCanProvision: true }),
      }),
      deps,
    );
    expect(policyOn.status).toBe(200);

    const allowedMemberProvision = await handleControlRequest(
      new Request(`https://api.turbostart.dev/api/teams/${team.slug}/servers`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: alexCookie,
          origin: "https://turbostart.dev",
        },
        body: JSON.stringify({ handle: "alex-self", promoCode: "TEAM-COMP" }),
      }),
      deps,
    );
    expect(allowedMemberProvision.status).toBe(201);
  });

  test("delivers passwordless login codes through native Cloudflare Email Service binding", async () => {
    const sqlite = new Database(":memory:");
    const migrationsDir = resolve(import.meta.dir, "../../../migrations");
    for (const file of ["0001_initial.sql", "0004_accounts_and_sprites2.sql"]) {
      sqlite.exec(readFileSync(resolve(migrationsDir, file), "utf8"));
    }

    const d1 = {
      prepare: (sql: string) => {
        const makeBound = (args: ReadonlyArray<unknown>) => ({
          first: async <T>() => (sqlite.query(sql).get(...(args as never[])) as T | null) ?? null,
          all: async <T>() => ({
            results: sqlite.query(sql).all(...(args as never[])) as T[],
          }),
          run: async () => {
            const info = sqlite.query(sql).run(...(args as never[]));
            return { meta: { changes: info.changes } };
          },
        });
        return { ...makeBound([]), bind: (...args: unknown[]) => makeBound(args) };
      },
    } as unknown as cf.D1Database;

    const sent: Array<Record<string, unknown>> = [];
    const sendEmailBinding = {
      send: async (message: Record<string, unknown>) => {
        sent.push(message);
        return { messageId: "msg_test_1" };
      },
    } as unknown as cf.SendEmail;

    const deps = {
      kv: {
        get: async () => null,
        put: async () => undefined,
        delete: async () => undefined,
      } as unknown as cf.KVNamespace,
      db: d1,
      adminToken: "admin-secret",
      sendEmailBinding,
      emailSendingDomain: "mail.turbostart.dev",
      stage: "test",
      baseDomain: "turbostart.dev",
    };

    const meRes = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/auth/me", {
        headers: { origin: "https://turbostart.dev" },
      }),
      deps,
    );
    expect(meRes.status).toBe(200);
    expect(
      ((await meRes.json()) as { emailDeliveryConfigured: boolean }).emailDeliveryConfigured,
    ).toBe(true);

    const codeRes = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/auth/request-code", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://turbostart.dev" },
        body: JSON.stringify({ email: "alex@acme.example" }),
      }),
      deps,
    );
    expect(codeRes.status).toBe(200);
    expect(sent.length).toBe(1);
    expect(sent[0]?.from).toEqual({ name: "turbostart", email: "login@mail.turbostart.dev" });
    expect(sent[0]?.to).toBe("alex@acme.example");
    expect(String(sent[0]?.text)).toMatch(/\b\d{6}\b/);
  });

  test("enforces payment before multi-server provisioning and protects team deletion", async () => {
    const sqlite = new Database(":memory:");
    const migrationsDir = resolve(import.meta.dir, "../../../migrations");
    for (const file of [
      "0001_initial.sql",
      "0002_onboarding.sql",
      "0003_warm_pool.sql",
      "0004_accounts_and_sprites2.sql",
      "0005_team_permissions.sql",
    ]) {
      sqlite.exec(readFileSync(resolve(migrationsDir, file), "utf8"));
    }

    const d1 = {
      prepare: (sql: string) => {
        const makeBound = (args: ReadonlyArray<unknown>) => ({
          first: async <T>() => (sqlite.query(sql).get(...(args as never[])) as T | null) ?? null,
          all: async <T>() => ({
            results: sqlite.query(sql).all(...(args as never[])) as T[],
          }),
          run: async () => {
            const info = sqlite.query(sql).run(...(args as never[]));
            return { meta: { changes: info.changes } };
          },
        });
        return { ...makeBound([]), bind: (...args: unknown[]) => makeBound(args) };
      },
    } as unknown as cf.D1Database;

    const deps = {
      kv: {
        get: async () => null,
        put: async () => undefined,
        delete: async () => undefined,
      } as unknown as cf.KVNamespace,
      db: d1,
      adminToken: "admin-secret",
      stripeApiKey: "rk_test_123",
      stripePriceId: "price_test_900",
      stage: "test",
      baseDomain: "turbostart.dev",
    };

    const { code } = await createLoginCodeRecord(d1, "owner@acme.example");
    const verifyRes = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/auth/verify-code", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://turbostart.dev" },
        body: JSON.stringify({ email: "owner@acme.example", code }),
      }),
      deps,
    );
    const cookiePair = verifyRes.headers.get("set-cookie")!.split(";")[0]!;

    // Cannot delete the only workspace on the account.
    const dash = (await (
      await handleControlRequest(
        new Request("https://api.turbostart.dev/api/dashboard", {
          headers: { cookie: cookiePair, origin: "https://turbostart.dev" },
        }),
        deps,
      )
    ).json()) as { readonly teams: ReadonlyArray<{ readonly slug: string }> };

    const deleteLast = await handleControlRequest(
      new Request(`https://api.turbostart.dev/api/teams/${dash.teams[0]!.slug}`, {
        method: "DELETE",
        headers: { cookie: cookiePair, origin: "https://turbostart.dev" },
      }),
      deps,
    );
    expect(deleteLast.status).toBe(400);

    // Create a second team and test batch Stripe Checkout (2 servers at once).
    const teamRes = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/teams", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookiePair,
          origin: "https://turbostart.dev",
        },
        body: JSON.stringify({ name: "Acme Ops" }),
      }),
      deps,
    );
    expect(teamRes.status).toBe(201);
    const { team } = (await teamRes.json()) as {
      readonly team: {
        readonly id: string;
        readonly slug: string;
        readonly subscriptionStatus: string;
      };
    };
    expect(team.subscriptionStatus).toBe("inactive");

    let checkoutBody = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/v1/checkout/sessions") && init?.method === "POST") {
        checkoutBody = init.body instanceof URLSearchParams ? init.body.toString() : "";
        return new Response(
          JSON.stringify({
            id: "cs_test_batch",
            url: "https://checkout.stripe.com/pay/cs_test_batch",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/v1/checkout/sessions/cs_test_batch")) {
        return new Response(
          JSON.stringify({
            id: "cs_test_batch",
            status: "complete",
            payment_status: "paid",
            customer: "cus_test_1",
            subscription: "sub_test_1",
            metadata: { orgSlug: team.slug },
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    try {
      const batchRes = await handleControlRequest(
        new Request(`https://api.turbostart.dev/api/teams/${team.slug}/servers`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: cookiePair,
            origin: "https://turbostart.dev",
          },
          body: JSON.stringify({
            servers: [
              { handle: "box-one", assigneeEmail: "one@acme.example" },
              { handle: "box-two", assigneeEmail: "two@acme.example" },
            ],
          }),
        }),
        deps,
      );
      expect(batchRes.status).toBe(201);
      const batchJson = (await batchRes.json()) as {
        readonly mode: string;
        readonly count: number;
        readonly checkoutUrl: string;
      };
      expect(batchJson.mode).toBe("checkout");
      expect(batchJson.count).toBe(2);
      expect(checkoutBody).toContain("line_items%5B0%5D%5Bquantity%5D=2");

      // Zero Sprites started before payment completes.
      const pendingBefore = sqlite
        .query("SELECT status FROM onboarding_sessions WHERE stripe_session_id = 'cs_test_batch'")
        .all() as Array<{ readonly status: string }>;
      expect(pendingBefore.map((r) => r.status)).toEqual(["awaiting_payment", "awaiting_payment"]);

      // Completing checkout links Stripe subscription and claims both rows.
      const completeRes = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/billing/checkout-complete", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: cookiePair,
            origin: "https://turbostart.dev",
          },
          body: JSON.stringify({ sessionId: "cs_test_batch" }),
        }),
        deps,
      );
      expect(completeRes.status).toBe(200);
      const pendingAfter = sqlite
        .query("SELECT status FROM onboarding_sessions WHERE stripe_session_id = 'cs_test_batch'")
        .all() as Array<{ readonly status: string }>;
      expect(pendingAfter.map((r) => r.status)).toEqual(["creating_sprite", "creating_sprite"]);
      const orgAfter = sqlite
        .query("SELECT stripe_subscription_id, subscription_status FROM organizations WHERE id = ?")
        .get(team.id) as {
        readonly stripe_subscription_id: string;
        readonly subscription_status: string;
      };
      expect(orgAfter.stripe_subscription_id).toBe("sub_test_1");
      expect(orgAfter.subscription_status).toBe("active");

      // Deleting the empty team succeeds cleanly.
      const deleteTeamRes = await handleControlRequest(
        new Request(`https://api.turbostart.dev/api/teams/${team.slug}`, {
          method: "DELETE",
          headers: { cookie: cookiePair, origin: "https://turbostart.dev" },
        }),
        deps,
      );
      expect(deleteTeamRes.status).toBe(200);
      expect(sqlite.query("SELECT id FROM organizations WHERE id = ?").get(team.id)).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("public onboarding only accepts payment from its own Stripe Checkout session", async () => {
    const sqlite = new Database(":memory:");
    const migrationsDir = resolve(import.meta.dir, "../../../migrations");
    for (const file of [
      "0001_initial.sql",
      "0002_onboarding.sql",
      "0003_warm_pool.sql",
      "0004_accounts_and_sprites2.sql",
      "0005_team_permissions.sql",
    ]) {
      sqlite.exec(readFileSync(resolve(migrationsDir, file), "utf8"));
    }

    const d1 = {
      prepare: (sql: string) => {
        const makeBound = (args: ReadonlyArray<unknown>) => ({
          first: async <T>() => (sqlite.query(sql).get(...(args as never[])) as T | null) ?? null,
          all: async <T>() => ({
            results: sqlite.query(sql).all(...(args as never[])) as T[],
          }),
          run: async () => {
            const info = sqlite.query(sql).run(...(args as never[]));
            return { meta: { changes: info.changes } };
          },
        });
        return { ...makeBound([]), bind: (...args: unknown[]) => makeBound(args) };
      },
    } as unknown as cf.D1Database;

    const deps = {
      kv: {
        get: async () => null,
        put: async () => undefined,
        delete: async () => undefined,
      } as unknown as cf.KVNamespace,
      db: d1,
      adminToken: "admin-secret",
      stripeApiKey: "rk_test_123",
      stripePriceId: "price_test_900",
      stage: "test",
      baseDomain: "turbostart.dev",
    };

    const paidSessions = new Set(["cs_test_paid_elsewhere"]);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/v1/checkout/sessions") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            id: "cs_test_own",
            url: "https://checkout.stripe.com/pay/cs_test_own",
          }),
          { status: 200 },
        );
      }
      const paid = paidSessions.has(url.split("/").at(-1) ?? "");
      return new Response(
        JSON.stringify(
          paid
            ? { status: "complete", payment_status: "paid" }
            : { status: "open", payment_status: "unpaid" },
        ),
        { status: 200 },
      );
    }) as typeof fetch;

    try {
      const signupRes = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/public/signup", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ handle: "free-rider", email: "rider@example.com" }),
        }),
        deps,
      );
      expect(signupRes.status).toBe(201);
      const { onboardingId } = (await signupRes.json()) as { readonly onboardingId: string };
      const { access_token: accessToken } = sqlite
        .query("SELECT access_token FROM onboarding_sessions WHERE id = ?")
        .get(onboardingId) as { readonly access_token: string };

      const pollStatus = async () => {
        const res = await handleControlRequest(
          new Request(
            `https://api.turbostart.dev/api/public/onboarding/${onboardingId}?token=${accessToken}&session_id=cs_test_paid_elsewhere`,
          ),
          deps,
        );
        expect(res.status).toBe(200);
        return sqlite
          .query("SELECT status, stripe_session_id FROM onboarding_sessions WHERE id = ?")
          .get(onboardingId);
      };

      expect(await pollStatus()).toEqual({
        status: "awaiting_payment",
        stripe_session_id: "cs_test_own",
      });

      paidSessions.add("cs_test_own");
      expect(await pollStatus()).toEqual({
        status: "creating_sprite",
        stripe_session_id: "cs_test_own",
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("invite emails use scanner-safe dashboard links, log telemetry, and report delivery errors honestly", async () => {
    const sqlite = new Database(":memory:");
    const migrationsDir = resolve(import.meta.dir, "../../../migrations");
    for (const file of [
      "0001_initial.sql",
      "0002_onboarding.sql",
      "0003_warm_pool.sql",
      "0004_accounts_and_sprites2.sql",
      "0005_team_permissions.sql",
    ]) {
      sqlite.exec(readFileSync(resolve(migrationsDir, file), "utf8"));
    }

    const d1 = {
      prepare: (sql: string) => {
        const makeBound = (args: ReadonlyArray<unknown>) => ({
          first: async <T>() => (sqlite.query(sql).get(...(args as never[])) as T | null) ?? null,
          all: async <T>() => ({
            results: sqlite.query(sql).all(...(args as never[])) as T[],
          }),
          run: async () => {
            const info = sqlite.query(sql).run(...(args as never[]));
            return { meta: { changes: info.changes } };
          },
        });
        return { ...makeBound([]), bind: (...args: unknown[]) => makeBound(args) };
      },
    } as unknown as cf.D1Database;

    const sent: Array<Record<string, unknown>> = [];
    let shouldFail = false;
    const sendEmailBinding = {
      send: async (message: Record<string, unknown>) => {
        if (shouldFail) throw new Error("Simulated Cloudflare Email error");
        sent.push(message);
        return { messageId: "msg_invite_42" };
      },
    } as unknown as cf.SendEmail;

    const deps = {
      kv: {
        get: async () => null,
        put: async () => undefined,
        delete: async () => undefined,
      } as unknown as cf.KVNamespace,
      db: d1,
      adminToken: "admin-secret",
      sendEmailBinding,
      emailSendingDomain: "mail.turbostart.dev",
      stage: "staging",
      baseDomain: "turbostart.dev",
    };

    const { code } = await createLoginCodeRecord(d1, "owner@acme.example");
    const verifyRes = await handleControlRequest(
      new Request("https://api-canary.turbostart.dev/api/auth/verify-code", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://canary.turbostart.dev" },
        body: JSON.stringify({ email: "owner@acme.example", code }),
      }),
      deps,
    );
    const cookiePair = verifyRes.headers.get("set-cookie")!.split(";")[0]!;
    expect(cookiePair).toStartWith("turbostart_session_staging=");

    const dash = (await (
      await handleControlRequest(
        new Request("https://api-canary.turbostart.dev/api/dashboard", {
          headers: { cookie: cookiePair, origin: "https://canary.turbostart.dev" },
        }),
        deps,
      )
    ).json()) as { readonly teams: ReadonlyArray<{ readonly id: string; readonly slug: string }> };
    const team = dash.teams[0]!;

    // Seed an instance and test scanner-safe invite email (no raw /pair#token=).
    sqlite.exec(
      `INSERT INTO instances (id, org_id, owner_email, handle, display_name, provider, machine_tier, sprite_name, sprite_url, public_url, status, created_at, updated_at)
       VALUES ('inst-inv', '${team.id}', 'owner@acme.example', 'demo-box', 'demo-box', 'fly-sprite-v2', 'starter', 'ts-demo-box', 'https://ts-demo-box.sprites.app', 'https://demo-box.turbostart.dev', 'running', '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z')`,
    );

    const inviteRes = await handleControlRequest(
      new Request("https://api-canary.turbostart.dev/api/servers/demo-box/actions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookiePair,
          origin: "https://canary.turbostart.dev",
        },
        body: JSON.stringify({
          action: "invite",
          recipientEmail: "owner@acme.example",
        }),
      }),
      deps,
    );
    expect(inviteRes.status).toBe(200);
    const invitePayload = (await inviteRes.json()) as {
      readonly invite: {
        readonly emailed: boolean;
        readonly messageId?: string;
        readonly connectUrl?: string;
      };
    };
    expect(invitePayload.invite.emailed).toBe(true);
    expect(invitePayload.invite.messageId).toBe("msg_invite_42");
    expect(invitePayload.invite.connectUrl).toBe(
      "https://canary.turbostart.dev/dashboard?connect=demo-box&email=owner%40acme.example",
    );
    expect(sent.length).toBe(1);
    expect(String(sent[0]?.html)).not.toContain("/pair#token=");
    expect(String(sent[0]?.html)).toContain(
      "https://canary.turbostart.dev/dashboard?connect=demo-box&email=owner%40acme.example",
    );

    // Telemetry recorded in health_events.
    const eventRow = sqlite
      .query("SELECT detail FROM health_events WHERE instance_handle = 'demo-box' LIMIT 1")
      .get() as { readonly detail: string } | null;
    expect(eventRow?.detail).toContain("msg_invite_42");

    // Failed member invite email must report emailed: false + emailError honestly.
    shouldFail = true;
    const memberFailRes = await handleControlRequest(
      new Request(`https://api-canary.turbostart.dev/api/teams/${team.slug}/members`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookiePair,
          origin: "https://canary.turbostart.dev",
        },
        body: JSON.stringify({ email: "alex@acme.example", role: "member" }),
      }),
      deps,
    );
    expect(memberFailRes.status).toBe(201);
    const memberFail = (await memberFailRes.json()) as {
      readonly emailed: boolean;
      readonly emailError?: string;
    };
    expect(memberFail.emailed).toBe(false);
    expect(memberFail.emailError).toContain("Simulated Cloudflare Email error");
  });
});
