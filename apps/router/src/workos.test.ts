import { Database, type SQLQueryBindings } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type * as cf from "@cloudflare/workers-types";
import {
  createAccountSession,
  parseCookieHeader,
  resolveAuthenticatedAccount,
  sessionCookieName,
  sha256Hex,
} from "./auth.ts";
import { handleControlRequest, type ControlPlaneDeps } from "./control-api.ts";
import { accessFor, teamsFor } from "./team-access.ts";
import { callbackUri, verifiedAccount, type WorkOSConfig } from "./workos.ts";

const baseDomain = "turbostart.dev";
const stage = "staging";
const dashboard = "https://canary.turbostart.dev/dashboard";
const api = "https://api.canary.turbostart.dev";
const workos: WorkOSConfig = {
  apiKey: "sk_test_fixture",
  clientId: "client_fixture",
  enterpriseOrgs: [],
};
const owner = { id: "user_owner", email: "owner@example.org", email_verified: true };
const membership = {
  id: "om_fixture",
  status: "active",
  user_id: owner.id,
  organization_id: "org_acme",
};

function fixture() {
  const sqlite = new Database(":memory:");
  const dir = resolve(import.meta.dir, "../../../migrations");
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    sqlite.exec(readFileSync(resolve(dir, file), "utf8"));
  }
  const db = {
    batch: async (items: { run: () => unknown }[]) =>
      sqlite.transaction(() => items.map((item) => item.run()))(),
    prepare(sql: string) {
      const query = sqlite.query(sql);
      const bind = (...args: SQLQueryBindings[]) => ({
        first: async () => query.get(...args),
        all: async () => ({ results: query.all(...args) }),
        run: () => ({ meta: { changes: query.run(...args).changes } }),
      });
      return { ...bind(), bind };
    },
  } as unknown as cf.D1Database;
  sqlite.exec(`
    INSERT INTO organizations(id,slug,name,kind,owner_email,created_at,updated_at,workos_org_id,login_hours) VALUES
      ('acme','acme','Acme','business','owner@example.org','now','now','org_acme',4),
      ('other','other','Other','business','owner@example.org','now','now','org_other',12);
    INSERT INTO members(id,org_id,email,role,workos_user_id,created_at)
      VALUES ('owner','acme','owner@example.org','owner','user_owner','now');
  `);
  const cache = new Map<string, string>();
  const deps = {
    db,
    baseDomain,
    stage,
    workos,
    flyOrg: "test",
    scheduleBackground: (task) => void task,
    adminToken: "unused",
    kv: {
      get: async (key: string) => JSON.parse(cache.get(key) ?? "null"),
      put: async (key: string, value: string) => cache.set(key, value),
    } as unknown as cf.KVNamespace,
  } satisfies ControlPlaneDeps;

  // The installed worker SDK constructs PKCE and serializes all calls. Only its HTTP boundary is replaced.
  const calls: Request[] = [];
  const idp = {
    providers: new Map([
      ["GoogleOAuth", "accounts.google.com"],
      ["GitHubOAuth", "github.com"],
      ["AppleOAuth", "appleid.apple.com"],
      ["MicrosoftOAuth", "login.microsoftonline.com"],
    ]),
    users: [owner],
    memberships: [membership],
    unavailable: false,
    result: {
      user: owner,
      organization_id: "org_acme",
      authentication_method: "SSO",
      access_token: "only-at-provider",
      refresh_token: "only-at-provider",
    } as Record<string, unknown>,
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    calls.push(request);
    const url = new URL(request.url);
    const list = (data: unknown[]) =>
      Response.json({ object: "list", data, list_metadata: { before: null, after: null } });
    if (url.origin !== "https://api.workos.com") throw new Error("Unexpected HTTP destination");
    switch (request.method + " " + url.pathname) {
      case "GET /user_management/authorize": {
        const host = idp.providers.get(url.searchParams.get("provider") ?? "");
        return host
          ? Response.redirect("https://" + host + "/oauth")
          : new Response(null, { status: 404 });
      }
      case "GET /user_management/users":
        return list(idp.users);
      case "POST /user_management/users":
        return Response.json(owner);
      case "GET /user_management/organization_memberships":
        return idp.unavailable
          ? Response.json({ message: "unavailable" }, { status: 403 })
          : list(idp.memberships);
      case "POST /user_management/organization_memberships":
        return Response.json(membership);
      case "POST /user_management/authenticate":
        return Response.json(idp.result);
      default:
        throw new Error("Unexpected identity provider request");
    }
  }) as typeof fetch;

  function start(
    cookie = "",
    input: string | object = "acme",
    headers: Record<string, string> = {},
  ) {
    return handleControlRequest(
      new Request(api + "/api/auth/workos/start", {
        method: "POST",
        headers: {
          cookie,
          origin: new URL(dashboard).origin,
          "Content-Type": "application/json",
          ...headers,
        },
        body: JSON.stringify(typeof input === "string" ? { slug: input } : input),
      }),
      deps,
    );
  }
  async function login(cookie = "", input?: object) {
    const result = await start(cookie, input);
    expect(result.status).toBe(200);
    const body: unknown = await result.json();
    if (!body || typeof body !== "object" || !("url" in body) || typeof body.url !== "string")
      throw new Error("Missing authorization URL");
    const authorize = new URL(body.url);
    const header = result.headers.get("set-cookie");
    if (!header) throw new Error("Missing PKCE cookie");
    const state = authorize.searchParams.get("state");
    if (!state) throw new Error("Missing PKCE state");
    const verifier = parseCookieHeader(header)["__Host-turbostart_workos"];
    if (!verifier) throw new Error("Missing PKCE verifier");
    const url = callbackUri(deps) + "?state=" + encodeURIComponent(state) + "&code=fixture";
    const cookies = [cookie, header.split(";")[0]].filter(Boolean).join("; ");
    const callback = (target = url, browser = cookies) =>
      handleControlRequest(new Request(target, { headers: { cookie: browser } }), deps);
    return { authorize, state, verifier, cookies, callback, url, header };
  }
  async function emailSession(email = owner.email) {
    const { token } = await createAccountSession(db, email);
    return sessionCookieName(stage) + "=" + token;
  }
  return {
    db,
    sqlite,
    deps,
    idp,
    calls,
    start,
    login,
    emailSession,
    [Symbol.dispose]() {
      globalThis.fetch = originalFetch;
      sqlite.close();
    },
  };
}

