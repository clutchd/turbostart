import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type * as cf from "@cloudflare/workers-types";
import type { TenantRouteRecord } from "@turbostart/core";
import { accountSessions } from "@turbostart/core/schema";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { Schema } from "effect";
import { ensureAccountForEmail, resolveAppHost, sha256Hex, sessionCookieName } from "./auth.ts";
import { GOLDEN_T3_VERSION } from "./blueprint.ts";
import {
  handleControlRequest,
  verifyStripeSignature,
  type ControlPlaneDeps,
} from "./control-api.ts";
import { ensureDefaultTeam } from "./dashboard-api.ts";
import { ensureGoldenSprites2Checkpoint, runFullProvisioning } from "./onboarding.ts";
import {
  buildPublicDemoUpstreamRequest,
  buildUpstreamRequest,
  classifyHost,
  decoratePublicDemoResponse,
  isAllowedPublicDemoRequest,
  isTenantAuthHandshakeRequest,
  privateTenantRobotsResponse,
  renderStatusPage,
  shouldAllowTenantRequest,
} from "./routing.ts";
import { parseSpritesExecFrames } from "./sprites-worker.ts";
import { Sprites2Client } from "./sprites2-worker.ts";
import { syncTeamStripeQuantity } from "./stripe-billing.ts";
import { mockFetch, testDatabase, testKv } from "./test-database.ts";
import { claimWarmSprite } from "./warm-pool.ts";

const RoleRow = Schema.Struct({ role: Schema.String });
const StatusRow = Schema.Struct({ status: Schema.String });
const DetailRow = Schema.Struct({ detail: Schema.String });
const OrgSubscriptionRow = Schema.Struct({
  stripe_subscription_id: Schema.String,
  subscription_status: Schema.String,
});

const DashboardTeamsListResponse = Schema.Struct({
  teams: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      slug: Schema.String,
      name: Schema.String,
      billableServers: Schema.optionalKey(Schema.Number),
      monthlyUsd: Schema.optionalKey(Schema.Number),
    }),
  ),
});

const TeamCreatedResponse = Schema.Struct({
  team: Schema.Struct({
    id: Schema.String,
    slug: Schema.String,
    subscriptionStatus: Schema.optionalKey(Schema.String),
  }),
});

const AssignServerResponse = Schema.Struct({
  assigneeEmail: Schema.String,
  shareText: Schema.String,
});

const BatchCheckoutResponse = Schema.Struct({
  mode: Schema.String,
  count: Schema.Number,
  checkoutUrl: Schema.String,
});

const InviteActionResponse = Schema.Struct({
  invite: Schema.Struct({
    emailed: Schema.Boolean,
    messageId: Schema.optionalKey(Schema.String),
    connectUrl: Schema.optionalKey(Schema.String),
  }),
});

const MemberInviteFailResponse = Schema.Struct({
  emailed: Schema.Boolean,
  emailError: Schema.optionalKey(Schema.String),
});

const ForkSpriteBody = Schema.Struct({
  new_sprite_name: Schema.String,
});

const StoredRouteRecord = Schema.Struct({
  originSecret: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.String),
});

const SpriteUrlSettingsBody = Schema.Struct({
  url_settings: Schema.optionalKey(
    Schema.Struct({
      auth: Schema.optionalKey(Schema.String),
    }),
  ),
});

// Pre-migration sessions stay usable until their original expiry.
async function legacyCookie(db: DrizzleD1Database, email: string, stage = "test") {
  const account = await ensureAccountForEmail(db, email);
  await ensureDefaultTeam(db, email);
  const token = crypto.randomUUID();
  await db.insert(accountSessions).values({
    id: crypto.randomUUID(),
    accountId: account.id,
    tokenHash: await sha256Hex(token),
    expiresAt: "2099-01-01",
    createdAt: "now",
    lastSeenAt: "now",
  });
  return sessionCookieName(stage, false) + "=" + token;
}

