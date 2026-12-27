import { expect, test } from "bun:test";
import type * as cf from "@cloudflare/workers-types";
import { Schema } from "effect";
import { sha256Hex } from "./auth.ts";
import { handleControlRequest } from "./control-api.ts";
import { syncPrivateServer } from "./credentials.ts";
import { mockFetch, testDatabase } from "./test-database.ts";

const DashboardTeamsResponse = Schema.Struct({
  teams: Schema.Array(
    Schema.Struct({
      slug: Schema.String,
      name: Schema.optionalKey(Schema.String),
      role: Schema.optionalKey(Schema.String),
      locked: Schema.optionalKey(Schema.Boolean),
      canProvision: Schema.optionalKey(Schema.Boolean),
      canInvite: Schema.optionalKey(Schema.Boolean),
      canSeeAll: Schema.optionalKey(Schema.Boolean),
      billableServers: Schema.optionalKey(Schema.Number),
      monthlyUsd: Schema.optionalKey(Schema.Number),
      servers: Schema.Array(Schema.Struct({ handle: Schema.String })),
      members: Schema.Array(Schema.Struct({ email: Schema.String })),
    }),
  ),
});

const IssuedTokenResponse = Schema.Struct({
  token: Schema.String,
});

const ConnectionOriginsResponse = Schema.Struct({
  connections: Schema.Struct({
    origins: Schema.optionalKey(
      Schema.Record(
        Schema.String,
        Schema.Struct({
          source: Schema.String,
          role: Schema.String,
          self: Schema.Boolean,
          email: Schema.optionalKey(Schema.String),
        }),
      ),
    ),
  }),
});

async function workspace(sprites2ApiToken?: string) {
  const { sqlite, db } = testDatabase();
  sqlite.exec(`
    INSERT INTO organizations (id,slug,name,kind,owner_email,members_can_provision,created_at,updated_at,workos_org_id)
    VALUES ('team','acme','Acme','business','owner@example.org',0,'now','now','org_acme'),
           ('second','other','Other','personal','owner@example.org',0,'now','now',NULL);
    INSERT INTO instances (id,org_id,owner_email,handle,display_name,sprite_name,sprite_url,public_url,status,created_at,updated_at)
    VALUES ('private','team','owner@example.org','ownerbox','Private','ownerbox','https://example.invalid','https://ownerbox.example.org','sleeping','now','now'),
           ('own','team','member@example.org','memberbox','Shared','memberbox','https://example.invalid','https://memberbox.example.org','sleeping','now','now'),
           ('outside','second','owner@example.org','outside','Outside','outside','https://example.invalid','https://outside.example.org','sleeping','now','now');
    INSERT INTO onboarding_sessions (id,access_token,handle,display_name,owner_email,org_slug,status,created_at,updated_at)
    VALUES ('private','owner-secret','ownerdraft','Private','owner@example.org','acme','failed','now','now'),
           ('own','member-secret','memberdraft','Mine','member@example.org','acme','failed','now','now');
  `);
  for (const role of ["owner", "admin", "member"]) {
    const email = role + "@example.org";
    sqlite.run("INSERT INTO accounts (id,email,created_at,updated_at) VALUES (?,?,'now','now')", [
      role,
      email,
    ]);
    sqlite.run(
      "INSERT INTO account_sessions(id,account_id,token_hash,expires_at,created_at,last_seen_at) VALUES (?,?,?,'2099-01-01',datetime('now'),'now')",
      [role, role, await sha256Hex(role)],
    );
    sqlite.run(
      "INSERT INTO members(id,org_id,email,role,created_at,workos_user_id) VALUES (?,'team',?,?,'now',?)",
      [role, email, role, "user_" + role],
    );
  }
  const kvStub = {
    get: async (key: string, _type?: "json") =>
      !sprites2ApiToken
        ? null
        : {
            handle: key.slice("route:".length),
            orgSlug: "acme",
            spriteName: key.slice("route:".length),
          },
  };
  const providers = {
    credentialsKey: "test-only-workspace-key",
    sprites2ApiToken,
    db,
    flyOrg: "turbostart",
    baseDomain: "turbostart.dev",
    stage: "prod",
    // SAFETY: team-access tests only call kv.get(key, "json") to resolve workspace routes.
    kv: kvStub as cf.KVNamespace,
  };
  const api = (user: string, path: string, method = "GET", body?: Schema.Json, key?: string) => {
    const headers = new Headers({
      origin: "https://turbostart.dev",
      cookie: "turbostart_session=" + user,
      "content-type": "application/json",
    });
    if (key) headers.set("authorization", "Bearer " + key);
    const init: RequestInit = { method, headers };
    if (body !== undefined) init.body = JSON.stringify(body);
    return handleControlRequest(new Request("https://api.turbostart.dev/api/" + path, init), {
      ...providers,
      adminToken: "test",
      baseDomain: "turbostart.dev",
      stage: "prod",
      workos: {
        apiKey: "sk_test_placeholder",
        clientId: "client_test",
      },
    });
  };
  const dashboardRaw = async (user: string, key?: string) => {
    const res = await api(user, "dashboard", "GET", undefined, key);
    expect(res.status).toBe(200);
    const raw = await res.text();
    const { teams } = Schema.decodeUnknownSync(Schema.fromJsonString(DashboardTeamsResponse))(raw);
    return { teams, raw };
  };
  const dashboard = async (user: string, key?: string) => (await dashboardRaw(user, key)).teams;
  const issue = async (scopes: string[]) => {
    const res = await api("owner", "teams/acme/keys", "POST", { name: "Test", days: 7, scopes });
    expect(res.status).toBe(201);
    const { token } = Schema.decodeUnknownSync(IssuedTokenResponse)(await res.json());
    return token;
  };
  return { api, sqlite, dashboard, dashboardRaw, issue, providers };
}