function sessionCookie(response: Response) {
  return response.headers
    .getSetCookie()
    .find((item) => item.startsWith(sessionCookieName(stage) + "="));
}

function expectFailure(response: Response) {
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe(dashboard + "?workos=failed");
  expect(sessionCookie(response)).toBeUndefined();
  expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
}

test("WorkOS binds the S256 challenge to a host-only verifier, exact callback and one-use state", async () => {
  using f = fixture();
  const flow = await f.login();
  const query = flow.authorize.searchParams;
  expect(flow.authorize.origin + flow.authorize.pathname).toBe(
    "https://api.workos.com/user_management/authorize",
  );
  expect(query.get("client_id")).toBe(workos.clientId);
  expect(query.get("organization_id")).toBe("org_acme");
  expect(query.get("redirect_uri")).toBe(api + "/api/auth/workos/callback");
  expect(query.get("code_challenge_method")).toBe("S256");
  expect(query.get("code_challenge")).toBe(
    createHash("sha256").update(flow.verifier).digest("base64url"),
  );
  expect(flow.authorize.href).not.toContain(flow.verifier);
  expect(flow.header).toContain("Path=/; SameSite=Lax; HttpOnly; Secure");
  expect(flow.header).not.toContain("Domain=");
  expect(f.sqlite.query("SELECT state_hash,session_id FROM workos_login_attempts").get()).toEqual({
    state_hash: await sha256Hex(flow.state + "." + flow.verifier),
    session_id: null,
  });
  expectFailure(await flow.callback(flow.url.replace("api.canary.", "api-canary.")));
  expectFailure(await flow.callback(flow.url.replace(flow.state, "wrong")));
  expectFailure(await flow.callback(flow.url, "__Host-turbostart_workos=wrong"));
  expectFailure(await flow.callback(flow.url, ""));
  expect(f.calls).toHaveLength(0);
  const response = await flow.callback();
  expect(response.headers.get("location")).toBe(dashboard + "?workos=success&identity=acme");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("set-cookie")).not.toContain("only-at-provider");
  expect(await f.calls[0]?.json()).toMatchObject({
    grant_type: "authorization_code",
    code: "fixture",
    code_verifier: flow.verifier,
    client_id: workos.clientId,
  });
  expect(
    f.sqlite
      .query(
        "SELECT (workos_verified_at IS NOT NULL AND sso_verified_at IS NOT NULL) AS verified FROM organizations WHERE id='acme'",
      )
      .get(),
  ).toEqual({ verified: 1 });
  expectFailure(await flow.callback());
  expect(f.calls).toHaveLength(2);
});