describe("edge host classification & proxying", () => {
  test("routes customer subdomains to tenant, isolates stages, and reserves control hosts", () => {
    const live = resolveAppHost("turbostart.dev", "prod");
    const canary = resolveAppHost("turbostart.dev", "staging");
    expect(canary).toBe("canary.turbostart.dev");
    const tenant = { kind: "tenant", handle: "clutchd" } as const;
    expect(classifyHost(`clutchd.${canary}`, canary)).toEqual(tenant);
    expect(classifyHost(`clutchd.${live}`, live)).toEqual(tenant);
    expect(classifyHost(`api.${canary}`, canary).kind).toBe("control");
    expect(classifyHost(`clutchd.${live}`, canary).kind).toBe("control");
    expect(classifyHost(`clutchd.${canary}`, live).kind).toBe("control");
    expect(classifyHost("ops-west.turbostart.dev", "turbostart.dev")).toEqual({
      kind: "tenant",
      handle: "ops-west",
    });
    expect(classifyHost("studio.turbostart.dev", "turbostart.dev")).toEqual({
      kind: "tenant",
      handle: "studio",
    });
    expect(classifyHost("api.turbostart.dev", "turbostart.dev")).toEqual({ kind: "control" });
    expect(classifyHost("canary.turbostart.dev", "turbostart.dev")).toEqual({ kind: "control" });
    expect(classifyHost("api.canary.turbostart.dev", "turbostart.dev")).toEqual({
      kind: "control",
    });
    expect(classifyHost("api-canary.turbostart.dev", "turbostart.dev")).toEqual({
      kind: "control",
    });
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
        origin: "https://jake.turbostart.dev",
        "cf-connecting-ip": "203.0.113.42",
        "cf-ray": "9abc1234def5-SJC",
        "x-turbostart-host": "spoofed.example",
        "x-turbostart-client-ip": "127.0.0.1",
        "x-turbostart-origin-secret": "forged-secret",
        "cf-access-jwt-assertion": "edge",
        "cf-access-authenticated-user-email": "member@example.org",
        cookie:
          "CF_Authorization=edge; __Host-turbostart_session_staging=dashboard; t3_session_id=client",
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    });
    const upstream = buildUpstreamRequest(incoming, "https://ts-jake-xyz.sprites.app", {
      originSecret: "per-sprite-secret",
    });
    expect(upstream.url).toBe("https://ts-jake-xyz.sprites.app/ws?token=abc");
    expect(upstream.headers.get("upgrade")).toBe("websocket");
    expect(upstream.headers.get("origin")).toBe("https://ts-jake-xyz.sprites.app");
    expect(upstream.headers.get("x-forwarded-host")).toBe("jake.turbostart.dev");
    expect(upstream.headers.get("x-turbostart-host")).toBe("jake.turbostart.dev");
    expect(upstream.headers.get("x-turbostart-origin-same")).toBe("1");
    expect(upstream.headers.get("x-turbostart-client-ip")).toBe("203.0.113.42");
    expect(upstream.headers.get("x-turbostart-cf-ray")).toBe("9abc1234def5-SJC");
    expect(upstream.headers.get("x-turbostart-origin-secret")).toBe("per-sprite-secret");
    expect(upstream.headers.get("x-forwarded-proto")).toBe("https");
    expect(upstream.headers.get("host")).toBeNull();
    expect(upstream.headers.get("cf-access-jwt-assertion")).toBeNull();
    expect(upstream.headers.get("cf-access-authenticated-user-email")).toBeNull();
    expect(upstream.headers.get("cookie")).toBe("t3_session_id=client");

    const legacyUpstream = buildUpstreamRequest(incoming, "https://ts-jake-xyz.sprites.app");
    expect(legacyUpstream.headers.get("x-turbostart-origin-secret")).toBeNull();
    expect(legacyUpstream.headers.get("x-turbostart-client-ip")).toBe("203.0.113.42");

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
    expect(body).toContain("turbostart:theme");
    expect(body).toContain("turbostart:activity");
    expect(body).toContain("https://turbostart.dev/?start=1");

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

  test("renders edge status pages with an inline empty favicon inside head", async () => {
    const res = renderStatusPage({
      status: 401,
      title: "Sign in required",
      message: "Pair your client to access this workspace.",
    });

    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");

    const html = await res.text();
    const head = html.match(/<head>([\s\S]*?)<\/head>/)?.[1];
    expect(head).toContain('<link rel="icon" href="data:,">');
  });

  test("answers GET and HEAD /robots.txt for private tenants at the edge without touching demos or other routes", async () => {
    const privateRoute: TenantRouteRecord = {
      handle: "jake",
      orgSlug: "acme",
      spriteName: "ts-jake",
      spriteUrl: "https://ts-jake.sprites.app",
      status: "active",
      updatedAt: "2026-12-26T00:00:00Z",
    };

    const getRes = privateTenantRobotsResponse(
      new Request("https://jake.turbostart.dev/robots.txt"),
      privateRoute,
    );
    expect(getRes).toBeDefined();
    expect(getRes?.status).toBe(200);
    expect(getRes?.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(getRes?.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(await getRes?.text()).toBe("User-agent: *\nDisallow: /\n");

    const headRes = privateTenantRobotsResponse(
      new Request("https://jake.turbostart.dev/robots.txt", { method: "HEAD" }),
      privateRoute,
    );
    expect(headRes).toBeDefined();
    expect(headRes?.status).toBe(200);
    expect(headRes?.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(headRes?.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(headRes?.body).toBeNull();
    expect(await headRes?.text()).toBe("");

    expect(
      privateTenantRobotsResponse(
        new Request("https://jake.turbostart.dev/robots.txt", { method: "OPTIONS" }),
        privateRoute,
      ),
    ).toBeUndefined();

    const demoWithToken: TenantRouteRecord = {
      ...privateRoute,
      handle: "studio",
      publicDemo: true,
      demoBearerToken: "demo-ro-secret",
    };
    const demoWithoutToken: TenantRouteRecord = {
      ...privateRoute,
      handle: "studio",
      publicDemo: true,
    };
    expect(
      privateTenantRobotsResponse(
        new Request("https://studio.turbostart.dev/robots.txt"),
        demoWithToken,
      ),
    ).toBeUndefined();
    expect(
      privateTenantRobotsResponse(
        new Request("https://studio.turbostart.dev/robots.txt"),
        demoWithoutToken,
      ),
    ).toBeUndefined();

    for (const path of ["/robots.txt/extra", "/pair", "/"]) {
      expect(
        privateTenantRobotsResponse(
          new Request(`https://jake.turbostart.dev${path}`),
          privateRoute,
        ),
      ).toBeUndefined();
    }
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
    expect(
      await verifyStripeSignature(payload, `t=${ts},v1=${sigHex}`, secret, nowMs + 400_000),
    ).toBe(false);
  });
});

describe("control API auth & routes", () => {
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
    const { sqlite, db: d1 } = testDatabase();
    try {
      sqlite.exec(
        `INSERT INTO warm_sprites (sprite_name, package, sprite_url, t3_version, baseline_checkpoint_id, status, created_at)
         VALUES ('ts-pool-aaaa', 't3code', 'https://ts-pool-aaaa.sprites.app', 't3 v0.1.15', 'v2', 'ready', '2026-12-11T00:00:00Z')`,
      );

      const claims = await Promise.all([claimWarmSprite(d1, "alice"), claimWarmSprite(d1, "bob")]);
      const claimed = claims.filter((item) => item !== null);
      expect(claimed).toHaveLength(1);
      expect(claimed[0]?.sprite_name).toBe("ts-pool-aaaa");
      expect(claimed[0]?.status).toBe("claimed");
    } finally {
      sqlite.close();
    }
  });

  test("desktop uploads and previews use signed T3 URLs without a session cookie", async () => {
    const base = "https://private.turbostart.dev";
    const token = `eyJ${"a".repeat(120)}.${"b".repeat(43)}`;
    const upload = `/api/attachments/upload/${token}`;
    const asset = `/api/assets/${token}/sample%20list.csv`;
    const origin = "t3code://app";
    const csv = "name,count\nitem,4\n";
    const post = new Request(base + upload, {
      method: "POST",
      headers: { origin, "content-type": "text/csv" },
      body: csv,
    });
    expect(shouldAllowTenantRequest(post)).toBe(true);
    expect(isAllowedPublicDemoRequest(post)).toBe(false);
    const upstream = buildUpstreamRequest(post, "https://example.sprites.app");
    expect(new URL(upstream.url).pathname).toBe(upload);
    expect(upstream.headers.get("origin")).toBe(origin);
    expect(await upstream.text()).toBe(csv);
    expect(shouldAllowTenantRequest(new Request(base + asset))).toBe(true);

    for (const [path, method] of [
      [upload, "POST"],
      [asset, "GET"],
    ] as const) {
      const preflight = (verb: string, headers: Record<string, string>) =>
        new Request(base + path, {
          method: "OPTIONS",
          headers: { ...headers, "access-control-request-method": verb },
        });
      expect(shouldAllowTenantRequest(preflight(method, { origin }))).toBe(true);
      expect(shouldAllowTenantRequest(preflight(method, {}))).toBe(true);
      expect(shouldAllowTenantRequest(preflight("DELETE", {}))).toBe(false);
      expect(shouldAllowTenantRequest(new Request(base + path, { method: "OPTIONS" }))).toBe(false);
    }
    for (const [path, method] of [
      [upload, "GET"],
      [asset, "POST"],
      [upload.slice(0, -1), "POST"],
      [upload + "/other", "POST"],
      [asset + "/other", "GET"],
      ["/api/assets/plain/sample.csv", "GET"],
      ["/api/attachments/upload/unsigned", "POST"],
    ] as const) {
      expect(shouldAllowTenantRequest(new Request(base + path, { method }))).toBe(false);
    }
  });

  test("desktop reconnect can preflight a WebSocket ticket but still needs credentials to mint one", () => {
    const base = "https://private.turbostart.dev/api/auth/websocket-ticket";
    const preflight = (suffix: string, method = "POST") =>
      new Request(base + suffix, {
        method: "OPTIONS",
        headers: {
          "access-control-request-method": method,
          "access-control-request-headers": "authorization,dpop",
        },
      });
    for (const suffix of ["", "/rpc", "/media"]) {
      expect(isTenantAuthHandshakeRequest(preflight(suffix))).toBe(true);
      expect(shouldAllowTenantRequest(preflight(suffix))).toBe(true);
      expect(shouldAllowTenantRequest(new Request(base + suffix, { method: "POST" }))).toBe(false);
    }
    expect(shouldAllowTenantRequest(preflight("/other"))).toBe(false);
    expect(shouldAllowTenantRequest(preflight("/rpc", "GET"))).toBe(false);
    const browser = preflight("/rpc");
    browser.headers.set("origin", "https://app.example.com");
    expect(shouldAllowTenantRequest(browser)).toBe(true);
    expect(shouldAllowTenantRequest(new Request(base + "/rpc", { method: "OPTIONS" }))).toBe(false);
  });

  test("edge wake-protection gate blocks unauthenticated scanners while allowing paired sessions and pairing routes", () => {
    expect(shouldAllowTenantRequest(new Request("https://clutchd.turbostart.dev/"))).toBe(false);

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
          headers: { cookie: "t3_session_abc123=0123456789abcdef0123456789abcdef" },
        }),
      ),
    ).toBe(true);
    expect(
      shouldAllowTenantRequest(
        new Request("https://clutchd.turbostart.dev/", {
          headers: { cookie: "t3_session_=1" },
        }),
      ),
    ).toBe(false);
    expect(
      shouldAllowTenantRequest(
        new Request("https://clutchd.turbostart.dev/", {
          headers: { authorization: "x" },
        }),
      ),
    ).toBe(false);
    expect(
      shouldAllowTenantRequest(
        new Request("https://clutchd.turbostart.dev/", {
          headers: { dpop: "invalid" },
        }),
      ),
    ).toBe(false);
    expect(
      shouldAllowTenantRequest(
        new Request("https://clutchd.turbostart.dev/secret", {
          headers: { referer: "https://clutchd.turbostart.dev/pair" },
        }),
      ),
    ).toBe(false);
    expect(
      shouldAllowTenantRequest(new Request("https://clutchd.turbostart.dev/api/auth/unknown")),
    ).toBe(false);
    expect(
      shouldAllowTenantRequest(new Request("https://clutchd.turbostart.dev/oauth/token")),
    ).toBe(false);
    expect(
      shouldAllowTenantRequest(
        new Request("https://clutchd.turbostart.dev/ws?orchestrationProtocol=2", {
          headers: { authorization: "Bearer some-mobile-token-12345" },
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
        new Request("https://clutchd.turbostart.dev/ws?token=1", {
          headers: { upgrade: "websocket" },
        }),
      ),
    ).toBe(false);
    expect(
      shouldAllowTenantRequest(
        new Request("https://clutchd.turbostart.dev/ws", {
          headers: { upgrade: "websocket" },
        }),
      ),
    ).toBe(false);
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
    globalThis.fetch = mockFetch(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = init?.method ?? "GET";
      const body = init?.body instanceof URLSearchParams ? init.body.toString() : undefined;
      calls.push({ url, method, body });

      if (method === "GET") {
        return new Response(
          JSON.stringify({
            items: {
              data: [
                { id: "si_item_1", quantity: 2, price: { id: "price_personal" } },
                { id: "si_dev", quantity: 1, price: { id: "price_dev" } },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ id: "sub_123" }), { status: 200 });
    }, originalFetch);

    try {
      const inc = await syncTeamStripeQuantity({
        line: { priceId: "price_personal", quantity: 3 },
        stripeApiKey: "rk_test_123",
        stripeSubscriptionId: "sub_123",
        nextQuantity: 3,
      });
      expect(inc.action).toBe("incremented");
      expect(inc.quantity).toBe(3);
      expect(calls[1]?.body).toContain("items%5B0%5D%5Bquantity%5D=3");
      expect(calls[1]?.body).toContain("proration_behavior=create_prorations");

      const dec = await syncTeamStripeQuantity({
        line: { priceId: "price_personal", quantity: 1 },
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

  const stripePrices = {
    starter: { personal: "price_personal", business: "price_team" },
    standard: { personal: "price_dev", business: "price_team_dev" },
    pro: { personal: "price_power", business: "price_team_power" },
  };

  test("only a healthy upgrade replaces the previous golden checkpoint", async () => {
    const { sqlite, db: d1 } = testDatabase();
    const name = "ts-golden-t3code";
    sqlite.exec(
      `INSERT INTO golden_checkpoints (package,sprite_name,checkpoint_id,version,updated_at) VALUES ('t3code','${name}','v4','t3 v0.1.15','now')`,
    );
    const client = new Sprites2Client("test");
    const originalFetch = globalThis.fetch;
    let healthy = false;
    let restarts = 0;
    let checkpoints = 0;
    globalThis.fetch = mockFetch(async (input) => {
      const url = new URL(String(input));
      const action = url.pathname.split("/").at(-1);
      if (action === name) return Response.json({ id: name, name });
      if (action === "restart") restarts++;
      if (action === "exec") {
        const cmd = url.searchParams.getAll("cmd");
        if (cmd[0] === "bash") expect(cmd[2]).toContain(`T3CODE_VERSION=${GOLDEN_T3_VERSION}`);
        return Response.json({
          type: "exec",
          exit_status: cmd[0] === "python3" && !healthy ? 1 : 0,
        });
      }
      if (action === "checkpoint") {
        checkpoints++;
        return Response.json({ type: "info", data: "  ID: v5" });
      }
      return Response.json({});
    }, originalFetch);
    try {
      await expect(ensureGoldenSprites2Checkpoint(d1, client)).rejects.toThrow("health");
      expect(sqlite.query("SELECT checkpoint_id FROM golden_checkpoints").get()).toEqual({
        checkpoint_id: "v4",
      });
      expect(checkpoints).toBe(0);
      healthy = true;
      const upgraded = await ensureGoldenSprites2Checkpoint(d1, client);
      expect(upgraded).toEqual({
        spriteName: name,
        checkpointId: "v5",
        version: `t3 v${GOLDEN_T3_VERSION}`,
      });
      expect(await ensureGoldenSprites2Checkpoint(d1, client)).toEqual(upgraded);
      expect(restarts).toBe(2);
      expect(checkpoints).toBe(1);
      sqlite.run("UPDATE golden_checkpoints SET build_hash='older-hosting-code'");
      await ensureGoldenSprites2Checkpoint(d1, client);
      expect(checkpoints).toBe(2);
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });

  test("a paid setup uses the published image, reuses its fork on retry and sends one ready email", async () => {
    const { sqlite, db: d1 } = testDatabase();
    sqlite.exec(`
      INSERT INTO organizations
        (id,slug,name,kind,owner_email,stripe_subscription_id,subscription_status,created_at,updated_at)
        VALUES ('org','acme','Acme','personal','owner@example.org','sub','active','now','now');
      INSERT INTO golden_checkpoints (package,sprite_name,checkpoint_id,version,updated_at) VALUES ('t3code','golden','v1','t3 v0.1.15','now');
      INSERT INTO subscription_checkouts (id,org_id,stripe_session_id,created_at,paid_at)
        VALUES ('paid','org','cs_paid','now','now');
      INSERT INTO onboarding_sessions
        (id,access_token,handle,display_name,owner_email,org_slug,machine_tier,stripe_session_id,promo_code,status,created_at,updated_at)
        VALUES ('paid','token','devbox','Dev','owner@example.org','acme','standard','cs_paid',NULL,'creating_sprite','now','now'),
               ('gift','token','giftbox','Gift','owner@example.org','acme','starter',NULL,'INVITE','creating_sprite','now','now');
    `);
    const { kv, store: kvStore } = testKv();
    const deps = {
      db: d1,
      kv,
      adminToken: "test",
      stage: "test",
      baseDomain: "turbostart.dev",
      sprites2ApiToken: "test",
      flyOrg: "test",
      resendApiKey: "test",
    };
    const ownerCookie = await legacyCookie(d1, "owner@example.org");
    const retry = (cookie?: string) => {
      const headers = new Headers({
        origin: "https://turbostart.dev",
        "content-type": "application/json",
      });
      if (cookie) headers.set("cookie", cookie);
      return handleControlRequest(
        new Request("https://api.turbostart.dev/api/public/onboarding/paid/actions", {
          method: "POST",
          headers,
          body: JSON.stringify({ token: "token", action: "retry" }),
        }),
        deps,
      );
    };
    const originalFetch = globalThis.fetch;
    const emails: string[] = [];
    const forks: string[] = [];
    const sprite = (name: string) => ({ id: name, name, url: `https://${name}.sprites.app` });
    let configurations = 0;
    const standbyServices: Schema.JsonObject[] = [];
    const standbyBySprite = new Map<string, Schema.JsonObject>();
    const deletedServices: string[] = [];
    const sleepPolicies: Schema.JsonObject[] = [];
    globalThis.fetch = mockFetch(async (input, init) => {
      const url = new URL(String(input));
      const parts = url.pathname.split("/");
      const name = parts.at(-1)!;
      if (url.hostname === "api.resend.com") emails.push(String(init?.body));
      if (name === "fork") {
        const { new_sprite_name } = Schema.decodeUnknownSync(Schema.fromJsonString(ForkSpriteBody))(
          String(init?.body),
        );
        forks.push(new_sprite_name);
        return Response.json({ sprite: sprite(new_sprite_name) });
      }
      if (init?.method === "DELETE" && url.pathname.includes("/services/")) {
        deletedServices.push(name);
        return new Response(null, { status: 204 });
      }
      if (init?.method === "PUT" && !url.pathname.endsWith("/fs/write")) {
        const body = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(
          String(init.body),
        );
        if (name === "idle") {
          standbyServices.push(body);
          const spriteKey = parts[parts.indexOf("sprites") + 1]!;
          standbyBySprite.set(spriteKey, body);
        } else if ("labels" in body) {
          if (++configurations === 1) return new Response(null, { status: 503 });
        } else sleepPolicies.push(body);
      }
      if (name === "exec") {
        const script = url.searchParams.getAll("cmd").join(" ");
        if (script.includes("host-proxy")) {
          return Response.json({ type: "exec", stdout: "3774\n", exit_status: 0 });
        }
        if (script.includes("echo started")) {
          return Response.json({ type: "exec", stdout: "started\n", exit_status: 0 });
        }
        if (script.includes("echo pending")) {
          return Response.json({ type: "exec", stdout: "0\n", exit_status: 0 });
        }
        if (script.includes("READY_OK")) {
          return Response.json({ type: "exec", stdout: "READY_OK\n", exit_status: 0 });
        }
        return Response.json({
          type: "exec",
          stdout: JSON.stringify({ credential: "fake", expiresAt: "2030-01-01" }),
          exit_status: 0,
        });
      }
      if (name === "checkpoint") return Response.json({ type: "complete" });
      if (name === "checkpoints") {
        const comment = "baseline (t3 v0.1.15)";
        return Response.json([
          { id: "v1", comment },
          { id: "v2", comment },
          { id: "v3", comment: "unrelated" },
        ]);
      }
      if (!init?.method || init.method === "GET") {
        const installedIdle = standbyBySprite.get(name);
        return forks.includes(name)
          ? Response.json({
              ...sprite(name),
              config: { auto_idle: "suspend", idle_timeout_ms: 60_000 },
              services: installedIdle
                ? {
                    idle: {
                      ...installedIdle,
                      exposure: "authenticated",
                      grants: [],
                      public_url: `https://idle--${name}--default--test.sprites.app`,
                    },
                  }
                : {},
            })
          : new Response(null, { status: 404 });
      }
      return Response.json({});
    }, originalFetch);
    try {
      const failed = await runFullProvisioning("paid", deps);
      expect(failed.status).toBe("failed");
      expect(failed.sprite_name).toBe(forks[0]!);
      expect(emails).toHaveLength(0);
      sqlite.exec("INSERT INTO billing_locks VALUES ('org', 'updating', unixepoch() + 60)");
      expect((await retry()).status).toBe(403);
      expect((await retry(ownerCookie)).status).toBe(409);
      expect(configurations).toBe(1);
      sqlite.exec("UPDATE billing_locks SET expires_at = unixepoch() - 1");
      expect(await (await retry(ownerCookie)).json()).toMatchObject({
        ok: true,
        session: { status: "ready" },
      });
      expect((await retry(ownerCookie)).status).toBe(409);
      expect(forks).toHaveLength(1);
      expect(configurations).toBe(2);
      expect(standbyServices).toMatchObject([
        {
          endpoint: { port: 3792, protocol: "http" },
          process: {
            argv: [
              "env",
              "HOME=/home/sprite",
              "RELAY_PORT=3792",
              "RELAY_T3_PORT=3774",
              "TURBOSTART_BASE_DOMAIN=turbostart.dev",
              "TURBOSTART_WAKE_HANDLE=devbox",
              "TURBOSTART_WAKE_DOMAIN=turbostart.dev",
              "/home/sprite/.turbostart/idle-relay",
            ],
          },
        },
      ]);
      expect(deletedServices).toEqual(["turbostart-keepalive"]);
      expect(JSON.parse(kvStore.get(`standby:${forks[0]}`) ?? "{}").relayHost).toBe(
        `idle--${forks[0]}--default--test.sprites.app`,
      );
      // Re-registering the same Sprite via admin instances endpoint preserves originSecret and standby KV.
      const beforeOriginSecret = JSON.parse(kvStore.get("route:devbox") ?? "{}").originSecret;
      expect(beforeOriginSecret).toBeTruthy();
      const reReg = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/orgs/acme/instances", {
          method: "POST",
          headers: {
            authorization: "Bearer test",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            handle: "devbox",
            displayName: "Dev",
            ownerEmail: "owner@example.org",
            spriteName: forks[0],
            spriteUrl: `https://${forks[0]}.sprites.app`,
          }),
        }),
        deps,
      );
      expect(reReg.status).toBe(201);
      const reRegBody = JSON.stringify(await reReg.json());
      expect(reRegBody).not.toContain("originSecret");
      expect(reRegBody).not.toContain("demoBearerToken");
      expect(reRegBody).not.toContain(beforeOriginSecret);
      expect(JSON.parse(kvStore.get("route:devbox") ?? "{}").originSecret).toBe(beforeOriginSecret);
      expect(JSON.parse(kvStore.get(`standby:${forks[0]}`) ?? "{}").relayHost).toBe(
        `idle--${forks[0]}--default--test.sprites.app`,
      );
      expect(sleepPolicies).toEqual([
        { config: { auto_idle: "suspend", idle_timeout_ms: 60_000 } },
      ]);
      expect(
        sqlite.query("SELECT last_checkpoint_id FROM instances WHERE handle = 'devbox'").get(),
      ).toEqual({
        last_checkpoint_id: "v2",
      });
      expect(emails).toHaveLength(1);
      expect(emails[0]).toContain("/dashboard?connect=devbox");

      sqlite.exec("UPDATE organizations SET subscription_status = 'canceled'");
      expect((await runFullProvisioning("gift", deps)).status).toBe("ready");
      expect(standbyServices).toHaveLength(2);
      expect(sleepPolicies).toHaveLength(2);
      expect(sqlite.query("SELECT subscription_status FROM organizations").get()).toEqual({
        subscription_status: "canceled",
      });
      expect(emails).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });

  test("tearing down one handle keeps the organization and its other servers", async () => {
    const { sqlite, db: d1 } = testDatabase();
    const { kv } = testKv();
    const originalFetch = globalThis.fetch;
    try {
      sqlite.exec(`
        PRAGMA foreign_keys = ON;
        INSERT INTO organizations (id, slug, name, kind, owner_email, created_at, updated_at)
        VALUES ('org', 'acme', 'Acme', 'business', 'owner@example.com', 'now', 'now');
        INSERT INTO instances (id, org_id, owner_email, handle, display_name, provider, sprite_name,
                               sprite_url, public_url, created_at, updated_at)
        VALUES ('1', 'org', 'owner@example.com', 'acme', 'First', 'fly-sprite-v2', 'ts-acme', '', '', 'now', 'now'),
               ('2', 'org', 'owner@example.com', 'other', 'Second', 'fly-sprite-v2', 'ts-other', '', '', 'now', 'now');
      `);

      const deletedSprites: Array<string> = [];
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request) => {
          deletedSprites.push(String(input));
          return new Response(null, { status: 204 });
        },
        { preconnect: originalFetch.preconnect },
      );

      const response = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/instances/acme/teardown", {
          method: "DELETE",
          headers: { authorization: "Bearer admin-secret" },
        }),
        {
          kv,
          db: d1,
          adminToken: "admin-secret",
          sprites2ApiToken: "s2-token",
          stage: "test",
          baseDomain: "turbostart.dev",
        },
      );
      expect(response.status).toBe(200);
      expect(deletedSprites).toEqual(["https://api.sprites.dev/v1/sprites/ts-acme"]);
      expect(sqlite.query("SELECT handle FROM instances").all()).toEqual([{ handle: "other" }]);
      expect(sqlite.query("SELECT slug FROM organizations").get()).toEqual({ slug: "acme" });
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });

  test("admin teardown enforces stage isolation, matches provider credentials, and preserves KV/D1 on failure", async () => {
    const { sqlite, db: d1 } = testDatabase();
    const { kv, store } = testKv();
    const originalFetch = globalThis.fetch;
    try {
      sqlite.exec(`
        PRAGMA foreign_keys = ON;
        INSERT INTO organizations (id, slug, name, kind, owner_email, created_at, updated_at)
        VALUES ('org', 'acme', 'Acme', 'business', 'owner@example.com', 'now', 'now');
        INSERT INTO instances (id, org_id, owner_email, handle, display_name, provider, sprite_name,
                               sprite_url, public_url, created_at, updated_at)
        VALUES ('1', 'org', 'owner@example.com', 'acme', 'First', 'fly-sprite-v2', 'ts-acme-1234abcd', '', '', 'now', 'now'),
               ('2', 'org', 'owner@example.com', 'legacy', 'Legacy', 'fly-sprite', 'ts-legacy', '', '', 'now', 'now');
      `);
      store.set(
        "route:acme",
        JSON.stringify({
          handle: "acme",
          orgSlug: "acme",
          spriteName: "ts-acme-1234abcd",
          spriteUrl: "https://ts-acme-1234abcd.sprites.app",
          status: "active",
          updatedAt: "now",
        }),
      );

      // Missing all backend credentials fails closed with 503.
      const missingCreds = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/instances/acme/teardown", {
          method: "DELETE",
          headers: { authorization: "Bearer admin-secret" },
        }),
        { kv, db: d1, adminToken: "admin-secret", stage: "prod", baseDomain: "turbostart.dev" },
      );
      expect(missingCreds.status).toBe(503);
      expect(store.has("route:acme")).toBe(true);

      // Mismatched provider credentials (fly-sprite row with only sprites2ApiToken) fails closed with 503.
      const wrongBackend = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/instances/legacy/teardown", {
          method: "DELETE",
          headers: { authorization: "Bearer admin-secret" },
        }),
        {
          kv,
          db: d1,
          adminToken: "admin-secret",
          sprites2ApiToken: "s2-token",
          stage: "prod",
          baseDomain: "turbostart.dev",
        },
      );
      expect(wrongBackend.status).toBe(503);
      expect(
        sqlite.query("SELECT handle FROM instances WHERE handle = 'legacy'").all(),
      ).toHaveLength(1);

      // Canary teardown refuses cross-stage prod sprite names and falls back to ts-canary-<handle> when empty.
      const crossStage = await handleControlRequest(
        new Request("https://api.canary.turbostart.dev/api/instances/acme/teardown", {
          method: "DELETE",
          headers: { authorization: "Bearer admin-secret" },
        }),
        {
          kv,
          db: d1,
          adminToken: "admin-secret",
          sprites2ApiToken: "s2-token",
          stage: "staging",
          baseDomain: "turbostart.dev",
        },
      );
      expect(crossStage.status).toBe(409);
      expect(store.has("route:acme")).toBe(true);

      const deletedUrls: Array<string> = [];
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request) => {
          const url = String(input);
          deletedUrls.push(url);
          if (url.endsWith("/ts-canary-ghost")) return new Response(null, { status: 404 });
          return new Response("fly down", { status: 500 });
        },
        { preconnect: originalFetch.preconnect },
      );

      const canaryEmpty = await handleControlRequest(
        new Request("https://api.canary.turbostart.dev/api/instances/ghost/teardown", {
          method: "DELETE",
          headers: { authorization: "Bearer admin-secret" },
        }),
        {
          kv,
          db: d1,
          adminToken: "admin-secret",
          sprites2ApiToken: "s2-token",
          stage: "staging",
          baseDomain: "turbostart.dev",
        },
      );
      expect(canaryEmpty.status).toBe(200);
      expect(deletedUrls).toEqual(["https://api.sprites.dev/v1/sprites/ts-canary-ghost"]);

      // Upstream 500 preserves KV route and D1 rows.
      const response = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/instances/acme/teardown", {
          method: "DELETE",
          headers: { authorization: "Bearer admin-secret" },
        }),
        {
          kv,
          db: d1,
          adminToken: "admin-secret",
          sprites2ApiToken: "s2-token",
          stage: "prod",
          baseDomain: "turbostart.dev",
        },
      );
      expect(response.status).toBe(502);
      expect(store.has("route:acme")).toBe(true);
      expect(sqlite.query("SELECT handle FROM instances WHERE handle = 'acme'").all()).toEqual([
        { handle: "acme" },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });

  test("teammate assignment, server spin-down deletion, and Prometheus admin metrics", async () => {
    const { sqlite, db: d1 } = testDatabase();

    const deletedKvKeys: string[] = [];
    const { kv } = testKv({
      onDelete: (key) => {
        deletedKvKeys.push(key);
      },
    });

    const scheduled: Array<Promise<void>> = [];
    const deps: ControlPlaneDeps = {
      kv,
      db: d1,
      adminToken: "admin-secret",
      stage: "test",
      baseDomain: "turbostart.dev",
      scheduleBackground: (task) => {
        // Swallow background errors in offline unit test where no Fly token is set.
        scheduled.push(
          task.then(
            () => undefined,
            () => undefined,
          ),
        );
      },
    };

    const cookiePair = await legacyCookie(d1, "admin@acme.example", deps.stage);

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
    const { team } = Schema.decodeUnknownSync(TeamCreatedResponse)(await teamRes.json());
    expect(team.slug).toBe("acmeinc");

    const placeOrder = async (cookie: string, handle: string, assigneeEmail?: string) => {
      const original = globalThis.fetch;
      globalThis.fetch = mockFetch(async (url) => {
        if (!String(url).startsWith("https://api.stripe.com/v1/subscriptions/sub_example"))
          throw new Error("Offline VM");
        return Response.json({ id: "sub_example", status: "active", items: { data: [] } });
      }, original);
      try {
        const res = await handleControlRequest(
          new Request(`https://api.turbostart.dev/api/teams/${team.slug}/servers`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              cookie,
              origin: "https://turbostart.dev",
            },
            body: JSON.stringify({ handle, assigneeEmail, confirmProration: true }),
          }),
          { ...deps, stripeApiKey: "rk_test_example", stripePrices, sprites2ApiToken: "test" },
        );
        await Promise.all(scheduled);
        return res;
      } finally {
        globalThis.fetch = original;
      }
    };
    sqlite.run(
      "UPDATE organizations SET stripe_subscription_id='sub_example',subscription_status='active' WHERE id=?",
      [team.id],
    );
    const assignRes = await placeOrder(cookiePair, "alexbox", "alex@acme.example");
    expect(assignRes.status).toBe(201);
    const assignPayload = Schema.decodeUnknownSync(AssignServerResponse)(await assignRes.json());
    expect(assignPayload.assigneeEmail).toBe("alex@acme.example");
    expect(assignPayload.shareText).toContain("https://alexbox.turbostart.dev");
    const memberRow = Schema.decodeUnknownSync(Schema.NullOr(RoleRow))(
      sqlite
        .query("SELECT role FROM members WHERE org_id = ? AND email = ?")
        .get(team.id, "alex@acme.example"),
    );
    expect(memberRow?.role).toBe("member");

    // Previously comped servers remain removable without changing a subscription.
    sqlite.exec(
      "UPDATE onboarding_sessions SET promo_code='LEGACY',status='ready',sprite_name='ts-alexbox' WHERE handle='alexbox'",
    );
    // Seed a live instance and verify Prometheus metrics + spin-down deletion.
    sqlite.exec(
      `INSERT INTO instances (id, org_id, owner_email, handle, display_name, provider, machine_tier, sprite_name, sprite_url, public_url, status, created_at, updated_at)
       VALUES ('inst-1', '${team.id}', 'alex@acme.example', 'alexbox', 'alexbox', 'fly-sprite-v2', 'starter', 'ts-alexbox', 'https://ts-alexbox.sprites.app', 'https://alexbox.turbostart.dev', 'running', '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z')`,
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

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch(async (input, init) => {
      expect(String(input)).toBe("https://api.sprites.dev/v1/sprites/ts-alexbox");
      expect(init?.method).toBe("DELETE");
      return Response.json({});
    }, originalFetch);
    try {
      const deleteRes = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/servers/alexbox", {
          method: "DELETE",
          headers: { cookie: cookiePair, origin: "https://turbostart.dev" },
        }),
        { ...deps, sprites2ApiToken: "test" },
      );
      expect(deleteRes.status).toBe(200);
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(deletedKvKeys).toContain("route:alexbox");
    const remaining = sqlite.query("SELECT id FROM instances WHERE handle = 'alexbox'").get();
    expect(remaining).toBeNull();

    // Ordinary member can self-provision when workspace policy allows it.
    const alexCookie = await legacyCookie(d1, "alex@acme.example", deps.stage);
    expect((await placeOrder(alexCookie, "alexself")).status).toBe(201);
    sqlite.close();
  });

  test("legacy invite payloads cannot silently turn a free order into a paid charge", async () => {
    const { sqlite, db: d1 } = testDatabase();
    const deps = {
      kv: testKv().kv,
      db: d1,
      adminToken: "test",
      stage: "test",
      baseDomain: "turbostart.dev",
      stripeApiKey: "rk_test_example",
      stripePrices,
      stripePortalConfigId: "bpc_test",
      stripeWebhookSecret: "whsec_test",
      sprites2ApiToken: "test",
      resendApiKey: "test",
    };
    const cookie = await legacyCookie(d1, "owner@example.com");
    const original = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = mockFetch(async () => {
      requests++;
      return new Response(null, { status: 503 });
    }, original);
    try {
      sqlite.exec(
        "UPDATE organizations SET stripe_subscription_id='sub_existing',subscription_status='active'",
      );
      const legacyPayloads: readonly Schema.JsonObject[] = [
        { promoCode: "OLD" },
        { useInvite: true },
      ];
      for (const old of legacyPayloads) {
        for (const [path, body] of [
          ["public/signup", { handle: "former", email: "owner@example.com", ...old }],
          ["teams/owner/servers", { handle: "former", confirmProration: true, ...old }],
        ] as const) {
          const res = await handleControlRequest(
            new Request("https://api.turbostart.dev/api/" + path, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                origin: "https://turbostart.dev",
                cookie,
              },
              body: JSON.stringify(body),
            }),
            deps,
          );
          expect(res.status).toBe(400);
        }
      }
      expect(requests).toBe(0);
      expect(sqlite.query("SELECT count(*) AS n FROM onboarding_sessions").get()).toEqual({ n: 0 });
    } finally {
      globalThis.fetch = original;
      sqlite.close();
    }
  });

  test("public signup requires a verified address and reuses its reserved checkout", async () => {
    const { sqlite, db: d1 } = testDatabase();
    const deps = {
      kv: testKv().kv,
      db: d1,
      adminToken: "test",
      stage: "test",
      baseDomain: "turbostart.dev",
      stripeApiKey: "rk_test_example",
      stripeWebhookSecret: "whsec_example",
      stripePrices,
      stripePortalConfigId: "bpc_example",
      resendApiKey: "test",
      sprites2ApiToken: "test",
    };
    const email = "first@example.com";
    const origin = "https://turbostart.dev";
    const request = (path: string, body?: Schema.Json, cookie = "") =>
      new Request("https://api.turbostart.dev/api/" + path, {
        method: body !== undefined ? "POST" : "GET",
        headers: { cookie, origin, "content-type": "application/json" },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    const closed = { ...deps, stripeWebhookSecret: undefined };
    for (const address of [email, email.toUpperCase()]) {
      const launch = await handleControlRequest(
        request("public/launch-request", { email: address }),
        closed,
      );
      expect(launch.status).toBe(200);
    }
    expect(sqlite.query("SELECT count(*) AS total FROM launch_requests").get()).toEqual({
      total: 1,
    });
    const signup = (cookie?: string, machineTier?: string) =>
      request(
        "public/signup",
        machineTier !== undefined
          ? { email, machineTier, handle: "myoffice", returnOrigin: "https://wrong.example" }
          : { email, handle: "myoffice", returnOrigin: "https://wrong.example" },
        cookie,
      );
    expect((await handleControlRequest(signup(), closed)).status).toBe(503);
    const beforeSignIn = await handleControlRequest(signup(), deps);
    expect(beforeSignIn.status).toBe(401);
    expect(beforeSignIn.headers.has("set-cookie")).toBe(false);
    const cookie = await legacyCookie(d1, email, deps.stage);
    expect((await handleControlRequest(signup(), deps)).status).toBe(401);
    expect(
      (await handleControlRequest(signup(cookie), { ...deps, testEmails: ["someone@example.com"] }))
        .status,
    ).toBe(403);
    const originalFetch = globalThis.fetch;
    let created = 0;
    let order = new URLSearchParams();
    globalThis.fetch = mockFetch(async (_url, init) => {
      if (String(_url).endsWith("/expire")) return Response.json({ status: "expired" });
      if (init?.method === "POST") {
        created++;
        if (init.body instanceof URLSearchParams) order = init.body;
      }
      return Response.json({
        id: "cs_test_personal_" + created,
        status: "open",
        url: "https://checkout.stripe.com/c/pay/test",
      });
    }, originalFetch);
    try {
      expect((await handleControlRequest(signup(cookie), deps)).status).toBe(201);
      expect(order.get("success_url")).toBe(
        origin + "/dashboard?checkout=success&session_id={CHECKOUT_SESSION_ID}",
      );
      expect(order.get("line_items[0][price]")).toBe("price_personal");
      expect(order.get("customer_email")).toBe(email);
      const availability = (session?: string) =>
        handleControlRequest(
          request("public/availability?handle=myoffice", undefined, session),
          deps,
        );
      expect(await (await availability()).json()).toMatchObject({ available: false });
      expect(await (await availability(cookie)).json()).toMatchObject({ available: true });
      expect((await handleControlRequest(signup(cookie), deps)).status).toBe(200);
      expect(created).toBe(1);
      expect((await handleControlRequest(signup(cookie, "unknown"), deps)).status).toBe(400);
      for (const [tier, price] of [
        ["standard", "price_dev"],
        ["pro", "price_power"],
      ] as const) {
        expect((await handleControlRequest(signup(cookie, tier), deps)).status).toBe(201);
        expect(order.get("line_items[0][price]")).toBe(price);
        expect(order.get("cancel_url")).toContain("tier=" + tier);
        expect(
          sqlite
            .query("SELECT machine_tier FROM onboarding_sessions WHERE handle='myoffice'")
            .get(),
        ).toEqual({ machine_tier: tier });
      }
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });

  test("enforces payment before multi-server provisioning and protects team deletion", async () => {
    const { sqlite, db: d1 } = testDatabase();
    const { kv, store } = testKv();

    const deps = {
      kv,
      db: d1,
      adminToken: "admin-secret",
      stripeApiKey: "rk_test_123",
      stripePrices,
      stripeWebhookSecret: "whsec_test",
      stripePortalConfigId: "bpc_test",
      resendApiKey: "test",
      stage: "test",
      baseDomain: "turbostart.dev",
    };

    const cookiePair = await legacyCookie(d1, "owner@acme.example", deps.stage);

    // Cannot delete the only workspace on the account.
    const dash = Schema.decodeUnknownSync(DashboardTeamsListResponse)(
      await (
        await handleControlRequest(
          new Request("https://api.turbostart.dev/api/dashboard", {
            headers: { cookie: cookiePair, origin: "https://turbostart.dev" },
          }),
          deps,
        )
      ).json(),
    );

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
    const { team } = Schema.decodeUnknownSync(TeamCreatedResponse)(await teamRes.json());
    expect(team.subscriptionStatus).toBe("inactive");

    let checkoutBody = "";
    let paymentStatus = "unpaid";
    let priceId = "price_team_dev";
    let unitAmount = 3200;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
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
      if (url.includes("/v1/subscriptions/sub_test_1")) {
        return Response.json({ status: "active", customer: "cus_test_1" });
      }
      if (url.includes("/v1/checkout/sessions/cs_test_batch")) {
        return new Response(
          JSON.stringify({
            id: "cs_test_batch",
            status: "complete",
            payment_status: paymentStatus,
            customer: "cus_test_1",
            livemode: false,
            mode: "subscription",
            line_items: {
              data: [
                { quantity: 2, price: { id: priceId, currency: "usd", unit_amount: unitAmount } },
              ],
            },
            subscription: { id: "sub_test_1", status: "active" },
            metadata: {
              orgSlug: team.slug,
              onboardingId: new URLSearchParams(checkoutBody).get("metadata[onboardingId]"),
            },
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    }, originalFetch);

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
            machineTier: "standard",
            servers: [
              { handle: "boxone", assigneeEmail: "one@acme.example" },
              { handle: "boxtwo", assigneeEmail: "two@acme.example" },
            ],
          }),
        }),
        { ...deps, sprites2ApiToken: "test" },
      );
      expect(batchRes.status).toBe(201);
      const batchJson = Schema.decodeUnknownSync(BatchCheckoutResponse)(await batchRes.json());
      expect(batchJson.mode).toBe("checkout");
      expect(batchJson.count).toBe(2);
      const order = new URLSearchParams(checkoutBody);
      expect(order.get("line_items[0][quantity]")).toBe("2");
      expect(order.get("line_items[0][price]")).toBe("price_team_dev");

      // Zero Sprites started before payment completes.
      const pendingBefore = Schema.decodeUnknownSync(Schema.Array(StatusRow))(
        sqlite
          .query("SELECT status FROM onboarding_sessions WHERE stripe_session_id = 'cs_test_batch'")
          .all(),
      );
      expect(pendingBefore.map((r) => r.status)).toEqual(["awaiting_payment", "awaiting_payment"]);

      const webhook = async (type: string, object: Schema.JsonObject) => {
        const payload = JSON.stringify({ type, data: { object } });
        const ts = Math.floor(Date.now() / 1000);
        const sig = createHmac("sha256", deps.stripeWebhookSecret)
          .update(ts + "." + payload)
          .digest("hex");
        return handleControlRequest(
          new Request("https://api.turbostart.dev/api/webhooks/stripe", {
            method: "POST",
            headers: { "stripe-signature": `t=${ts},v1=${sig}` },
            body: payload,
          }),
          deps,
        );
      };
      const session = { id: "cs_test_batch" };
      const pendingCount = () =>
        sqlite
          .query(
            "SELECT count(*) AS count FROM onboarding_sessions WHERE status='awaiting_payment'",
          )
          .get();
      await webhook("checkout.session.completed", session);
      expect(pendingCount()).toEqual({ count: 2 });
      paymentStatus = "paid";
      priceId = "price_dev";
      await webhook("checkout.session.completed", session);
      expect(pendingCount()).toEqual({ count: 2 });
      priceId = "price_team_dev";
      unitAmount = 1200;
      await webhook("checkout.session.completed", session);
      expect(pendingCount()).toEqual({ count: 2 });
      unitAmount = 3200;
      expect((await webhook("checkout.session.completed", session)).status).toBe(200);
      expect(pendingCount()).toEqual({ count: 0 });
      // A return from Checkout and a duplicate delivery must not re-run fulfillment.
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
      const pendingAfter = Schema.decodeUnknownSync(Schema.Array(StatusRow))(
        sqlite
          .query("SELECT status FROM onboarding_sessions WHERE stripe_session_id = 'cs_test_batch'")
          .all(),
      );
      expect(pendingAfter.map((r) => r.status)).toEqual(["creating_sprite", "creating_sprite"]);
      const orgAfter = Schema.decodeUnknownSync(OrgSubscriptionRow)(
        sqlite
          .query(
            "SELECT stripe_subscription_id, subscription_status FROM organizations WHERE id = ?",
          )
          .get(team.id),
      );
      expect(orgAfter.stripe_subscription_id).toBe("sub_test_1");
      expect(orgAfter.subscription_status).toBe("active");

      sqlite
        .query(`INSERT INTO onboarding_sessions
        (id,access_token,handle,display_name,owner_email,org_slug,promo_code,status,created_at,updated_at)
        VALUES ('comp','unused','free','Free','owner@acme.example',?,'INVITE','ready','now','now')`)
        .run(team.slug);
      const dashboard = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/dashboard", {
          headers: { cookie: cookiePair },
        }),
        deps,
      );
      const workspace = Schema.decodeUnknownSync(DashboardTeamsListResponse)(
        await dashboard.json(),
      );
      expect(workspace.teams.find((t) => t.slug === team.slug)).toMatchObject({
        billableServers: 2,
        monthlyUsd: 64,
      });

      await webhook("customer.subscription.deleted", { id: "sub_old", customer: "cus_test_1" });
      expect(
        sqlite.query("SELECT subscription_status FROM organizations WHERE id = ?").get(team.id),
      ).toEqual({ subscription_status: "active" });
      for (const handle of ["boxone", "free"]) {
        sqlite
          .query(`INSERT INTO instances
          (id, org_id, owner_email, handle, display_name, sprite_name, sprite_url, public_url, status, created_at, updated_at)
          VALUES (?, ?, 'owner@acme.example', ?, ?, ?, 'https://sprite.test', 'https://workspace.test', 'running', 'now', 'now')`)
          .run(handle, team.id, handle, handle, handle);
      }
      await webhook("customer.subscription.deleted", { id: "sub_test_1", customer: "cus_test_1" });
      await webhook("invoice.paid", {
        id: "in_earlier",
        customer: "cus_test_1",
        subscription: "sub_test_1",
      });
      expect(store.has("route:free")).toBe(false);
      expect(store.get("route:boxone")).toContain('"status":"suspended"');
      await webhook("checkout.session.completed", session);
      expect(
        sqlite.query("SELECT subscription_status FROM organizations WHERE id = ?").get(team.id),
      ).toEqual({ subscription_status: "canceled" });

      // Teams with in-flight setup cannot be deleted.
      const deleteTeamRes = await handleControlRequest(
        new Request(`https://api.turbostart.dev/api/teams/${team.slug}`, {
          method: "DELETE",
          headers: { cookie: cookiePair, origin: "https://turbostart.dev" },
        }),
        deps,
      );
      expect(deleteTeamRes.status).toBe(409);
      expect(sqlite.query("SELECT id FROM organizations WHERE id = ?").get(team.id)).toEqual({
        id: team.id,
      });
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });

  test("invite emails use scanner-safe dashboard links, log telemetry, and report delivery errors honestly", async () => {
    const { sqlite, db: d1 } = testDatabase();

    const sent: cf.EmailMessageBuilder[] = [];
    let shouldFail = false;
    const sendEmailBinding: cf.SendEmail = {
      async send(message) {
        if (shouldFail) throw new Error("Simulated Cloudflare Email error");
        if ("subject" in message) sent.push(message);
        return { messageId: "msg_invite_42" };
      },
    };

    const deps = {
      kv: testKv().kv,
      db: d1,
      adminToken: "admin-secret",
      sendEmailBinding,
      emailSendingDomain: "mail.turbostart.dev",
      stage: "staging",
      baseDomain: "turbostart.dev",
    };

    try {
      const cookiePair = await legacyCookie(d1, "owner@acme.example", deps.stage);

      const dash = Schema.decodeUnknownSync(DashboardTeamsListResponse)(
        await (
          await handleControlRequest(
            new Request("https://api.canary.turbostart.dev/api/dashboard", {
              headers: { cookie: cookiePair, origin: "https://canary.turbostart.dev" },
            }),
            deps,
          )
        ).json(),
      );
      const team = dash.teams[0]!;

      // Seed an instance and test scanner-safe invite email (no raw /pair#token=).
      sqlite.exec(
        `INSERT INTO instances (id, org_id, owner_email, handle, display_name, provider, machine_tier, sprite_name, sprite_url, public_url, status, created_at, updated_at)
         VALUES ('inst-inv', '${team.id}', 'owner@acme.example', 'demo-box', 'demo-box', 'fly-sprite-v2', 'starter', 'ts-demo-box', 'https://ts-demo-box.sprites.app', 'https://demo-box.turbostart.dev', 'running', '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z')`,
      );

      const inviteRes = await handleControlRequest(
        new Request("https://api.canary.turbostart.dev/api/servers/demo-box/actions", {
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
      const invitePayload = Schema.decodeUnknownSync(InviteActionResponse)(await inviteRes.json());
      expect(invitePayload.invite.emailed).toBe(true);
      expect(invitePayload.invite.messageId).toBe("msg_invite_42");
      expect(invitePayload.invite.connectUrl).toBe(
        "https://canary.turbostart.dev/dashboard?connect=demo-box&email=owner%40acme.example",
      );
      expect(sent.length).toBe(1);
      expect(String(sent[0]?.html)).not.toContain("/pair#token=");
      expect(String(sent[0]?.html)).toContain(
        "https://canary.turbostart.dev/dashboard?connect=demo-box&amp;email=owner%40acme.example",
      );

      // Telemetry recorded in health_events.
      const eventRow = Schema.decodeUnknownSync(Schema.NullOr(DetailRow))(
        sqlite
          .query("SELECT detail FROM health_events WHERE instance_handle = 'demo-box' LIMIT 1")
          .get(),
      );
      expect(eventRow?.detail).toContain("msg_invite_42");

      // Failed member invite email must report emailed: false + emailError honestly.
      shouldFail = true;
      const memberFailRes = await handleControlRequest(
        new Request(`https://api.canary.turbostart.dev/api/teams/${team.slug}/members`, {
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
      const memberFail = Schema.decodeUnknownSync(MemberInviteFailResponse)(
        await memberFailRes.json(),
      );
      expect(memberFail.emailed).toBe(false);
      expect(memberFail.emailError).toContain("Simulated Cloudflare Email error");
    } finally {
      sqlite.close();
    }
  });

  test("serializes subscription changes and keeps failed setups removable through Stripe retries", async () => {
    const { sqlite, db: d1 } = testDatabase();
    const deps = {
      kv: testKv().kv,
      db: d1,
      stage: "test",
      baseDomain: "turbostart.dev",
      adminToken: "test",
      stripeApiKey: "rk_test_example",
      stripePrices,
      sprites2ApiToken: "test",
    };
    const email = "billingqa@example.invalid";
    const cookie = await legacyCookie(d1, email);
    const request = (path: string, body?: Schema.Json) =>
      handleControlRequest(
        new Request("https://api.turbostart.dev/api/" + path, {
          method: body !== undefined ? "POST" : "DELETE",
          headers: { cookie, origin: "https://turbostart.dev", "content-type": "application/json" },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        }),
        deps,
      );
    sqlite.exec(`
      UPDATE organizations SET subscription_status='active', stripe_subscription_id='sub_mock';
      INSERT INTO onboarding_sessions
        (id, access_token, handle, display_name, owner_email, org_slug, machine_tier, status, created_at, updated_at)
        VALUES ('dev','unused','dev-box','Dev','billingqa@example.invalid','billingqa','standard','ready','now','now');
      INSERT INTO instances
        (id, org_id, handle, display_name, owner_email, provider, machine_tier, sprite_name, sprite_url, public_url, status, created_at, updated_at)
        SELECT 'dev',id,'dev-box','Dev',owner_email,'fly-sprite-v2','standard','sprite-dev','unused','unused','running','now','now' FROM organizations;
    `);

    const originalFetch = globalThis.fetch;
    const started = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const updates: Record<string, string>[] = [];
    let power = false;
    let stripeStatus = "past_due";
    let billingDown = false;
    let removedSprites = 0;
    let providerDown = false;
    let cancellations = 0;
    globalThis.fetch = mockFetch(async (url, init) => {
      if (String(url).startsWith("https://api.sprites.dev/")) {
        if (init?.method === "DELETE") {
          if (providerDown) return new Response("Removal unavailable", { status: 503 });
          removedSprites++;
          return Response.json({});
        }
        return new Response("Provisioning unavailable", { status: 503 });
      }
      if (billingDown) return new Response("Stripe unavailable", { status: 503 });
      if (init?.method === "DELETE") {
        cancellations++;
        return Response.json({ status: "canceled" });
      }
      if (init?.method === "POST" && init.body instanceof URLSearchParams) {
        updates.push(Object.fromEntries(init.body));
        started.resolve();
        await proceed.promise;
        power = !init.body.has("items[0][deleted]");
        // Stripe applied the change, but its HTTP response was lost.
        throw new Error("Connection closed");
      }
      return Response.json({
        status: stripeStatus,
        items: {
          data: [
            { id: "si_dev", price: { id: "price_dev" }, quantity: 1 },
            ...(power ? [{ id: "si_power", price: { id: "price_power" }, quantity: 1 }] : []),
          ],
        },
      });
    }, originalFetch);
    const add = (handle: string) =>
      request("teams/billingqa/servers", { handle, machineTier: "pro", confirmProration: true });
    const rows = () =>
      sqlite.query("SELECT handle, status FROM onboarding_sessions ORDER BY handle").all();
    try {
      expect((await add("powerbox")).status).toBe(502);
      expect(rows()).toHaveLength(1);
      stripeStatus = "active";
      const first = add("powerbox");
      await started.promise;
      expect((await add("secondpower")).status).toBe(409);
      expect((await request("servers/dev-box")).status).toBe(409);
      proceed.resolve();
      expect((await first).status).toBe(201);
      expect(rows()).toEqual([
        { handle: "dev-box", status: "ready" },
        { handle: "powerbox", status: "failed" },
      ]);
      expect(updates).toEqual([
        {
          proration_behavior: "create_prorations",
          "items[0][price]": "price_power",
          "items[0][quantity]": "1",
        },
      ]);

      billingDown = true;
      expect((await request("servers/powerbox")).status).toBe(502);
      expect((await request("servers/dev-box")).status).toBe(502);
      expect(rows()).toHaveLength(2);
      expect(removedSprites).toBe(0);

      billingDown = false;
      expect((await request("servers/powerbox")).status).toBe(200);
      expect(updates[1]).toEqual({
        proration_behavior: "create_prorations",
        "items[0][id]": "si_power",
        "items[0][deleted]": "true",
      });
      expect(rows()).toEqual([{ handle: "dev-box", status: "ready" }]);
      providerDown = true;
      expect((await request("servers/dev-box")).status).toBe(502);
      expect(rows()).toEqual([{ handle: "dev-box", status: "deleting" }]);
      const dashboard = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/dashboard", { headers: { cookie } }),
        deps,
      );
      expect(await dashboard.json()).toMatchObject({
        teams: [
          {
            billableServers: 0,
            monthlyUsd: 0,
            servers: [{ deletionPending: true, status: "error" }],
          },
        ],
      });
      expect((await request("servers/dev-box/actions", { action: "pair" })).status).toBe(404);
      providerDown = false;
      expect((await request("servers/dev-box")).status).toBe(200);
      expect(cancellations).toBe(1);
      expect(removedSprites).toBe(1);
      expect(rows()).toHaveLength(0);
      expect(sqlite.query("SELECT stripe_subscription_id FROM organizations").get()).toEqual({
        stripe_subscription_id: null,
      });
      expect(sqlite.query("SELECT * FROM billing_locks").all()).toHaveLength(0);
    } finally {
      proceed.resolve();
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });

  test("redacts and preserves originSecret, locks Fly URL auth on suspension, and hardens existing Sprites in zero-downtime order", async () => {
    const { sqlite, db: d1 } = testDatabase();
    const { kv, store } = testKv();
    const decodeStoredRoute = Schema.decodeUnknownSync(Schema.fromJsonString(StoredRouteRecord));
    sqlite.exec(`
      INSERT INTO organizations
        (id,slug,name,kind,owner_email,stripe_customer_id,stripe_subscription_id,subscription_status,created_at,updated_at)
        VALUES ('org1','acme','Acme','personal','owner@example.org','cus_1','sub_1','active','now','now');
      INSERT INTO instances
        (id,org_id,owner_email,handle,display_name,provider,machine_tier,sprite_name,sprite_url,public_url,status,created_at,updated_at)
        VALUES ('i1','org1','owner@example.org','devbox','Dev','fly-sprite-v2','starter','ts-devbox','https://ts-devbox.sprites.app','https://devbox.turbostart.dev','running','now','now');
    `);
    store.set(
      "route:devbox",
      JSON.stringify({
        handle: "devbox",
        orgSlug: "acme",
        spriteName: "ts-devbox",
        spriteUrl: "https://ts-devbox.sprites.app",
        status: "active",
        updatedAt: "2026-12-15T00:00:00Z",
      }),
    );

    const deps = {
      kv,
      db: d1,
      adminToken: "admin-secret",
      stripeApiKey: "rk_test_123",
      stripeWebhookSecret: "whsec_test",
      sprites2ApiToken: "s2_test_token",
      stage: "prod",
      revision: "a".repeat(40),
      baseDomain: "turbostart.dev",
    };

    const events: string[] = [];
    let writtenSecret = "";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/fs/write")) {
        const path = url.searchParams.get("path") ?? "";
        if (path.startsWith("/home/sprite/.turbostart/origin-secret.")) {
          events.push("stage-origin-secret");
          const kvNow = decodeStoredRoute(store.get("route:devbox") ?? "{}");
          expect(kvNow.originSecret).toMatch(/^[0-9a-f]{64}$/);
          writtenSecret = (await new Response(init?.body).text()).trim();
          expect(writtenSecret).toBe(kvNow.originSecret ?? "");
        } else {
          events.push(`write:${path}`);
        }
        return new Response("");
      }
      if (url.pathname.endsWith("/exec")) {
        const cmd = url.searchParams.getAll("cmd").join(" ");
        if (cmd.includes("test -x")) {
          events.push("check-runner");
          return Response.json({ type: "exec", exit_status: 0 });
        }
        if (cmd.includes("go build")) {
          events.push("build-proxy");
          const kvNow = decodeStoredRoute(store.get("route:devbox") ?? "{}");
          expect(kvNow.originSecret).toBeUndefined();
          return Response.json({ type: "exec", exit_status: 0 });
        }
        if (cmd.includes("chmod 600") && cmd.includes("origin-secret")) {
          events.push("install-origin-secret");
          return Response.json({ type: "exec", exit_status: 0 });
        }
        events.push("health");
        return Response.json({ type: "exec", exit_status: 0 });
      }
      if (url.pathname.endsWith("/services/http")) {
        events.push("put-service");
        return new Response("");
      }
      if (url.pathname.endsWith("/services/http/restart")) {
        events.push("restart");
        return new Response("");
      }
      if (url.pathname === "/v1/sprites/ts-devbox" && init?.method === "PUT") {
        const body = Schema.decodeUnknownSync(Schema.fromJsonString(SpriteUrlSettingsBody))(
          String(init.body),
        );
        events.push(`url-auth:${body.url_settings?.auth ?? "unknown"}`);
        return new Response("");
      }
      if (url.pathname === "/v1/sprites/ts-devbox/suspend") {
        events.push("suspend");
        return new Response("");
      }
      return Response.json({});
    }, originalFetch);

    try {
      const health = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/health"),
        deps,
      );
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({
        ok: true,
        service: "turbostart-router",
        stage: "prod",
        revision: "a".repeat(40),
      });

      const hardenRes = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/instances/devbox/harden-origin", {
          method: "POST",
          headers: { authorization: "Bearer admin-secret" },
        }),
        deps,
      );
      expect(hardenRes.status).toBe(200);
      const hardenBody = await hardenRes.text();
      expect(hardenBody).not.toContain(writtenSecret);
      expect(JSON.parse(hardenBody)).toMatchObject({ ok: true, handle: "devbox", hardened: true });
      expect(events).toEqual([
        "check-runner",
        "write:/home/sprite/.turbostart/host-proxy.go",
        "build-proxy",
        "stage-origin-secret",
        "install-origin-secret",
        "put-service",
        "restart",
        "health",
      ]);

      const getRoute = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/routes/devbox", {
          headers: { authorization: "Bearer admin-secret" },
        }),
        deps,
      );
      expect(getRoute.status).toBe(200);
      expect(await getRoute.text()).not.toContain(writtenSecret);

      const unauthPutRoute = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/routes/devbox", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            orgSlug: "acme",
            spriteName: "ts-devbox",
            spriteUrl: "https://ts-devbox.sprites.app",
            status: "active",
          }),
        }),
        deps,
      );
      expect(unauthPutRoute.status).toBe(401);

      const putRoute = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/routes/devbox", {
          method: "PUT",
          headers: {
            authorization: "Bearer admin-secret",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            orgSlug: "acme",
            spriteName: "ts-devbox",
            spriteUrl: "https://ts-devbox.sprites.app",
            status: "active",
          }),
        }),
        deps,
      );
      expect(putRoute.status).toBe(200);
      expect(await putRoute.text()).not.toContain(writtenSecret);
      expect(decodeStoredRoute(store.get("route:devbox") ?? "{}").originSecret).toBe(writtenSecret);

      // Simulate Stripe subscription cancellation webhook and verify Fly URL auth + suspend + secret preservation.
      const payload = JSON.stringify({
        type: "customer.subscription.deleted",
        data: { object: { id: "sub_1", customer: "cus_1" } },
      });
      const ts = Math.floor(Date.now() / 1000);
      const sig = createHmac("sha256", "whsec_test").update(`${ts}.${payload}`).digest("hex");
      const webhookRes = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/webhooks/stripe", {
          method: "POST",
          headers: { "stripe-signature": `t=${ts},v1=${sig}` },
          body: payload,
        }),
        deps,
      );
      expect(webhookRes.status).toBe(200);
      const suspendedRoute = decodeStoredRoute(store.get("route:devbox") ?? "{}");
      expect(suspendedRoute.status).toBe("suspended");
      expect(suspendedRoute.originSecret).toBe(writtenSecret);
      expect(events.slice(-2)).toEqual(["url-auth:sprite", "suspend"]);
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });

  test("syncOrgRouteStatus bulk-reads KV, bounds concurrency, isolates corrupted records, and repairs retries on webhook & PATCH", async () => {
    const decodeStoredRoute = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          status: Schema.String,
          originSecret: Schema.optionalKey(Schema.String),
        }),
      ),
    );
    const { sqlite, db } = testDatabase();
    const { store, kv } = testKv();
    const now = "2026-12-20T00:00:00Z";
    sqlite.exec(`
      INSERT INTO organizations (id, slug, name, kind, owner_email, stripe_customer_id, stripe_subscription_id, subscription_status, created_at, updated_at)
        VALUES ('org-big', 'bigcorp', 'Big Corp', 'business', 'boss@big.test', 'cus_big', 'sub_big', 'active', '${now}', '${now}');
    `);
    for (let i = 0; i < 12; i++) {
      const handle = `srv${String(i).padStart(2, "0")}`;
      sqlite.run(
        `INSERT INTO instances (id, org_id, owner_email, handle, display_name, provider, machine_tier, sprite_name, sprite_url, public_url, status, created_at, updated_at)
         VALUES (?, 'org-big', 'boss@big.test', ?, ?, 'fly-sprite-v2', 'starter', ?, ?, ?, 'running', ?, ?)`,
        [
          `inst-${i}`,
          handle,
          `Srv ${i}`,
          `ts-${handle}`,
          `https://ts-${handle}.sprites.app`,
          `https://${handle}.turbostart.dev`,
          now,
          now,
        ],
      );
      store.set(
        `route:${handle}`,
        i === 3
          ? "{corrupted-secret-must-not-wipe"
          : JSON.stringify({
              handle,
              orgSlug: "bigcorp",
              spriteName: `ts-${handle}`,
              spriteUrl: `https://ts-${handle}.sprites.app`,
              status: "active",
              originSecret: `sec-${i}`,
              updatedAt: now,
            }),
      );
    }

    let kvGetCalls = 0;
    let failKey: string | null = "route:srv07";
    let inFlight = 0;
    let maxInFlight = 0;
    const perSpriteEvents = new Map<string, string[]>();
    const origGet = kv.get.bind(kv);
    const origPut = kv.put.bind(kv);
    const instrumentedKv = Object.assign({}, kv, {
      get(keyOrKeys: string | string[], type?: "text" | "json") {
        kvGetCalls++;
        if (Array.isArray(keyOrKeys)) {
          return type === "json" ? origGet(keyOrKeys, "json") : origGet(keyOrKeys, "text");
        }
        return type === "json" ? origGet(keyOrKeys, "json") : origGet(keyOrKeys, "text");
      },
      async put(key: string, value: string) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise((r) => setTimeout(r, 5));
          if (key === failKey) throw new Error("transient kv write error");
          await origPut(key, value);
          const sprite = `ts-${key.slice("route:".length)}`;
          const list = perSpriteEvents.get(sprite) ?? [];
          list.push("kv-put");
          perSpriteEvents.set(sprite, list);
        } finally {
          inFlight--;
        }
      },
    });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 5));
        const match = /\/v1\/sprites\/([^/]+)/.exec(url.pathname);
        if (match) {
          const sprite = match[1]!;
          const list = perSpriteEvents.get(sprite) ?? [];
          if (url.pathname.endsWith("/suspend")) list.push("suspend");
          else list.push("url-auth");
          perSpriteEvents.set(sprite, list);
        }
        return Response.json({ ok: true });
      } finally {
        inFlight--;
      }
    });

    const deps: ControlPlaneDeps = {
      db,
      kv: instrumentedKv,
      stage: "prod",
      baseDomain: "turbostart.dev",
      adminToken: "admin-secret",
      stripeApiKey: "rk_test",
      stripeWebhookSecret: "whsec_big",
      sprites2ApiToken: "fly-token",
    };

    try {
      // 1. Stripe cancellation with one corrupted KV record (srv03) and one transient KV failure (srv07):
      //    all 10 healthy siblings must still be suspended, srv03 must NOT be overwritten, and the call must reject.
      const payload = JSON.stringify({
        type: "customer.subscription.deleted",
        data: { object: { id: "sub_big", customer: "cus_big" } },
      });
      const ts = Math.floor(Date.now() / 1000);
      const sig = createHmac("sha256", "whsec_big").update(`${ts}.${payload}`).digest("hex");
      const makeWebhook = () =>
        new Request("https://api.turbostart.dev/api/webhooks/stripe", {
          method: "POST",
          headers: { "stripe-signature": `t=${ts},v1=${sig}` },
          body: payload,
        });

      let thrownMessage: string | undefined;
      try {
        await handleControlRequest(makeWebhook(), deps);
      } catch (error) {
        thrownMessage = error instanceof Error ? error.message : String(error);
      }
      expect(thrownMessage).toBeDefined();
      expect(thrownMessage).not.toContain("corrupted-secret-must-not-wipe");
      expect(kvGetCalls).toBe(1);
      expect(maxInFlight).toBe(5);
      // Corrupted record preserved untouched; every healthy sibling suspended in exact kv-put -> url-auth -> suspend order
      expect(store.get("route:srv03")).toBe("{corrupted-secret-must-not-wipe");
      for (let i = 0; i < 12; i++) {
        if (i === 3 || i === 7) continue;
        const handle = `srv${String(i).padStart(2, "0")}`;
        expect(decodeStoredRoute(store.get(`route:${handle}`) ?? "{}").status).toBe("suspended");
        expect(decodeStoredRoute(store.get(`route:${handle}`) ?? "{}").originSecret).toBe(
          `sec-${i}`,
        );
        expect(perSpriteEvents.get(`ts-${handle}`)).toEqual(["kv-put", "url-auth", "suspend"]);
      }
      expect(decodeStoredRoute(store.get("route:srv07") ?? "{}").status).toBe("active");

      // Repair corrupted record and clear transient KV failure; identical Stripe retry repairs srv03 & srv07
      store.set(
        "route:srv03",
        JSON.stringify({
          handle: "srv03",
          orgSlug: "bigcorp",
          spriteName: "ts-srv03",
          spriteUrl: "https://ts-srv03.sprites.app",
          status: "active",
          originSecret: "sec-3",
          updatedAt: now,
        }),
      );
      failKey = null;
      const retryRes = await handleControlRequest(makeWebhook(), deps);
      expect(retryRes.status).toBe(200);
      expect(decodeStoredRoute(store.get("route:srv03") ?? "{}").status).toBe("suspended");
      expect(decodeStoredRoute(store.get("route:srv07") ?? "{}").status).toBe("suspended");

      // 2. Admin PATCH with transient KV failure on srv05: identical retry still re-runs sync and repairs srv05
      failKey = "route:srv05";
      const makePatch = () =>
        new Request("https://api.turbostart.dev/api/orgs/bigcorp", {
          method: "PATCH",
          headers: {
            authorization: "Bearer admin-secret",
            "content-type": "application/json",
          },
          body: JSON.stringify({ subscriptionStatus: "active" }),
        });

      let patchThrew = false;
      try {
        await handleControlRequest(makePatch(), deps);
      } catch {
        patchThrew = true;
      }
      expect(patchThrew).toBe(true);
      expect(decodeStoredRoute(store.get("route:srv00") ?? "{}").status).toBe("active");
      expect(decodeStoredRoute(store.get("route:srv05") ?? "{}").status).toBe("suspended");

      failKey = null;
      const patchRetry = await handleControlRequest(makePatch(), deps);
      expect(patchRetry.status).toBe(200);
      expect(decodeStoredRoute(store.get("route:srv05") ?? "{}").status).toBe("active");
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });

  test("GET /api/dashboard?view=summary skips Fly inventory and per-team hydration while preserving billing, policy, scopes, and locked state", async () => {
    const executedQueries: string[] = [];
    const { sqlite, db: d1 } = testDatabase("control", {
      onQuery: (sql) => executedQueries.push(sql),
    });
    const token = "ts_agent_" + "a".repeat(64);
    const deps: ControlPlaneDeps = {
      kv: testKv().kv,
      db: d1,
      adminToken: "admin-secret",
      stage: "prod",
      baseDomain: "turbostart.dev",
      sprites2ApiToken: "s2-test-token",
      workos: { apiKey: "sk_test", clientId: "client_test" },
    };
    const DashboardViewResponse = Schema.Struct({
      account: Schema.JsonObject,
      checkoutEnabled: Schema.Boolean,
      emailDeliveryConfigured: Schema.Boolean,
      spritesBackend: Schema.String,
      teams: Schema.Array(Schema.JsonObject),
    });
    const originalFetch = globalThis.fetch;
    let flyListCalls = 0;
    globalThis.fetch = mockFetch(async (input) => {
      const url = new URL(String(input));
      if (url.href === "https://api.sprites.dev/v1/sprites") {
        flyListCalls++;
        return Response.json({
          sprites: [
            {
              name: "ts-acme-one",
              status: "running",
              config: { max_cpus: 2, max_ram_gb: 4 },
            },
            {
              name: "ts-acme-two",
              status: "suspended",
              config: { max_cpus: 4, max_ram_gb: 8 },
            },
          ],
        });
      }
      throw new Error("Unexpected upstream request: " + url.href);
    }, originalFetch);
    try {
      sqlite.exec(`
        INSERT INTO accounts (id, email, created_at, updated_at)
        VALUES ('acc-owner', 'owner@acme.example', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
               ('acc-member', 'member@acme.example', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
        INSERT INTO organizations
          (id, slug, name, kind, owner_email, stripe_customer_id, stripe_subscription_id, subscription_status,
           members_can_provision, members_see_all, members_can_delete, admins_can_invite,
           login_policy, login_scope, login_hours, workos_org_id, created_at, updated_at)
        VALUES
          ('org-acme', 'acme', 'Acme Corp', 'business', 'owner@acme.example', 'cus_acme', 'sub_acme', 'active',
           0, 0, 0, 1, 'sso', 'members', 4, 'org_workos_acme', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
        INSERT INTO members (id, org_id, email, role, created_at, workos_user_id)
        VALUES ('m-owner', 'org-acme', 'owner@acme.example', 'owner', '2026-12-01T00:00:00Z', 'user_owner'),
               ('m-admin', 'org-acme', 'admin@acme.example', 'admin', '2026-12-01T00:00:00Z', 'user_admin'),
               ('m-member', 'org-acme', 'member@acme.example', 'member', '2026-12-01T00:00:00Z', 'user_member');
        INSERT INTO onboarding_sessions
          (id, access_token, handle, display_name, owner_email, org_slug, machine_tier, promo_code, status, sprite_name, created_at, updated_at)
        VALUES
          ('sess-1', 'tok-1', 'acmeone', 'Acme One', 'owner@acme.example', 'acme', 'starter', NULL, 'ready', 'ts-acme-one', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
          ('sess-2', 'tok-2', 'acmetwo', 'Acme Two', 'admin@acme.example', 'acme', 'standard', NULL, 'ready', 'ts-acme-two', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
          ('sess-3', 'tok-3', 'acmepending', 'Acme Pending', 'member@acme.example', 'acme', 'starter', 'INVITE', 'failed', 'ts-acme-pending', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
        INSERT INTO instances
          (id, org_id, owner_email, handle, display_name, provider, machine_tier, sprite_name, sprite_url, public_url, status, t3_version, created_at, updated_at)
        VALUES
          ('inst-1', 'org-acme', 'owner@acme.example', 'acmeone', 'Acme One', 'fly-sprite-v2', 'starter', 'ts-acme-one', 'https://ts-acme-one.sprites.app', 'https://acmeone.turbostart.dev', 'running', 't3 v0.1.15', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
          ('inst-2', 'org-acme', 'admin@acme.example', 'acmetwo', 'Acme Two', 'fly-sprite-v2', 'standard', 'ts-acme-two', 'https://ts-acme-two.sprites.app', 'https://acmetwo.turbostart.dev', 'sleeping', 't3 v0.1.15', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
      `);
      sqlite.run(
        `INSERT INTO agent_keys (id, org_id, account_id, name, token_hash, suffix, scopes, created_at, expires_at)
         VALUES ('key-1', 'org-acme', 'acc-owner', 'Agent', ?, 'aaaaaa', '["read","provision"]', unixepoch(), unixepoch() + 3600)`,
        [await sha256Hex(token)],
      );
      sqlite.run(
        `INSERT INTO account_sessions (id, account_id, token_hash, expires_at, created_at, last_seen_at)
         VALUES ('sess-member', 'acc-member', ?, '2099-01-01', datetime('now'), 'now')`,
        [await sha256Hex("member-session")],
      );

      const agentHeaders = { authorization: `Bearer ${token}` };
      executedQueries.length = 0;
      flyListCalls = 0;
      const fullRes = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/dashboard", { headers: agentHeaders }),
        deps,
      );
      expect(fullRes.status).toBe(200);
      const fullQueryCount = executedQueries.length;
      const fullFlyCalls = flyListCalls;
      const fullText = await fullRes.text();

      executedQueries.length = 0;
      flyListCalls = 0;
      const summaryRes = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/dashboard?view=summary", {
          headers: agentHeaders,
        }),
        deps,
      );
      expect(summaryRes.status).toBe(200);
      const summaryQueryCount = executedQueries.length;
      const summaryFlyCalls = flyListCalls;
      const summaryText = await summaryRes.text();

      // Any view value other than exact "summary" keeps the full payload unchanged.
      const otherViewRes = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/dashboard?view=full", {
          headers: agentHeaders,
        }),
        deps,
      );
      expect(otherViewRes.status).toBe(200);
      expect(await otherViewRes.text()).toBe(fullText);

      const fullPayload = Schema.decodeUnknownSync(Schema.fromJsonString(DashboardViewResponse))(
        fullText,
      );
      const summaryPayload = Schema.decodeUnknownSync(Schema.fromJsonString(DashboardViewResponse))(
        summaryText,
      );
      const fullTeam = fullPayload.teams[0]!;
      const summaryTeam = summaryPayload.teams[0]!;

      expect(fullFlyCalls).toBe(1);
      expect(summaryFlyCalls).toBe(0);
      expect(fullQueryCount).toBe(7);
      expect(summaryQueryCount).toBe(4);
      expect(Buffer.byteLength(summaryText)).toBeLessThan(Buffer.byteLength(fullText) / 2);

      expect("servers" in fullTeam).toBe(true);
      expect("members" in fullTeam).toBe(true);
      expect("servers" in summaryTeam).toBe(false);
      expect("members" in summaryTeam).toBe(false);
      expect(summaryTeam.servers).toBeUndefined();
      expect(summaryTeam.members).toBeUndefined();

      const { servers: _servers, members: _members, ...fullTeamWithoutCollections } = fullTeam;
      expect(summaryTeam).toEqual(fullTeamWithoutCollections);
      expect(summaryTeam).toMatchObject({
        subscriptionStatus: "active",
        hasStripeSubscription: true,
        billableServers: 2,
        monthlyUsd: 44,
        membersCanProvision: false,
        membersSeeAll: false,
        membersCanDelete: false,
        adminsCanInvite: true,
        loginPolicy: "sso",
        loginScope: "members",
        loginHours: 4,
        agentScopes: ["read", "provision"],
        canProvision: true,
        canInvite: false,
        canDeleteOwn: false,
      });

      // Locked members keep locked team fields and leak no workspace data under ?view=summary.
      flyListCalls = 0;
      const lockedRes = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/dashboard?view=summary", {
          headers: { cookie: `${sessionCookieName("prod", false)}=member-session` },
        }),
        deps,
      );
      expect(lockedRes.status).toBe(200);
      expect(flyListCalls).toBe(0);
      const lockedText = await lockedRes.text();
      expect(lockedText).not.toMatch(/owner@acme\.example|acmeone|acmetwo|tok-1/);
      const lockedPayload = Schema.decodeUnknownSync(Schema.fromJsonString(DashboardViewResponse))(
        lockedText,
      );
      const lockedAcme = lockedPayload.teams.find((t) => t.slug === "acme");
      expect(lockedAcme).toMatchObject({
        slug: "acme",
        locked: true,
        canProvision: false,
        canInvite: false,
        canSeeAll: false,
        canDeleteOwn: false,
        subscriptionStatus: "",
        hasStripeCustomer: false,
        hasStripeSubscription: false,
        billableServers: 0,
        monthlyUsd: 0,
      });
      expect(lockedAcme && "servers" in lockedAcme).toBe(false);
      expect(lockedAcme && "members" in lockedAcme).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });
});
