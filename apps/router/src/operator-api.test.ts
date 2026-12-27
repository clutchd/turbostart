import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { sha256Hex } from "./auth.ts";
import { handleControlRequest, type ControlPlaneDeps } from "./control-api.ts";
import { pruneOperatorActivity, recordOperatorActivity } from "./operator-activity.ts";
import { mockFetch, testDatabase, testKv } from "./test-database.ts";

const OperatorActivityResponse = Schema.Struct({
  checkedAt: Schema.Number,
  outcomes: Schema.Array(
    Schema.Struct({
      instanceId: Schema.String,
      client: Schema.String,
      operation: Schema.Literals(["connect", "upload"]),
      step: Schema.Literals(["ticket_check", "ticket", "socket", "upload_check", "upload"]),
      source: Schema.Literals(["router", "upstream", "proxy"]),
      statusCode: Schema.Number,
      latencyMs: Schema.Number,
      observedAt: Schema.Number,
      count: Schema.Number,
      success: Schema.Boolean,
    }),
  ),
});

const MeAccountResponse = Schema.Struct({
  account: Schema.Struct({
    isPlatformOperator: Schema.optionalKey(Schema.Boolean),
  }),
});

const SpriteUrlSettingsBody = Schema.Struct({
  url_settings: Schema.optionalKey(
    Schema.Struct({
      auth: Schema.optionalKey(Schema.String),
    }),
  ),
});

const OperatorOverviewResponse = Schema.Struct({
  summary: Schema.Struct({
    totalInstances: Schema.Number,
    workspaces: Schema.Number,
  }),
  instances: Schema.Array(
    Schema.Struct({
      handle: Schema.String,
      orgSlug: Schema.String,
      originHardened: Schema.Boolean,
      status: Schema.String,
      idleSeconds: Schema.optionalKey(Schema.NullOr(Schema.Number)),
      liveSpriteStatus: Schema.optionalKey(Schema.NullOr(Schema.String)),
      scheduledWake: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            reportedAt: Schema.Number,
            dueAt: Schema.Number,
          }),
        ),
      ),
    }),
  ),
});

const StoredRouteSchema = Schema.Struct({
  originSecret: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.String),
});

const OperatorEventsResponse = Schema.Struct({
  events: Schema.Array(
    Schema.Struct({
      detail: Schema.NullOr(Schema.String),
    }),
  ),
});