test("enrollment binds an existing email session and rotates it into a single-workspace WorkOS session", async () => {
  using f = fixture();
  f.sqlite.exec("DELETE FROM members");
  f.idp.users = [];
  f.idp.memberships = [];
  const old = await f.emailSession();
  const flow = await f.login(old);
  expect(flow.authorize.searchParams.get("login_hint")).toBe(owner.email);
  expect(f.calls.map((request) => request.method + " " + new URL(request.url).pathname)).toEqual([
    "GET /user_management/users",
    "POST /user_management/users",
    "GET /user_management/organization_memberships",
    "POST /user_management/organization_memberships",
  ]);
  expect(await f.calls[1]?.json()).toEqual({ email: owner.email });
  expect(new URL(f.calls[2]!.url).searchParams.get("statuses")).toBe("active,pending,inactive");
  expect(await f.calls[3]?.json()).toEqual({ organization_id: "org_acme", user_id: owner.id });
  expect(
    f.sqlite.query("SELECT role,workos_user_id FROM members WHERE org_id='acme'").get(),
  ).toEqual({ role: "owner", workos_user_id: owner.id });
  f.idp.memberships = [membership];
  const response = await flow.callback();
  const cookie = sessionCookie(response);
  if (!cookie) throw new Error("Missing dashboard session");
  expect(cookie).toContain("HttpOnly");
  expect(cookie).toContain("Secure");
  expect(cookie).not.toContain("Domain=");
  const dashboardRequest = (cookie: string) =>
    new Request(api + "/api/dashboard", { headers: { cookie } });
  expect(await resolveAuthenticatedAccount(dashboardRequest(old), f.db, stage)).toBeNull();
  const req = dashboardRequest(cookie.split(";")[0]!);
  const account = await verifiedAccount(req, f.deps);
  if (!account) throw new Error("Missing verified WorkOS account");
  expect(account).toMatchObject({
    email: owner.email,
    workosOrgId: "org_acme",
    workosUserId: owner.id,
    workosMethod: "SSO",
  });
  expect((await teamsFor(f.db, account)).map((team) => team.slug)).toEqual(["acme"]);
  expect(
    f.sqlite
      .query("SELECT unixepoch(expires_at)-unixepoch(created_at) AS ttl FROM account_sessions")
      .all(),
  ).toEqual([{ ttl: 4 * 3600 }]);
  const membershipRequest = new URL(f.calls.at(-1)!.url);
  expect(membershipRequest.searchParams.get("statuses")).toBe("active");
  expect(membershipRequest.searchParams.get("organization_id")).toBe("org_acme");
  expect(membershipRequest.searchParams.get("user_id")).toBe(owner.id);
  f.idp.memberships = [{ ...membership, status: "inactive" }];
  expect(await verifiedAccount(req, f.deps)).toBeNull();
  f.idp.memberships = [membership];
  f.idp.unavailable = true;
  expect(await verifiedAccount(req, f.deps)).toBeNull();
  f.idp.unavailable = false;
  f.sqlite.exec("DELETE FROM members");
  expect(await verifiedAccount(req, f.deps)).toBeNull();
});

test("expired and switched browser sessions fail before exchanging the authorization code", async () => {
  using f = fixture();
  const old = await f.emailSession();
  const switched = await f.emailSession();
  const bound = await f.login(old);
  f.calls.length = 0;
  expectFailure(await bound.callback(bound.url, bound.cookies.replace(old, switched)));
  expectFailure(await bound.callback());
  const expired = await f.login();
  f.sqlite.exec("UPDATE workos_login_attempts SET expires_at=unixepoch()-1");
  expectFailure(await expired.callback());
  expect(f.calls).toHaveLength(0);
});