const settings = "teams/acme/settings";
const member = "teams/acme/members/member";
const servers = "teams/acme/servers";

test("only the owner can change policy, set provisioning overrides and grant admin", async () => {
  const { api, dashboard } = await workspace();
  for (const role of ["member", "admin"]) {
    expect(
      (await api(role, settings, "PATCH", { name: "Ignored", membersSeeAll: true })).status,
    ).toBe(403);
    expect((await api(role, member, "PATCH", { role: "admin" })).status).toBe(403);
    expect((await api(role, member, "PATCH", { provisionOverride: true })).status).toBe(403);
    expect(
      (await api(role, "teams/acme/members", "POST", { email: "new@example.org", role: "admin" }))
        .status,
    ).toBe(403);
    expect((await api(role, "teams/acme/keys")).status).toBe(403);
  }
  expect((await dashboard("member"))[0]).toMatchObject({
    name: "Acme",
    role: "member",
    canProvision: false,
  });
  expect((await api("owner", settings, "PATCH", { loginPolicy: "sso" })).status).toBe(409);
  expect((await api("owner", settings, "PATCH", { adminsCanInvite: false })).status).toBe(200);
  expect(
    (await api("admin", "teams/acme/members", "POST", { email: "new@example.org" })).status,
  ).toBe(403);
  expect((await api("owner", member, "PATCH", { role: "admin" })).status).toBe(200);
  expect((await dashboard("member"))[0]).toMatchObject({
    role: "admin",
    canProvision: true,
    canInvite: false,
  });
});

test("a restricted member sees only their own roster entry, servers and pending setup", async () => {
  const { api, dashboard, dashboardRaw, sqlite } = await workspace();
  sqlite.run(
    "UPDATE organizations SET stripe_subscription_id='sub',subscription_status='active' WHERE id='team'",
  );
  const {
    teams: [team],
    raw: memberRaw,
  } = await dashboardRaw("member");
  expect(team!.servers.map((s) => s.handle).sort()).toEqual(["memberbox", "memberdraft"]);
  expect(team!.members.map((m) => m.email)).toEqual(["member@example.org"]);
  expect(team).toMatchObject({ billableServers: 0, monthlyUsd: 0 });
  const [admin] = await dashboard("admin");
  expect(admin).toMatchObject({ billableServers: 2, monthlyUsd: 24, canSeeAll: true });
  expect(admin!.servers.map((server) => server.handle).sort()).toEqual([
    "memberbox",
    "memberdraft",
    "ownerbox",
    "ownerdraft",
  ]);
  expect(memberRaw).not.toContain("owner-secret");
  expect((await api("member", "servers/ownerbox/actions", "POST", { action: "pair" })).status).toBe(
    403,
  );
  expect((await api("member", "servers/memberbox", "DELETE")).status).toBe(403);
  expect(
    (await api("member", "servers/memberbox", "PATCH", { ownerEmail: "other@example.org" })).status,
  ).toBe(403);
  expect((await api("owner", settings, "PATCH", { membersSeeAll: true })).status).toBe(200);
  const {
    teams: [shared],
    raw: sharedRaw,
  } = await dashboardRaw("member");
  expect(shared!.servers).toHaveLength(4);
  expect(sharedRaw).not.toContain("owner-secret");
});

