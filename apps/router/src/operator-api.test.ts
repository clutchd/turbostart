import { describe, expect, test } from "bun:test";
import type * as cf from "@cloudflare/workers-types";
import { sha256Hex } from "./auth.ts";
import { handleControlRequest, type ControlPlaneDeps } from "./control-api.ts";
import { testDatabase } from "./test-database.ts";

async function setupFixture(operatorEmails?: readonly string[]) {
  const { sqlite, db } = testDatabase();
  const kvStore = new Map<string, string>();
  const kv = {
    get: async (key: string, type?: string) => {
      const value = kvStore.get(key) ?? null;
      return value && type === "json" ? JSON.parse(value) : value;
    },
    put: async (key: string, value: string) => {
      kvStore.set(key, value);
    },
    delete: async (key: string) => {
      kvStore.delete(key);
    },
  } as unknown as cf.KVNamespace;

  const now = "2026-12-16T10:00:00Z";
  const expires = "2030-01-01T00:00:00Z";

  // Seed two distinct workspaces: operator's personal org and an unrelated customer company org.
  sqlite.exec(`
    INSERT INTO organizations (id, slug, name, kind, owner_email, subscription_status, members_see_all, created_at, updated_at) VALUES
      ('org-op', 'clutchd', 'Clutchd', 'personal', 'william@clutchd.com', 'active', 0, '${now}', '${now}'),
      ('org-cust', 'acme', 'Acme Corp', 'business', 'ceo@acme.example', 'active', 1, '${now}', '${now}');

    INSERT INTO accounts (id, email, workos_user_id, can_use_reserved_handles, created_at, updated_at) VALUES
      ('acc-op', 'william@clutchd.com', 'wos_op', 1, '${now}', '${now}'),
      ('acc-cust', 'ceo@acme.example', 'wos_cust', 0, '${now}', '${now}');

    INSERT INTO members (id, org_id, email, role, workos_user_id, created_at) VALUES
      ('mem-op', 'org-op', 'william@clutchd.com', 'owner', 'wos_op', '${now}'),
      ('mem-cust', 'org-cust', 'ceo@acme.example', 'owner', 'wos_cust', '${now}');

    INSERT INTO instances (id, org_id, handle, display_name, sprite_name, sprite_url, public_url, status, t3_version, owner_email, provider, machine_tier, created_at, updated_at) VALUES
      ('inst-op', 'org-op', 'clutchd', 'Clutchd', 'ts-clutchd', 'https://ts-clutchd.sprites.app', 'https://clutchd.turbostart.dev', 'running', 't3 v0.1.16', 'william@clutchd.com', 'fly-sprite-v2', 'starter', '${now}', '${now}'),
      ('inst-cust', 'org-cust', 'acmebox', 'Acme Box', 'ts-acmebox', 'https://ts-acmebox.sprites.app', 'https://acmebox.turbostart.dev', 'sleeping', 't3 v0.1.15', 'dev@acme.example', 'fly-sprite-v2', 'standard', '${now}', '${now}');
  `);

  const opWorkosHash = await sha256Hex("op-workos-cookie");
  const opLegacyHash = await sha256Hex("op-legacy-cookie");
  const custWorkosHash = await sha256Hex("cust-workos-cookie");
  const opAgentHash = await sha256Hex("ts_agent_operator_key_12345");

  sqlite
    .query(
      `INSERT INTO account_sessions (id, account_id, token_hash, expires_at, created_at, last_seen_at, workos_session_id, workos_user_id, workos_method)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "sess-op-wos",
      "acc-op",
      opWorkosHash,
      expires,
      now,
      now,
      "wsess_op",
      "wos_op",
      "MagicAuth",
    );
  sqlite
    .query(
      `INSERT INTO account_sessions (id, account_id, token_hash, expires_at, created_at, last_seen_at, workos_session_id, workos_user_id, workos_method)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
    )
    .run("sess-op-legacy", "acc-op", opLegacyHash, expires, now, now);
  sqlite
    .query(
      `INSERT INTO account_sessions (id, account_id, token_hash, expires_at, created_at, last_seen_at, workos_session_id, workos_user_id, workos_method)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "sess-cust-wos",
      "acc-cust",
      custWorkosHash,
      expires,
      now,
      now,
      "wsess_cust",
      "wos_cust",
      "MagicAuth",
    );
  sqlite
    .query(
      `INSERT INTO agent_keys (id, org_id, account_id, name, token_hash, suffix, scopes, expires_at, created_at)
       VALUES ('key-op', 'org-op', 'acc-op', 'CLI', ?, '2345', '["servers:read","servers:write"]', 4102444800, 1797415200)`,
    )
    .run(opAgentHash);

  kvStore.set(
    "route:clutchd",
    JSON.stringify({
      handle: "clutchd",
      orgSlug: "clutchd",
      spriteName: "ts-clutchd",
      spriteUrl: "https://ts-clutchd.sprites.app",
      status: "active",
      originSecret: "super-secret-existing-hex-value-do-not-leak",
      updatedAt: now,
    }),
  );
  kvStore.set(
    "route:acmebox",
    JSON.stringify({
      handle: "acmebox",
      orgSlug: "acme",
      spriteName: "ts-acmebox",
      spriteUrl: "https://ts-acmebox.sprites.app",
      status: "active",
      updatedAt: now,
    }),
  );

  const deps: ControlPlaneDeps = {
    kv,
    db,
    adminToken: "admin-token",
    sprites2ApiToken: "sprites2-token",
    workos: { apiKey: "sk_test_fixture", clientId: "client_fixture" },
    operatorEmails,
    stage: "prod",
    baseDomain: "turbostart.dev",
  };

  function handleWorkosFetch(url: URL): Response | null {
    if (url.origin !== "https://api.workos.com") return null;
    const list = (data: unknown[]) =>
      Response.json({ object: "list", data, list_metadata: { after: null, before: null } });
    if (url.pathname === "/user_management/users/wos_op") {
      return Response.json({ id: "wos_op", email: "william@clutchd.com", email_verified: true });
    }
    if (url.pathname === "/user_management/users/wos_cust") {
      return Response.json({ id: "wos_cust", email: "ceo@acme.example", email_verified: true });
    }
    if (url.pathname === "/user_management/users/wos_op/sessions") {
      return list([
        {
          id: "wsess_op",
          user_id: "wos_op",
          auth_method: "magic_code",
          status: "active",
          created_at: now,
          updated_at: now,
          expires_at: expires,
        },
      ]);
    }
    if (url.pathname === "/user_management/users/wos_cust/sessions") {
      return list([
        {
          id: "wsess_cust",
          user_id: "wos_cust",
          auth_method: "magic_code",
          status: "active",
          created_at: now,
          updated_at: now,
          expires_at: expires,
        },
      ]);
    }
    if (url.pathname === "/user_management/organization_memberships") {
      return list([]);
    }
    return Response.json({}, { status: 404 });
  }

  return { sqlite, kvStore, deps, handleWorkosFetch };
}

describe("platform operator dev tools API", () => {
  test("hides operator flag and returns 404 for non-operators, legacy sessions, agent keys, and empty allowlist", async () => {
    const { sqlite, deps, handleWorkosFetch } = await setupFixture(["william@clutchd.com"]);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const workosRes = handleWorkosFetch(new URL(req.url));
      if (workosRes) return workosRes;
      throw new Error("Unexpected fetch: " + req.url);
    }) as typeof fetch;
    try {
      // Unauthenticated -> 404
      expect(
        (
          await handleControlRequest(
            new Request("https://api.turbostart.dev/api/operator/overview"),
            deps,
          )
        ).status,
      ).toBe(404);

      // Customer org owner -> no operator flag on /api/auth/me or /api/dashboard, and 404 on /api/operator/*
      const custMe = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/auth/me", {
          headers: { cookie: "__Host-turbostart_session=cust-workos-cookie" },
        }),
        deps,
      );
      expect(custMe.status).toBe(200);
      const custMeBody = (await custMe.json()) as { account: Record<string, unknown> };
      expect(custMeBody.account.isPlatformOperator).toBeUndefined();

      expect(
        (
          await handleControlRequest(
            new Request("https://api.turbostart.dev/api/operator/overview", {
              headers: { cookie: "__Host-turbostart_session=cust-workos-cookie" },
            }),
            deps,
          )
        ).status,
      ).toBe(404);

      // Operator with legacy non-WorkOS session -> 404
      expect(
        (
          await handleControlRequest(
            new Request("https://api.turbostart.dev/api/operator/overview", {
              headers: { cookie: "__Host-turbostart_session=op-legacy-cookie" },
            }),
            deps,
          )
        ).status,
      ).toBe(404);

      // Operator agent API key -> 404
      expect(
        (
          await handleControlRequest(
            new Request("https://api.turbostart.dev/api/operator/overview", {
              headers: { authorization: "Bearer ts_agent_operator_key_12345" },
            }),
            deps,
          )
        ).status,
      ).toBe(404);

      // Operator session passed as Bearer instead of cookie -> 404
      expect(
        (
          await handleControlRequest(
            new Request("https://api.turbostart.dev/api/operator/overview", {
              headers: { authorization: "Bearer op-workos-cookie" },
            }),
            deps,
          )
        ).status,
      ).toBe(404);

      // Fail closed when PLATFORM_OPERATOR_EMAILS is unset/empty
      expect(
        (
          await handleControlRequest(
            new Request("https://api.turbostart.dev/api/operator/overview", {
              headers: { cookie: "__Host-turbostart_session=op-workos-cookie" },
            }),
            { ...deps, operatorEmails: [] },
          )
        ).status,
      ).toBe(404);
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });

  test("lets allowlisted WorkOS operator view cross-org fleet, harden origin, suspend/reactivate, and rejects bad Origins", async () => {
    const { sqlite, kvStore, deps, handleWorkosFetch } = await setupFixture([
      "william@clutchd.com",
    ]);
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const workosRes = handleWorkosFetch(url);
      if (workosRes) return workosRes;
      if (url.pathname === "/v1/sprites" && req.method === "GET") {
        return Response.json({
          sprites: [
            {
              id: "s1",
              name: "ts-clutchd",
              status: "running",
              url: "https://ts-clutchd.sprites.app",
            },
            { id: "s2", name: "ts-acmebox", status: "cold", url: "https://ts-acmebox.sprites.app" },
          ],
        });
      }
      if (url.pathname.endsWith("/fs/write")) {
        calls.push("write:" + (url.searchParams.get("path") ?? ""));
        return new Response("");
      }
      if (url.pathname.endsWith("/exec")) {
        const cmd = url.searchParams.getAll("cmd").join(" ");
        if (cmd.includes("test -x")) calls.push("check-runner");
        else if (cmd.includes("go build")) calls.push("go-build");
        else if (cmd.includes("chmod 600") && cmd.includes("origin-secret"))
          calls.push("install-secret");
        else calls.push("health");
        return Response.json({
          type: "exec",
          exit_status: 0,
          stdout: JSON.stringify({ serverVersion: "0.1.16" }),
        });
      }
      if (url.pathname.endsWith("/services/http")) {
        calls.push("put-service");
        return new Response("");
      }
      if (url.pathname.endsWith("/services/http/restart")) {
        calls.push("restart");
        return new Response("");
      }
      if (url.pathname === "/v1/sprites/ts-acmebox" && req.method === "PUT") {
        const body = (await req.json()) as { url_settings?: { auth?: string } };
        calls.push(`url-auth:${body.url_settings?.auth ?? "unknown"}`);
        return new Response("");
      }
      if (url.pathname === "/v1/sprites/ts-acmebox/suspend") {
        calls.push("suspend");
        return new Response("");
      }
      return Response.json({});
    }) as typeof fetch;

    try {
      // /api/auth/me exposes isPlatformOperator: true for operator
      const meRes = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/auth/me", {
          headers: { cookie: "__Host-turbostart_session=op-workos-cookie" },
        }),
        deps,
      );
      expect(await meRes.json()).toMatchObject({
        account: { email: "william@clutchd.com", isPlatformOperator: true },
      });

      // GET /api/operator/overview lists instances across ALL workspaces without leaking originSecret
      const overviewRes = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/operator/overview", {
          headers: { cookie: "__Host-turbostart_session=op-workos-cookie" },
        }),
        deps,
      );
      expect(overviewRes.status).toBe(200);
      const rawOverview = await overviewRes.text();
      expect(rawOverview).not.toContain("super-secret-existing-hex-value-do-not-leak");
      const overview = JSON.parse(rawOverview) as {
        summary: {
          totalInstances: number;
          hardened: number;
          unhardened: number;
          workspaces: number;
        };
        instances: Array<{
          handle: string;
          orgSlug: string;
          originHardened: boolean;
          status: string;
        }>;
      };
      expect(overview.summary).toMatchObject({
        totalInstances: 2,
        hardened: 1,
        unhardened: 1,
        workspaces: 2,
      });
      const acme = overview.instances.find((i) => i.handle === "acmebox");
      expect(acme).toMatchObject({ orgSlug: "acme", originHardened: false, status: "sleeping" });

      // Cross-site Origin on mutating operator call -> 403
      const badOriginRes = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/operator/instances/acmebox/harden-origin", {
          method: "POST",
          headers: {
            cookie: "__Host-turbostart_session=op-workos-cookie",
            origin: "https://evil.example",
          },
        }),
        deps,
      );
      expect(badOriginRes.status).toBe(403);

      // Harden customer instance origin with valid dashboard Origin -> 200 and updates KV + audit log
      const hardenRes = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/operator/instances/acmebox/harden-origin", {
          method: "POST",
          headers: {
            cookie: "__Host-turbostart_session=op-workos-cookie",
            origin: "https://turbostart.dev",
          },
        }),
        deps,
      );
      expect(hardenRes.status).toBe(200);
      const hardenText = await hardenRes.text();
      const updatedRoute = JSON.parse(kvStore.get("route:acmebox") ?? "{}") as {
        originSecret?: string;
        status?: string;
      };
      expect(updatedRoute.originSecret).toMatch(/^[0-9a-f]{64}$/);
      expect(hardenText).not.toContain(updatedRoute.originSecret ?? "never");
      expect(JSON.parse(hardenText)).toMatchObject({
        ok: true,
        handle: "acmebox",
        spriteName: "ts-acmebox",
        hardened: true,
      });

      // Operator suspend locks Fly URL auth + KV route, and reactivate restores them
      const suspendRes = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/operator/instances/acmebox/action", {
          method: "POST",
          headers: {
            cookie: "__Host-turbostart_session=op-workos-cookie",
            origin: "https://turbostart.dev",
            "content-type": "application/json",
          },
          body: JSON.stringify({ serverId: "inst-cust", action: "suspend" }),
        }),
        deps,
      );
      expect(suspendRes.status).toBe(200);
      expect(calls).toContain("url-auth:sprite");
      expect(calls).toContain("suspend");
      expect(JSON.parse(kvStore.get("route:acmebox") ?? "{}").status).toBe("suspended");

      const reactivateRes = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/operator/instances/acmebox/action", {
          method: "POST",
          headers: {
            cookie: "__Host-turbostart_session=op-workos-cookie",
            origin: "https://turbostart.dev",
            "content-type": "application/json",
          },
          body: JSON.stringify({ serverId: "inst-cust", action: "reactivate" }),
        }),
        deps,
      );
      expect(reactivateRes.status).toBe(200);
      expect(calls).toContain("url-auth:public");
      expect(JSON.parse(kvStore.get("route:acmebox") ?? "{}").status).toBe("active");

      // Audit events recorded cleanly
      const eventsRes = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/operator/instances/acmebox/events", {
          headers: { cookie: "__Host-turbostart_session=op-workos-cookie" },
        }),
        deps,
      );
      expect(eventsRes.status).toBe(200);
      const eventsPayload = (await eventsRes.json()) as {
        events: Array<{ detail: string | null }>;
      };
      expect(eventsPayload.events.length).toBeGreaterThanOrEqual(3);
      expect(eventsPayload.events.some((e) => e.detail?.includes("Origin hardened"))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });
});