test("only known teammates can enroll, and missing, disabled or changed identities cannot be reactivated", async () => {
  using f = fixture();
  const old = await f.emailSession();
  const stranger = await f.emailSession("someone@example.org");
  expect((await f.start(stranger)).status).toBe(400);
  expect((await f.start(old, "acme", { authorization: "Bearer ts_agent_invalid" })).status).toBe(
    403,
  );
  expect((await f.start(old, "acme", { origin: "https://example.org" })).status).toBe(403);
  expect(f.calls).toHaveLength(0);

  f.idp.memberships = [];
  expect((await f.start(old)).status).toBe(502);
  f.idp.users = [];
  expect((await f.start(old)).status).toBe(502);
  expect(f.sqlite.query("SELECT workos_user_id FROM members").get()).toEqual({
    workos_user_id: owner.id,
  });
  f.idp.users = [{ ...owner, id: "user_changed" }];
  expect((await f.start(old)).status).toBe(502);
  f.idp.users = [owner];
  f.sqlite.exec("UPDATE members SET workos_user_id=NULL");
  for (const status of ["inactive", "pending"]) {
    f.idp.memberships = [{ ...membership, status }];
    expect((await f.start(old)).status).toBe(502);
  }
  expect(f.calls.every((request) => request.method === "GET")).toBe(true);
  expect(f.sqlite.query("SELECT * FROM workos_login_attempts").all()).toEqual([]);
  expect(f.sqlite.query("SELECT workos_user_id FROM members").get()).toEqual({
    workos_user_id: null,
  });
});

test("a callback requires verified email, the pinned user and organization, and an active membership", async () => {
  using f = fixture();
  const valid = f.idp.result;
  for (const override of [
    { user: { ...owner, email_verified: false } },
    { user: { ...owner, email: "someone@example.org" } },
    { user: { ...owner, id: "user_other" } },
    { organization_id: "org_other" },
    { impersonator: { email: "operator@example.org" } },
    { authentication_method: "Impersonation" },
  ]) {
    f.idp.result = { ...valid, ...override };
    expectFailure(await (await f.login()).callback());
  }
  f.idp.result = valid;
  for (const memberships of [
    [],
    [{ ...membership, status: "inactive" }],
    [{ ...membership, user_id: "user_other" }],
    [{ ...membership, organization_id: "org_other" }],
  ]) {
    f.idp.memberships = memberships;
    expectFailure(await (await f.login()).callback());
  }
  f.idp.unavailable = true;
  expectFailure(await (await f.login()).callback());
  expect(f.sqlite.query("SELECT id FROM account_sessions").all()).toEqual([]);
  expect(
    f.sqlite.query("SELECT id FROM organizations WHERE workos_verified_at IS NOT NULL").all(),
  ).toEqual([]);
});

test("members covered by SSO enforcement cannot verify an organization or use a password-only login", async () => {
  using f = fixture();
  f.sqlite.exec(`
    UPDATE organizations SET owner_email='another@example.org',login_policy='sso',login_scope='members' WHERE id='acme';
    UPDATE members SET role='member';
  `);
  f.idp.result.authentication_method = "Password";
  const blocked = await (await f.login()).callback();
  expect(blocked.headers.get("location")).toBe(dashboard + "?workos=required");
  expect(sessionCookie(blocked)).toBeUndefined();
  f.idp.result.authentication_method = "SSO";
  const success = await (await f.login()).callback();
  expect(success.headers.get("location")).toBe(dashboard + "?workos=success&workspace=acme");
  expect(sessionCookie(success)).toBeDefined();
  expect(
    f.sqlite
      .query("SELECT workos_verified_at,sso_verified_at FROM organizations WHERE id='acme'")
      .get(),
  ).toEqual({ workos_verified_at: null, sso_verified_at: null });
});

test("only configured sign-in choices are shown and cached, without following provider redirects", async () => {
  using f = fixture();
  f.idp.providers.delete("AppleOAuth");
  f.idp.providers.set("MicrosoftOAuth", "login.microsoftonline.com.example.invalid");
  const list = async () =>
    (await handleControlRequest(new Request(api + "/api/auth/providers"), f.deps)).json();
  expect(await list()).toEqual({ providers: ["Google", "GitHub"] });
  expect(await list()).toEqual({ providers: ["Google", "GitHub"] });
  expect(f.calls).toHaveLength(4);
  expect(
    f.calls.every((req) => req.redirect === "manual" && !req.headers.has("authorization")),
  ).toBe(true);
  for (const input of [
    { provider: "Apple" },
    { provider: "other" },
    { provider: "Google", slug: "acme" },
  ]) {
    expect((await f.start("", input)).status).toBeGreaterThanOrEqual(400);
  }
  expect(f.sqlite.query("SELECT * FROM social_login_attempts").all()).toEqual([]);
});