test("individual allow, deny and inherit are enforced by the server creation route", async () => {
  const { api, dashboard } = await workspace();
  // A protected name exercises validation after the permission gate without creating a server.
  const create = () => api("member", servers, "POST", { handle: "studio" });
  expect((await create()).status).toBe(403);
  for (const [override, canProvision] of [
    [true, true],
    [false, false],
    [null, true],
  ] as const) {
    if (override === false)
      expect((await api("owner", settings, "PATCH", { membersCanProvision: true })).status).toBe(
        200,
      );
    expect((await api("owner", member, "PATCH", { provisionOverride: override })).status).toBe(200);
    expect((await dashboard("member"))[0]).toMatchObject({ canProvision });
    const result = await create();
    expect(result.status).toBe(canProvision ? 400 : 403);
    if (canProvision)
      expect(await result.json()).toMatchObject({ error: expect.stringContaining("reserved") });
  }
});

test("required SSO hides workspace data and setup links until a current WorkOS membership is verified", async () => {
  const { sqlite, api, dashboard, dashboardRaw } = await workspace();
  sqlite.exec(
    "UPDATE organizations SET login_policy='sso',login_scope='members',login_hours=4 WHERE id='team'",
  );
  const {
    teams: [locked],
    raw: lockedRaw,
  } = await dashboardRaw("member");
  expect(locked).toMatchObject({
    locked: true,
    canProvision: false,
    canInvite: false,
    servers: [],
    members: [],
  });
  expect(lockedRaw).not.toMatch(/owner@example\.org|secret|memberbox/);
  expect(
    (await api("member", "servers/memberbox/actions", "POST", { action: "pair" })).status,
  ).toBe(403);
  expect((await api("member", "public/onboarding/own?token=member-secret")).status).toBe(403);
  expect(
    (await api("member", "servers/memberbox/connections", "POST", { serverId: "own", wake: true }))
      .status,
  ).toBe(403);
  expect((await dashboard("admin"))[0]).toMatchObject({ locked: false, role: "admin" });
  expect((await dashboard("owner")).find((t) => t.slug === "acme")).toMatchObject({
    locked: false,
    role: "owner",
  });
  sqlite.exec(
    "UPDATE account_sessions SET workos_org_id='org_acme',workos_user_id='user_member',workos_method='Password' WHERE id='member'",
  );
  const originalFetch = globalThis.fetch;
  let active = true;
  globalThis.fetch = mockFetch(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/user_management/users/user_member")
      return Response.json({
        id: "user_member",
        email: "member@example.org",
        email_verified: true,
      });
    if (
      url.pathname !== "/user_management/organization_memberships" ||
      url.searchParams.get("user_id") !== "user_member" ||
      url.searchParams.get("organization_id") !== "org_acme"
    )
      throw Error("Unexpected provider request");
    return Response.json({
      object: "list",
      list_metadata: { before: null, after: null },
      data: active
        ? [
            {
              id: "om_test",
              organization_id: "org_acme",
              user_id: "user_member",
              status: "active",
              role: { slug: "member" },
            },
          ]
        : [],
    });
  }, originalFetch);
  try {
    expect((await dashboard("member"))[0]).toMatchObject({ locked: true });
    sqlite.exec("UPDATE account_sessions SET workos_method='SSO' WHERE id='member'");
    expect((await dashboard("member"))[0]).toMatchObject({ locked: false });
    active = false;
    expect((await api("member", "dashboard")).status).toBe(401);
    active = true;
    sqlite.exec(
      "UPDATE account_sessions SET created_at=datetime('now','-5 hours') WHERE id='member'",
    );
    expect((await api("member", "dashboard")).status).toBe(401);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("removal requires reassignment and cuts off the previous member's session immediately", async () => {
  const { sqlite, api, dashboard } = await workspace();
  sqlite.run(`INSERT INTO onboarding_sessions (id,access_token,handle,display_name,owner_email,org_slug,status,created_at,updated_at)
    VALUES ('readybox','old-link','memberbox','Mine','member@example.org','acme','ready','now','now')`);
  expect((await api("owner", member, "DELETE")).status).toBe(409);
  expect(
    (await api("owner", "servers/memberbox", "PATCH", { ownerEmail: "owner@example.org" })).status,
  ).toBe(200);
  expect((await api("member", "public/onboarding/readybox?token=old-link")).status).toBe(404);
  expect((await api("owner", member, "DELETE")).status).toBe(409);
  sqlite.exec("DELETE FROM onboarding_sessions WHERE id='own'");
  expect((await api("owner", member, "DELETE")).status).toBe(200);
  expect((await dashboard("member")).some((t) => t.slug === "acme")).toBe(false);
  expect((await api("member", servers, "POST", { handle: "newbox" })).status).toBe(404);
  expect(
    (await api("member", "servers/memberbox/actions", "POST", { action: "pair" })).status,
  ).toBe(404);
});

test("agent keys cannot inherit the owner's cookie, enterprise controls, pairing or other workspaces", async () => {
  const { api, issue, dashboardRaw } = await workspace();
  const read = await issue([]);
  const { teams, raw } = await dashboardRaw("owner", read);
  expect(teams.map((t) => t.slug)).toEqual(["acme"]);
  expect(raw).not.toMatch(/secret|onboardingToken/);
  expect((await api("owner", servers, "POST", { handle: "newbox" }, read)).status).toBe(403);
  expect((await api("owner", settings, "PATCH", { name: "Denied" }, read)).status).toBe(403);
  expect(
    (await api("owner", settings, "PATCH", { name: "Denied" }, "ts_agent_invalid")).status,
  ).toBe(401);
  const limited = await issue(["provision", "operate"]);
  expect(
    (
      await api(
        "owner",
        servers,
        "POST",
        { handle: "newbox", assigneeEmail: "outsider@example.org" },
        limited,
      )
    ).status,
  ).toBe(403);
  const all = await issue(["members", "provision", "operate", "delete"]);
  for (const [path, method, body] of [
    [settings, "PATCH", { membersCanDelete: true }],
    [member, "PATCH", { role: "admin" }],
    ["teams/acme/members", "POST", { email: "other@example.org", role: "admin" }],
    ["teams/acme/keys", "POST", { name: "nested", days: 7, scopes: ["members"] }],
    ["teams/acme/identity", "POST", { action: "connect" }],
    ["servers/ownerbox/actions", "POST", { action: "pair" }],
    ["servers/ownerbox/connections", "POST", { serverId: "private", wake: true }],
    ["servers/outside/actions", "POST", { action: "restart" }],
  ] as const)
    expect((await api("owner", path, method, body, all)).status).toBe(403);
  expect(
    (await api("owner", "teams/other/settings", "PATCH", { name: "Denied" }, all)).status,
  ).toBe(404);
});
test("shared API keys stay encrypted, owner-only, and scoped to private workspace services", async () => {
  const { api, sqlite, issue, providers } = await workspace("fixture-provider");
  sqlite.exec(
    "UPDATE instances SET provider='fly-sprite-v2'; UPDATE instances SET handle='studio' WHERE id='own'",
  );
  const endpoint = "teams/acme/credentials";
  const value = "never-log-fixture!$";
  const patch = { name: "EXAMPLE_API_KEY", value, action: "save", version: 0 };
  for (const role of ["member", "admin"]) {
    expect((await api(role, endpoint)).status).toBe(403);
    expect((await api(role, endpoint, "POST", patch)).status).toBe(403);
  }
  expect(
    (await api("owner", endpoint, "POST", patch, await issue(["members", "provision", "operate"])))
      .status,
  ).toBe(403);
  for (const bad of [
    { name: "PATH" },
    { name: "MALFORMED=KEY_API_KEY" },
    { value: "bad\nVAL=something" },
  ]) {
    expect((await api("owner", endpoint, "POST", { ...patch, ...bad })).status).toBe(400);
  }
  const original = globalThis.fetch;
  const puts: string[] = [];
  const destinations: string[] = [];
  let fail = true;
  globalThis.fetch = mockFetch(async (input, init) => {
    const url = new URL(String(input));
    destinations.push(decodeURIComponent(url.href));
    if (url.pathname.endsWith("/fs/write")) {
      puts.push(await new Response(init?.body).text());
      return fail ? new Response(value, { status: 500 }) : new Response("");
    }
    if (url.pathname.endsWith("/exec")) return new Response('{"type":"exec","exit_status":0}\n');
    if (!url.pathname.endsWith("/services/http/restart")) throw new Error("Unexpected route");
    return new Response("");
  }, original);
  try {
    const result = await api("owner", endpoint, "POST", patch);
    expect(await result.json()).toEqual({
      version: 1,
      names: [patch.name],
      total: 1,
      pending: ["ownerbox"],
    });
    const sealed = sqlite.query("SELECT * FROM workspace_credentials").all();
    expect(JSON.stringify(sealed)).not.toContain(value);
    expect((await api("owner", endpoint, "POST", patch)).status).toBe(409);
    expect(await (await api("owner", endpoint)).text()).not.toContain(value);
    expect(await (await api("owner", "teams/other/credentials")).text()).not.toContain(patch.name);
    fail = false;
    const retried = await api("owner", endpoint, "POST", { action: "retry", version: 1 });
    expect(await retried.json()).toMatchObject({ pending: [] });
    sqlite.exec("UPDATE instances SET credentials_version=0 WHERE handle='ownerbox'");
    expect(await syncPrivateServer(providers, "ownerbox", "ownerbox")).toBe(true);
    expect(await syncPrivateServer(providers, "ownerbox", "ownerbox", true)).toBe(true);
    expect(puts.at(-1)).toContain(value);
    await api("owner", endpoint, "POST", { ...patch, version: 1, value: "rotated-example" });
    expect(puts.at(-1)).toContain("rotated-example");
    expect(puts.at(-1)).not.toContain(value);
    const removed = await api("owner", endpoint, "POST", {
      action: "remove",
      version: 2,
      name: patch.name,
    });
    expect(await removed.json()).toEqual({ version: 3, names: [], pending: [], total: 1 });
    expect(puts.at(-1)).toBe("# 3\n");
    expect(
      destinations.every(
        (url) =>
          url.includes("/ownerbox/") && !url.includes(value) && !url.includes("rotated-example"),
      ),
    ).toBe(true);
  } finally {
    globalThis.fetch = original;
    sqlite.close();
  }
});

test("connection checks require a private matching route and an assigned member or manager", async () => {
  const { api, sqlite, providers } = await workspace("fixture-provider");
  sqlite.exec(
    "UPDATE organizations SET members_see_all=1; UPDATE instances SET provider='fly-sprite-v2'",
  );
  sqlite.exec(`INSERT INTO onboarding_sessions(id, access_token, handle, display_name, owner_email, org_slug, status, sprite_name, created_at, updated_at)
  VALUES ('ready','old-setup','memberbox','Shared','member@example.org','acme','ready','memberbox','now','now')`);
  const path = "servers/memberbox/connections";
  const check = { serverId: "own", wake: false };
  const original = globalThis.fetch;
  let calls = 0;
  const id = "a".repeat(64);
  let revocation: string | null = null;
  let output = {
    live: true,
    sessions: [
      {
        id,
        label: "Phone",
        createdAt: "2026-12-01T10:00:00Z",
        expiresAt: "2027-01-01T10:00:00Z",
        connected: true,
        method: "browser-session-cookie",
        permissions: ["access:read"],
        lastConnectedAt: null,
        token: "secret",
        userAgent: "secret",
      },
    ],
    devices: [],
    pairings: [],
  };
  const commands: string[][] = [];
  globalThis.fetch = mockFetch(async (input) => {
    const url = new URL(String(input));
    calls++;
    if (url.pathname === "/v1/sprites/memberbox")
      return Response.json({ name: "memberbox", status: "suspended" });
    if (url.pathname !== "/v1/sprites/memberbox/exec") throw new Error("Wrong server");
    commands.push(url.searchParams.getAll("cmd"));
    return Response.json({
      type: "exec",
      exit_status: 0,
      stdout: JSON.stringify({ ...output, revocation, credential: "secret" }),
    });
  }, original);
  try {
    expect(
      (
        await api("member", "servers/ownerbox/connections", "POST", {
          ...check,
          serverId: "private",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api("owner", "servers/outside/connections", "POST", {
          serverId: "outside",
          wake: true,
        })
      ).status,
    ).toBe(403);
    expect((await api("owner", path, "POST", { ...check, serverId: "old" })).status).toBe(409);
    expect(
      (await api("member", path, "POST", { ...check, revoke: { kind: "session", id: "--help" } }))
        .status,
    ).toBe(400);
    expect(calls).toBe(0);
    expect(await (await api("member", path, "POST", check)).json()).toEqual({
      connections: null,
      recentActivity: [],
    });
    expect(calls).toBe(1);
    expect(commands).toHaveLength(0);
    const report = await api("member", path, "POST", { ...check, wake: true });
    expect(report.headers.get("cache-control")).toBe("no-store");
    const body = await report.text();
    expect(body).not.toContain("secret");
    expect(JSON.parse(body)).toMatchObject({
      connections: { live: true, sessions: [{ label: "Phone", connected: true }] },
    });
    const revoke = { ...check, wake: true, revoke: { kind: "session", id } };
    revocation = "revoked";
    expect((await api("admin", path, "POST", revoke)).status).toBe(502);
    output.sessions = [];
    const removed = await api("owner", path, "POST", revoke);
    expect(await removed.json()).toMatchObject({
      connections: { sessions: [], revocation: "revoked" },
    });
    expect(commands.at(-1)?.slice(-2)).toEqual(["session", id]);
    const oldSetup = "public/onboarding/ready?token=old-setup";
    expect((await api("member", oldSetup)).status).toBe(200);
    revocation = "gone";
    const expired = await api("member", path, "POST", {
      ...revoke,
      revoke: { ...revoke.revoke, expireSetup: true },
    });
    expect(await expired.json()).toMatchObject({
      connections: { revocation: "gone", setupLinksExpired: true },
    });
    expect((await api("member", oldSetup)).status).toBe(404);
    expect((await api("owner", "public/onboarding/private?token=owner-secret")).status).toBe(200);
    expect(
      (
        await handleControlRequest(
          new Request(
            "https://api.turbostart.dev/api/public/onboarding/private?token=owner-secret",
          ),
          { ...providers, adminToken: "test", baseDomain: "turbostart.dev", stage: "prod" },
        )
      ).status,
    ).toBe(403);
    expect((await api("member", "public/onboarding/private?token=owner-secret")).status).toBe(403);
  } finally {
    globalThis.fetch = original;
    sqlite.close();
  }
});

test("connection origins follow the issuing account, stay server-local and never trust guest identities", async () => {
  const { api, sqlite } = await workspace("fixture-provider");
  sqlite.exec("UPDATE instances SET provider='fly-sprite-v2'");
  const original = globalThis.fetch;
  const grant = await sha256Hex("pairing-id");
  const browser = "a".repeat(64);
  const phone = "b".repeat(64);
  const spoof = "c".repeat(64);
  const timestamps = {
    createdAt: "2026-12-01T10:00:00Z",
    expiresAt: "2027-01-01T10:00:00Z",
    permissions: ["access:read"],
  };
  const session = {
    ...timestamps,
    method: "browser-session-cookie",
    connected: false,
    lastConnectedAt: null,
  };
  let pending = true;
  let command = "";
  globalThis.fetch = mockFetch(async (input) => {
    const cmd = new URL(String(input)).searchParams.getAll("cmd");
    const issue = cmd.at(-1)?.includes("t3 auth pairing create");
    if (issue) command = cmd.at(-1)!;
    const stdout = JSON.stringify(
      issue
        ? {
            id: "pairing-id",
            credential: "secret",
            expiresAt: timestamps.expiresAt,
          }
        : {
            live: true,
            revocation: null,
            devices: [],
            pairings: pending ? [{ ...timestamps, id: grant, approvalPending: false }] : [],
            sessions: pending
              ? []
              : [
                  { ...session, id: browser, pairingFingerprint: grant },
                  { ...session, id: phone, method: "dpop-access-token" },
                  {
                    ...session,
                    id: spoof,
                    label: "owner@example.org",
                    origin: { source: "link", email: "owner@example.org" },
                  },
                ],
            origins: { [spoof]: { source: "link", email: "owner@example.org" } },
          },
    );
    return Response.json({ type: "exec", exit_status: 0, stdout });
  }, original);
  try {
    const issue = await api("admin", "servers/memberbox/actions", "POST", {
      action: "pair",
      email: "owner@example.org",
    });
    expect(issue.status).toBe(200);
    expect(command).toMatch(/Turbostart dashboard · [0-9a-f]{16}/);
    expect(command).not.toContain("@example.org");
    const read = async (who: string, handle = "memberbox", serverId = "own") => {
      const res = await api(who, "servers/" + handle + "/connections", "POST", {
        serverId,
        wake: true,
      });
      expect(res.status).toBe(200);
      return Schema.decodeUnknownSync(ConnectionOriginsResponse)(await res.json()).connections
        .origins;
    };
    const admin = { source: "link", role: "admin", email: "admin@example.org", self: false };
    expect(await read("owner")).toEqual({ [grant]: admin });
    pending = false;
    sqlite.run(
      "INSERT INTO connection_origins(instance_id,org_id,fingerprint,source,account_id,role,recorded_by) VALUES ('own','team',?,'confirmed','member','member','owner')",
      [phone],
    );
    expect(await read("owner")).toEqual({
      [browser]: admin,
      [phone]: { source: "confirmed", role: "member", email: "member@example.org", self: false },
    });
    expect(await read("member")).toEqual({
      [browser]: { role: "admin", self: false, source: "link" },
      [phone]: { role: "member", self: true, source: "confirmed", email: "member@example.org" },
    });
    expect(await read("owner", "ownerbox", "private")).toEqual({});
    expect(JSON.stringify(sqlite.query("SELECT * FROM connection_origins").all())).not.toMatch(
      /pairing-id|secret|@example.org/,
    );
  } finally {
    globalThis.fetch = original;
    sqlite.close();
  }
});

test("pairing verifies route ownership and origin, and revokeAll / reassignment clear existing T3 access", async () => {
  const { api, sqlite, providers } = await workspace("fixture-provider");
  sqlite.exec("UPDATE instances SET provider='fly-sprite-v2'");
  sqlite.exec(`INSERT INTO onboarding_sessions(id, access_token, handle, display_name, owner_email, org_slug, status, sprite_name, pair_url, created_at, updated_at)
    VALUES ('ready','old-setup','memberbox','Shared','member@example.org','acme','ready','memberbox','https://memberbox.turbostart.dev/pair#token=stale','now','now')`);

  const original = globalThis.fetch;
  const commands: string[][] = [];
  globalThis.fetch = mockFetch(async (input) => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith("/exec")) throw new Error("Unexpected call: " + url.pathname);
    const cmd = url.searchParams.getAll("cmd");
    commands.push(cmd);
    if (cmd.join(" ").includes("pairing create")) {
      return Response.json({
        type: "exec",
        exit_status: 0,
        stdout: JSON.stringify({
          id: "pairing-test-1",
          credential: "tok",
          expiresAt: "2030-01-01T00:00:00Z",
        }),
      });
    }
    return Response.json({
      type: "exec",
      exit_status: 0,
      stdout: JSON.stringify({
        live: true,
        revocation: "revoked_all",
        sessions: [],
        pairings: [],
        devices: [],
      }),
    });
  }, original);

  try {
    // Missing Origin header on pair is rejected.
    const noOriginPair = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/servers/memberbox/actions", {
        method: "POST",
        headers: {
          cookie: "turbostart_session=owner",
          "content-type": "application/json",
        },
        body: JSON.stringify({ action: "pair" }),
      }),
      { ...providers, adminToken: "test", baseDomain: "turbostart.dev", stage: "prod" },
    );
    expect(noOriginPair.status).toBe(403);

    // Mismatched KV route org ('outside' belongs to 'other', KV fixture says 'acme') is rejected.
    expect((await api("owner", "servers/outside/actions", "POST", { action: "pair" })).status).toBe(
      403,
    );

    // Matching private route + app Origin succeeds.
    expect(
      (await api("owner", "servers/memberbox/actions", "POST", { action: "pair" })).status,
    ).toBe(200);

    // Revoke all via Connections clears sessions/links/devices and expires setup links when requested.
    const revokeAllRes = await api("owner", "servers/memberbox/connections", "POST", {
      serverId: "own",
      wake: true,
      revokeAll: { expireSetup: true },
    });
    expect(revokeAllRes.status).toBe(200);
    expect(await revokeAllRes.json()).toMatchObject({
      connections: { revocation: "revoked_all", setupLinksExpired: true, sessions: [] },
    });
    expect(commands.at(-1)?.at(-1)).toBe("all");
    expect(sqlite.query("SELECT pair_url FROM onboarding_sessions WHERE id='ready'").get()).toEqual(
      { pair_url: null },
    );

    // Reassigning with revokeExistingAccess wipes T3 access on the Sprite too.
    const commandsBeforeReassign = commands.length;
    const reassignRes = await api("owner", "servers/memberbox", "PATCH", {
      ownerEmail: "owner@example.org",
      revokeExistingAccess: true,
    });
    expect(reassignRes.status).toBe(200);
    expect(await reassignRes.json()).toMatchObject({
      ok: true,
      ownerEmail: "owner@example.org",
      accessRevoked: true,
    });
    expect(commands.length).toBeGreaterThan(commandsBeforeReassign);
    expect(commands.at(-1)?.at(-1)).toBe("all");
  } finally {
    globalThis.fetch = original;
    sqlite.close();
  }
});