async function setupFixture(operatorEmails?: readonly string[]) {
  const { sqlite, db } = testDatabase();
  const { store: kvStore, kv } = testKv();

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
    const list = <T>(data: readonly T[]) =>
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
  test("operator activity separates final outcomes by client and server without storing request details", async () => {
    const { sqlite, deps, handleWorkosFetch } = await setupFixture(["william@clutchd.com"]);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch(async (input) => {
      const result = handleWorkosFetch(new URL(new Request(input).url));
      if (!result) throw new Error("Unexpected provider call");
      return result;
    }, originalFetch);
    const route = {
      handle: "acmebox",
      orgSlug: "acme",
      spriteName: "ts-acmebox",
      status: "active",
      spriteUrl: "https://example.sprites.app",
      updatedAt: new Date().toISOString(),
    } as const;
    const now = Date.now();
    const signed = "/api/attachments/upload/eyJ" + "a".repeat(100) + "." + "b".repeat(43);
    const ticket = "/api/auth/websocket-ticket/rpc";
    const desktop = "Mozilla/5.0 (Windows NT 10.0) T3CodeBeta/0.1.16 Chrome/152 Electron/44";
    const request = (path: string, method: string, agent = desktop) => {
      const headers = new Headers({
        "user-agent": agent,
        authorization: "Bearer never-store",
        "cf-connecting-ip": "203.0.113.12",
      });
      if (method === "OPTIONS") headers.set("access-control-request-method", "POST");
      if (path === "/ws") headers.set("upgrade", "websocket");
      return new Request("https://acmebox.turbostart.dev" + path + "?wsTicket=never-store", {
        method,
        headers,
      });
    };
    const read = (cookie: string) =>
      handleControlRequest(
        new Request("https://api.turbostart.dev/api/operator/activity", {
          headers: { cookie: "__Host-turbostart_session=" + cookie },
        }),
        deps,
      );
    try {
      const at = now - 5_000;
      const save = (req: Request, status: number, offset: number) =>
        recordOperatorActivity(
          deps.db,
          route,
          req,
          status === 401 ? "router" : "upstream",
          status,
          at + offset - 25,
          at + offset,
        );
      await save(request(ticket, "OPTIONS"), 401, 0);
      await save(request(ticket, "OPTIONS"), 204, 10);
      await save(request(ticket, "POST"), 200, 20);
      await save(request(signed, "OPTIONS"), 401, 30);
      await save(request(signed, "OPTIONS"), 204, 40);
      await save(request("/ws", "GET"), 101, 50);
      await save(request(signed, "POST", "Mozilla/5.0 (Windows NT 10.0) Chrome/152"), 204, 60);
      await save(request(signed, "POST"), 503, 70);
      await save(request("/api/attachments/filename.csv", "POST"), 403, 80);
      await save(request("/ws", "GET"), 101, -90_000_000);
      await recordOperatorActivity(
        deps.db,
        { ...route, spriteName: "retired" },
        request("/ws", "GET"),
        "upstream",
        101,
        at,
      );
      const result = await read("op-workos-cookie");
      expect(result.status).toBe(200);
      expect(result.headers.get("cache-control")).toBe("no-store");
      const payload = Schema.decodeUnknownSync(OperatorActivityResponse)(await result.json());
      expect(payload.outcomes).toMatchObject([
        {
          operation: "upload",
          success: false,
          client: "T3 desktop on Windows",
          step: "upload",
          count: 2,
          statusCode: 503,
          latencyMs: 25,
        },
        { operation: "upload", success: true, client: "Chrome on Windows", count: 1 },
        { operation: "connect", success: true, step: "socket", count: 1, observedAt: at + 50 },
        {
          operation: "connect",
          success: false,
          step: "ticket_check",
          source: "router",
          statusCode: 401,
        },
      ]);
      expect(payload.outcomes.every((row) => row.instanceId === "inst-cust")).toBe(true);
      await pruneOperatorActivity(deps.db, now);
      const stored = sqlite.query("SELECT * FROM operator_activity").all();
      expect(stored).toHaveLength(5);
      expect(JSON.stringify(stored)).not.toMatch(/filename|never-store|Mozilla|203\.0\.113|eyJa/);
      sqlite.exec("DROP TABLE operator_activity");
      expect((await read("op-workos-cookie")).status).toBe(503);
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });

  test("hides operator flag and returns 404 for non-operators, legacy sessions, agent keys, and empty allowlist", async () => {
    const { sqlite, deps, handleWorkosFetch } = await setupFixture(["william@clutchd.com"]);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch(async (input, init) => {
      const req = new Request(input, init);
      const workosRes = handleWorkosFetch(new URL(req.url));
      if (workosRes) return workosRes;
      throw new Error("Unexpected fetch: " + req.url);
    }, originalFetch);
    try {
      // Customer org owner -> no operator flag on /api/auth/me
      const custMe = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/auth/me", {
          headers: { cookie: "__Host-turbostart_session=cust-workos-cookie" },
        }),
        deps,
      );
      expect(custMe.status).toBe(200);
      const custMeBody = Schema.decodeUnknownSync(MeAccountResponse)(await custMe.json());
      expect(custMeBody.account.isPlatformOperator).toBeUndefined();

      for (const [headers, overrideDeps] of [
        [{}, deps],
        [{ cookie: "__Host-turbostart_session=cust-workos-cookie" }, deps],
        [{ cookie: "__Host-turbostart_session=op-legacy-cookie" }, deps],
        [{ authorization: "Bearer ts_agent_operator_key_12345" }, deps],
        [{ authorization: "Bearer op-workos-cookie" }, deps],
        [{ cookie: "__Host-turbostart_session=op-workos-cookie" }, { ...deps, operatorEmails: [] }],
      ] as const) {
        expect(
          (
            await handleControlRequest(
              new Request("https://api.turbostart.dev/api/operator/overview", { headers }),
              overrideDeps,
            )
          ).status,
        ).toBe(404);
      }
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

    globalThis.fetch = mockFetch(async (input, init) => {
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
              config: { auto_idle: "suspend", idle_timeout_ms: 180000 },
              url: "https://ts-clutchd.sprites.app",
            },
            {
              id: "s2",
              name: "ts-acmebox",
              status: "suspended",
              config: { auto_idle: "suspend", idle_timeout_ms: 60_000 },
              url: "https://ts-acmebox.sprites.app",
            },
          ],
        });
      }
      if (url.pathname.endsWith("/exec")) {
        return Response.json({
          type: "exec",
          exit_status: 0,
          stdout: JSON.stringify({ serverVersion: "0.1.16" }),
        });
      }
      if (url.pathname === "/v1/sprites/ts-acmebox" && req.method === "PUT") {
        const body = Schema.decodeUnknownSync(SpriteUrlSettingsBody)(await req.json());
        calls.push(`url-auth:${body.url_settings?.auth ?? "unknown"}`);
        return new Response("");
      }
      if (url.pathname === "/v1/sprites/ts-acmebox/suspend") {
        calls.push("suspend");
        return new Response("");
      }
      return Response.json({});
    }, originalFetch);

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
      sqlite.exec(
        "UPDATE instances SET status='running' WHERE id='inst-cust'; INSERT INTO scheduled_wakes(instance_id,sprite_name,reported_at,due_at) VALUES ('inst-cust','ts-acmebox',1893456000,1893459600)",
      );
      const overviewRes = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/operator/overview", {
          headers: { cookie: "__Host-turbostart_session=op-workos-cookie" },
        }),
        deps,
      );
      expect(overviewRes.status).toBe(200);
      const rawOverview = await overviewRes.text();
      expect(rawOverview).not.toContain("super-secret-existing-hex-value-do-not-leak");
      const overview = Schema.decodeUnknownSync(Schema.fromJsonString(OperatorOverviewResponse))(
        rawOverview,
      );
      expect(overview.summary).toMatchObject({
        totalInstances: 2,
        workspaces: 2,
      });
      const acme = overview.instances.find((i) => i.handle === "acmebox");
      expect(acme).toMatchObject({
        orgSlug: "acme",
        originHardened: false,
        status: "sleeping",
        idleSeconds: 60,
        liveSpriteStatus: "suspended",
        scheduledWake: { reportedAt: 1893456000, dueAt: 1893459600 },
      });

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
      const updatedRoute = Schema.decodeUnknownSync(Schema.fromJsonString(StoredRouteSchema))(
        kvStore.get("route:acmebox") ?? "{}",
      );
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
      const eventsPayload = Schema.decodeUnknownSync(OperatorEventsResponse)(
        await eventsRes.json(),
      );
      expect(eventsPayload.events.length).toBeGreaterThanOrEqual(3);
      expect(eventsPayload.events.some((e) => e.detail?.includes("Origin hardened"))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });

  test("overview bulk-reads KV routes in chunks and isolates malformed route JSON", async () => {
    const { sqlite, kvStore, deps, handleWorkosFetch } = await setupFixture([
      "william@clutchd.com",
    ]);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch(async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const workosRes = handleWorkosFetch(url);
      if (workosRes) return workosRes;
      return Response.json({ sprites: [] });
    });

    const now = "2026-12-20T00:00:00Z";
    for (let i = 0; i < 105; i++) {
      const handle = `bulk${String(i).padStart(3, "0")}`;
      sqlite.run(
        `INSERT INTO instances (id, org_id, owner_email, handle, display_name, provider, machine_tier, sprite_name, sprite_url, public_url, status, created_at, updated_at)
         VALUES (?, 'org-cust', 'customer@acme.com', ?, ?, 'fly-sprite-v2', 'starter', ?, ?, ?, 'running', ?, ?)`,
        [
          `inst-bulk-${i}`,
          handle,
          `Bulk ${i}`,
          `ts-${handle}`,
          `https://ts-${handle}.sprites.app`,
          `https://${handle}.turbostart.dev`,
          now,
          now,
        ],
      );
      kvStore.set(
        `route:${handle}`,
        i === 5
          ? "{malformed-json"
          : JSON.stringify({
              handle,
              orgSlug: "acme",
              spriteName: `ts-${handle}`,
              spriteUrl: `https://ts-${handle}.sprites.app`,
              status: "active",
              originSecret: "a".repeat(64),
              updatedAt: now,
            }),
      );
    }

    const kvChunkSizes: number[] = [];
    const origGet = deps.kv.get.bind(deps.kv);
    const countedKv = Object.assign({}, deps.kv, {
      get(keyOrKeys: string | string[], type?: "text" | "json") {
        kvChunkSizes.push(Array.isArray(keyOrKeys) ? keyOrKeys.length : 1);
        if (Array.isArray(keyOrKeys)) {
          return type === "json" ? origGet(keyOrKeys, "json") : origGet(keyOrKeys, "text");
        }
        return type === "json" ? origGet(keyOrKeys, "json") : origGet(keyOrKeys, "text");
      },
    });

    try {
      const res = await handleControlRequest(
        new Request("https://api.turbostart.dev/api/operator/overview", {
          headers: { cookie: "__Host-turbostart_session=op-workos-cookie" },
        }),
        { ...deps, kv: countedKv },
      );
      expect(res.status).toBe(200);
      // 107 total instances (105 bulk + 2 fixture) -> 2 bulk KV reads of 100 and 7 keys
      expect(kvChunkSizes).toEqual([100, 7]);
      const body = Schema.decodeUnknownSync(OperatorOverviewResponse)(await res.json());
      const broken = body.instances.find((item) => item.handle === "bulk005");
      const neighbor = body.instances.find((item) => item.handle === "bulk006");
      const secondChunk = body.instances.find((item) => item.handle === "bulk104");
      expect(broken?.originHardened).toBe(false);
      expect(neighbor?.originHardened).toBe(true);
      expect(secondChunk?.originHardened).toBe(true);

      // Verify operator overview uses the partial index (no temp sort) and migration 0024 is idempotent.
      const plan = sqlite
        .query(
          `EXPLAIN QUERY PLAN
           SELECT instances.id FROM instances
           INNER JOIN organizations ON organizations.id = instances.org_id
           LEFT JOIN scheduled_wakes ON scheduled_wakes.instance_id = instances.id AND scheduled_wakes.sprite_name = instances.sprite_name
           WHERE instances.status <> 'deleted'
           ORDER BY instances.created_at DESC
           LIMIT 500`,
        )
        .all();
      const planText = JSON.stringify(plan);
      expect(planText).toContain("idx_instances_active_created");
      expect(planText).not.toContain("TEMP B-TREE");
      const migrationSql = await Bun.file(
        new URL("../../../migrations/0024_runtime_indexes.sql", import.meta.url),
      ).text();
      expect(() => sqlite.exec(migrationSql)).not.toThrow();
    } finally {
      globalThis.fetch = originalFetch;
      sqlite.close();
    }
  });
});