test("all four social methods reuse the verified email account without granting workspace SSO", async () => {
  using f = fixture();
  f.sqlite.exec(
    "UPDATE organizations SET owner_email='other@example.org', login_policy='sso'; UPDATE members SET role='member'",
  );
  await f.emailSession();
  const old = f.sqlite.query<{ id: string }, []>("SELECT id FROM accounts").get();
  for (const [provider, next] of [
    ["Google", "/dashboard?connect=studio"],
    ["GitHub", "/dashboard?approval=11111111-1111-4111-8111-111111111111"],
    ["Apple", "/dashboard?checkout=success&session_id=cs_test_123"],
    ["Microsoft", "//outside.example/"],
  ] as const) {
    const flow = await f.login("", { provider, next });
    const method = provider + "OAuth";
    expect(flow.authorize.searchParams.get("provider")).toBe(method);
    expect(flow.authorize.searchParams.has("organization_id")).toBe(false);
    expect(flow.authorize.searchParams.get("code_challenge_method")).toBe("S256");
    f.idp.result.authentication_method = method;
    f.idp.result.user = { ...owner, email: owner.email.toUpperCase() };
    const response = await flow.callback();
    expect(response.headers.get("location")).toBe(
      new URL(dashboard).origin + (next.startsWith("//") ? "/dashboard" : next),
    );
    const cookie = sessionCookie(response);
    if (!cookie) throw new Error("Missing personal session");
    const account = await verifiedAccount(new Request(api, { headers: { cookie } }), f.deps);
    if (!account) throw new Error("Missing account");
    expect(account).toMatchObject({ ...old, email: owner.email });
    expect(account.workosOrgId).toBeUndefined();
    const [team] = await teamsFor(f.db, account);
    if (!team) throw new Error("Missing team");
    expect(accessFor(team, account).locked).toBe(true);
    expectFailure(await flow.callback());
  }
  expect(f.sqlite.query("SELECT id FROM accounts").all()).toEqual([old]);
  expect(f.calls.some((call) => call.url.includes("organization_memberships"))).toBe(false);
  expect(
    f.sqlite.query("SELECT id FROM organizations WHERE workos_verified_at IS NOT NULL").all(),
  ).toEqual([]);
});

test("social sign-up preserves the plan and address, rejects unverified or mismatched identity, and recovers from cancellation", async () => {
  using f = fixture();
  const signup = { provider: "Google", signup: { tier: "pro", handle: "myserver" } };
  const expected = new URL(dashboard).origin + "/?start=1&tier=pro&handle=myserver";
  const valid = {
    ...f.idp.result,
    organization_id: undefined,
    authentication_method: "GoogleOAuth",
  };
  const canceled = await f.login("", signup);
  const error = await canceled.callback(
    canceled.url.replace("code=fixture", "error=access_denied"),
  );
  expect(error.headers.get("location")).toBe(expected + "&social=failed");
  expectFailure(await canceled.callback());
  for (const override of [
    { user: { ...owner, email_verified: false } },
    { authentication_method: "SSO" },
    { authentication_method: "GitHubOAuth" },
    { impersonator: { email: "operator@example.org" } },
  ]) {
    f.idp.result = { ...valid, ...override };
    const failed = await (await f.login("", signup)).callback();
    expect(failed.headers.get("location")).toBe(expected + "&social=failed");
    expect(sessionCookie(failed)).toBeUndefined();
  }
  expect(f.sqlite.query("SELECT id FROM accounts").all()).toEqual([]);
  f.idp.result = valid;
  const response = await (await f.login("", signup)).callback();
  expect(response.headers.get("location")).toBe(expected + "&social=success");
  expect(sessionCookie(response)).toBeDefined();
  expect(f.sqlite.query("SELECT email FROM accounts").all()).toEqual([{ email: owner.email }]);
  expect(f.sqlite.query("SELECT event,total FROM signup_counts ORDER BY event").all()).toEqual([
    { event: "auth:completed:Google", total: 1 },
    { event: "auth:started:Google", total: 6 },
  ]);
});