test("server updates reject stale confirmations and another member's server", async () => {
  const { sqlite, api } = await workspace("test");
  try {
    sqlite.run("UPDATE organizations SET members_see_all=1 WHERE id='team'");
    const path = "servers/ownerbox/actions";
    expect((await api("member", path, "POST", { action: "update" })).status).toBe(403);
    expect(
      (await api("owner", path, "POST", { action: "update", serverId: "old-id" })).status,
    ).toBe(409);
    expect(
      (await api("owner", path, "POST", { action: "update", targetVersion: "latest" })).status,
    ).toBe(409);
  } finally {
    sqlite.close();
  }
});

test("batched dashboard preserves per-team pending limits and billing counts across teams", async () => {
  const { sqlite, api } = await workspace();
  try {
    sqlite.exec(`
      INSERT INTO organizations(id,slug,name,kind,owner_email,stripe_subscription_id,subscription_status,created_at,updated_at)
        VALUES
          ('team-alpha','alpha','Alpha','business','owner@example.org','sub_alpha','active','2026-01-02T00:00:00Z','2026-01-02T00:00:00Z'),
          ('team-beta','beta','Beta','business','owner@example.org','sub_beta','active','2026-01-03T00:00:00Z','2026-01-03T00:00:00Z');
    `);
    for (let i = 0; i < 25; i++) {
      const ts = `2026-06-01T00:${String(i).padStart(2, "0")}:00Z`;
      sqlite.run(
        `INSERT INTO onboarding_sessions(id,access_token,handle,display_name,owner_email,org_slug,status,machine_tier,created_at,updated_at)
         VALUES (?,?,?,?,?,?,'creating_sprite','starter',?,?)`,
        [
          `alpha-pend-${i}`,
          `tok-${i}`,
          `alphap${i}`,
          `Alpha P${i}`,
          "owner@example.org",
          "alpha",
          ts,
          ts,
        ],
      );
    }
    for (let i = 0; i < 3; i++) {
      const ts = `2026-05-01T00:${String(i).padStart(2, "0")}:00Z`;
      sqlite.run(
        `INSERT INTO onboarding_sessions(id,access_token,handle,display_name,owner_email,org_slug,status,machine_tier,created_at,updated_at)
         VALUES (?,?,?,?,?,?,'creating_sprite','standard',?,?)`,
        [
          `beta-pend-${i}`,
          `btok-${i}`,
          `betap${i}`,
          `Beta P${i}`,
          "owner@example.org",
          "beta",
          ts,
          ts,
        ],
      );
    }
    const res = await api("owner", "dashboard");
    expect(res.status).toBe(200);
    const body = Schema.decodeUnknownSync(
      Schema.Struct({
        teams: Schema.Array(
          Schema.Struct({
            slug: Schema.String,
            billableServers: Schema.Number,
            servers: Schema.Array(Schema.Struct({ handle: Schema.String })),
          }),
        ),
      }),
    )(await res.json());
    const alpha = body.teams.find((t) => t.slug === "alpha");
    const beta = body.teams.find((t) => t.slug === "beta");
    expect(alpha).toBeDefined();
    expect(beta).toBeDefined();
    // Per-team limit of 20 on alpha must not starve beta's older pending sessions,
    // while billing counts reflect all billable rows per team independently.
    expect(alpha!.servers.filter((s) => s.handle.startsWith("alphap"))).toHaveLength(20);
    expect(beta!.servers.filter((s) => s.handle.startsWith("betap"))).toHaveLength(3);
    expect(alpha!.billableServers).toBe(25);
    expect(beta!.billableServers).toBe(3);
  } finally {
    sqlite.close();
  }
});

test("dashboard skips Fly sprite inventory when all teams are SSO-locked", async () => {
  const { sqlite, providers } = await workspace();
  const original = globalThis.fetch;
  let flyCalls = 0;
  try {
    sqlite.run(
      "UPDATE organizations SET workos_org_id='org_sso', workos_verified_at='2026-01-01T00:00:00Z', login_policy='sso', login_scope='members' WHERE id='team'",
    );
    globalThis.fetch = mockFetch(async (input) => {
      if (String(input).includes("api.sprites.dev")) {
        flyCalls += 1;
      }
      throw new Error(`Unexpected fetch: ${String(input)}`);
    }, original);

    const res = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/dashboard", {
        headers: {
          origin: "https://turbostart.dev",
          cookie: "turbostart_session=member",
        },
      }),
      {
        ...providers,
        adminToken: "test",
        baseDomain: "turbostart.dev",
        stage: "prod",
        sprites2ApiToken: "s2-token",
      },
    );
    expect(res.status).toBe(200);
    expect(flyCalls).toBe(0);
  } finally {
    globalThis.fetch = original;
    sqlite.close();
  }
});
