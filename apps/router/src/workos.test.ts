import { expect, test } from "bun:test";
import type * as cf from "@cloudflare/workers-types";
import { Schema } from "effect";
import { sessionCookieName, sha256Hex } from "./auth.ts";
import { handleControlRequest, type ControlPlaneDeps } from "./control-api.ts";
import { mockFetch, testDatabase, testKv } from "./test-database.ts";
import { identityClient, syncWorkOS, type WorkOSConfig } from "./workos-sync.ts";

const WorkosAuthenticateBody = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  organization_id: Schema.optionalKey(Schema.String),
  pending_authentication_token: Schema.optionalKey(Schema.String),
});

const DashboardTeamsResponse = Schema.Struct({
  teams: Schema.Array(Schema.Struct({ slug: Schema.String })),
});
const baseDomain = "turbostart.dev";
const stage = "staging";
const dashboard = "https://canary.turbostart.dev/dashboard";
const api = "https://api.canary.turbostart.dev";
const workos: WorkOSConfig = {
  apiKey: "sk_test_fixture",
  clientId: "client_fixture",
};
const owner = { id: "user_owner", email: "owner@example.org", email_verified: true };
const membership = {
  id: "om_fixture",
  status: "active",
  user_id: owner.id,
  organization_id: "org_acme",
};

function fixture() {
  const { sqlite, db } = testDatabase();
  sqlite.exec(`
    INSERT INTO accounts(id,email,created_at,updated_at) VALUES ('account','owner@example.org','now','now');
    INSERT INTO organizations(id,slug,name,kind,owner_email,created_at,updated_at)
      VALUES ('team','acme','Acme','business','owner@example.org','now','now');
    INSERT INTO members(id,org_id,email,role,created_at) VALUES ('owner','team','owner@example.org','owner','now');
  `);
  const outbox: cf.EmailMessageBuilder[] = [];
  const delivery = { reject: false, recipient: owner.email };
  const deps: ControlPlaneDeps = {
    db,
    stage,
    workos,
    baseDomain,
    emailSendingDomain: "mail.turbostart.dev",
    sendEmailBinding: {
      async send(message: cf.EmailMessageBuilder | cf.EmailMessage) {
        if (!("subject" in message) || delivery.reject) throw new Error("Mail delivery failed");
        outbox.push(message);
        return { messageId: "test-message" };
      },
    },
    adminToken: "unused",
    stripeApiKey: "rk_test_fixture",
    stripeWebhookSecret: "whsec_fixture",
    stripePortalConfigId: "bpc_fixture",
    stripePrices: {
      starter: { personal: "price_personal", business: "price_team" },
      standard: { personal: "price_dev", business: "price_team_dev" },
      pro: { personal: "price_power", business: "price_team_power" },
    },
    sprites2ApiToken: "test",
    kv: testKv().kv,
    scheduleBackground: (task) => void task.catch(() => undefined),
  };
  const created = new Date().toISOString();
  const expires = new Date(Date.now() + 60_000).toISOString();
  const session = {
    id: "session_a",
    user_id: owner.id,
    auth_method: "magic_code",
    status: "active",
    created_at: created,
    updated_at: created,
    expires_at: expires,
  };
  const state = {
    user: { ...owner, external_id: "turbostart:staging:account:account" },
    session,
    method: "MagicAuth",
    choose: false,
    unavailable: false,
    active: true,
    createdMemberships: 0,
  };
  const original = globalThis.fetch;
  globalThis.fetch = mockFetch(async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.href === "https://api.stripe.com/v1/checkout/sessions" && req.method === "POST")
      return Response.json({
        id: "cs_test_reserved",
        url: "https://checkout.stripe.com/c/pay/test",
      });
    if (url.origin !== "https://api.workos.com") throw Error("Unexpected request");
    const list = <T>(data: readonly T[]) =>
      Response.json({ object: "list", data, list_metadata: { after: null, before: null } });
    const route = req.method + " " + url.pathname;
    switch (route) {
      case "GET /organizations/external_id/turbostart:staging:team":
      case "GET /organizations/external_id/turbostart%3Astaging%3Ateam":
      case "GET /organizations/org_acme":
        return Response.json({
          id: "org_acme",
          name: "Acme",
          external_id: "turbostart:staging:team",
          domains: [],
        });
      case "GET /user_management/users":
        return list([state.user]);
      case "GET /user_management/users/user_owner":
        return Response.json(state.user);
      case "GET /user_management/organization_memberships":
        if (state.unavailable) return Response.json({ message: "retry" }, { status: 403 });
        return list(state.active ? [membership] : []);
      case "POST /user_management/organization_memberships":
        state.createdMemberships++;
        return Response.json(membership);
      case "GET /user_management/users/user_owner/sessions":
        return list([session]);
      case "POST /user_management/sessions/revoke":
        session.status = "revoked";
        return new Response(null, { status: 204 });
      case "POST /user_management/magic_auth":
        return Response.json({
          id: "magic",
          code: "054321",
          created_at: created,
          updated_at: created,
          expires_at: expires,
          email: delivery.recipient,
          user_id: owner.id,
        });
      case "POST /user_management/authenticate": {
        const data = Schema.decodeUnknownSync(WorkosAuthenticateBody)(await req.json());
        if (state.choose && !data.pending_authentication_token)
          return Response.json(
            {
              code: "organization_selection_required",
              user: state.user,
              pending_authentication_token: "pending",
              organizations: [{ id: "org_foreign" }, { id: "org_acme" }],
            },
            { status: 403 },
          );
        if (state.choose ? data.organization_id !== "org_acme" : data.code !== "054321")
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        return Response.json({
          user: state.user,
          authentication_method: state.method,
          organization_id: data.organization_id,
          access_token:
            "header." +
            btoa(JSON.stringify({ sid: session.id, sub: state.user.id })) +
            ".signature",
          refresh_token: "provider-only",
        });
      }
      default:
        throw Error("Unmocked WorkOS endpoint " + route);
    }
  }, original);
  const request = (
    path: string,
    body?: Schema.Json,
    cookie = "",
    override?: Partial<ControlPlaneDeps>,
  ) =>
    handleControlRequest(
      new Request(api + "/api/" + path, {
        method: body !== undefined ? "POST" : "GET",
        headers: { origin: new URL(dashboard).origin, cookie, "content-type": "application/json" },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
      override ? { ...deps, ...override } : deps,
    );
  const login = () => request("auth/verify-code", { email: owner.email, code: "054321" });
  const sync = () => syncWorkOS({ db, stage, client: identityClient(workos) });
  return {
    request,
    login,
    sync,
    state,
    outbox,
    delivery,
    sqlite,
    [Symbol.dispose]() {
      globalThis.fetch = original;
      sqlite.close();
    },
  };
}

test("only WorkOS email codes can sign in and logout revokes the upstream session", async () => {
  using f = fixture();
  const sent = await f.request("auth/request-code", { email: owner.email });
  expect(sent.status).toBe(200);
  expect(await sent.text()).not.toContain("054321");
  expect(f.outbox).toHaveLength(1);
  expect(f.outbox[0]).toMatchObject({
    from: { name: "TurboStart", email: "login@mail.turbostart.dev" },
    to: owner.email,
    subject: "Your TurboStart sign-in code",
  });
  expect(f.outbox[0]?.text).toContain("054321");
  expect(f.outbox[0]?.html).toContain("054321");
  expect((await f.request("auth/verify-code", { email: owner.email, code: "123123" })).status).toBe(
    401,
  );
  f.state.user.email_verified = false;
  expect((await f.login()).status).toBe(401);
  f.state.user.email_verified = true;
  f.state.method = "GoogleOAuth";
  expect((await f.login()).status).toBe(401);
  f.state.method = "MagicAuth";
  const response = await f.login();
  expect(response.status).toBe(200);
  const setCookie = response.headers.getSetCookie()[0]!;
  expect(setCookie).toContain(sessionCookieName(stage) + "=");
  expect(setCookie).toContain("HttpOnly");
  expect(setCookie).not.toContain("Domain=");
  expect(await response.json()).toEqual({
    ok: true,
    account: { id: "account", email: owner.email },
  });
  const cookie = setCookie.split(";")[0]!;
  expect(await (await f.request("auth/me", undefined, cookie)).json()).toMatchObject({
    account: { id: "account" },
  });
  f.state.session.status = "revoked";
  expect((await f.request("dashboard", undefined, cookie)).status).toBe(401);
  f.state.session.status = "active";
  await f.request("auth/logout", {}, cookie);
  expect(f.state.session.status).toBe("revoked");
  expect(f.sqlite.query("SELECT * FROM account_sessions").all()).toEqual([]);
});

test("a mismatched recipient or a delivery failure never reports a sent code", async () => {
  using f = fixture();
  for (const reject of [false, true]) {
    f.delivery.reject = reject;
    f.delivery.recipient = reject ? owner.email : "different@example.org";
    const res = await f.request("auth/request-code", { email: owner.email });
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("054321");
  }
  expect(f.outbox).toHaveLength(0);
  f.delivery.reject = false;
  f.delivery.recipient = owner.email;
  const unconfiguredMe = await f.request("auth/me", undefined, "", { workos: undefined });
  expect(unconfiguredMe.status).toBe(200);
  expect(await unconfiguredMe.json()).toMatchObject({
    workosConfigured: false,
    emailDeliveryConfigured: false,
  });
  const unconfigured = await f.request("auth/request-code", { email: owner.email }, "", {
    workos: undefined,
  });
  expect(unconfigured.status).toBe(503);
  expect(f.outbox).toHaveLength(0);
});

test("only the granted WorkOS account can register protected personal and brand handles", async () => {
  using f = fixture();
  await f.sync();
  const login = await f.login();
  const cookie = login.headers.getSetCookie()[0]!.split(";")[0]!;
  const lookup = async (handle: string, session = cookie) =>
    (await f.request("public/availability?handle=" + handle, undefined, session)).json();
  const order = { servers: [{ handle: "loro" }, { handle: "william" }] };
  const signup = { handle: "tryloro", email: owner.email };
  expect(await lookup("loro")).toMatchObject({ available: false });
  expect(
    (await f.request("teams/acme/servers", { ...order, canUseReservedHandles: true }, cookie))
      .status,
  ).toBe(400);
  f.sqlite.exec("UPDATE accounts SET can_use_reserved_handles=1 WHERE id='account'");
  for (const path of ["auth/me", "dashboard"]) {
    expect(await (await f.request(path, undefined, cookie)).json()).toMatchObject({
      account: { canUseReservedHandles: true },
    });
  }
  expect(await lookup("loro")).toMatchObject({ available: true });
  expect(await lookup("loro", "")).toMatchObject({ available: false });
  expect((await f.request("public/signup", signup)).status).toBe(400);
  expect(
    (await f.request("public/signup", { ...signup, email: "other@example.org" }, cookie)).status,
  ).toBe(400);
  expect(await lookup("api")).toMatchObject({ available: false });
  expect(
    (
      await f.request(
        "teams/acme/servers",
        { servers: [{ handle: "otherbox" }, { handle: "api" }] },
        cookie,
      )
    ).status,
  ).toBe(400);
  expect((await f.request("teams", { name: "Loro", slug: "loro" }, cookie)).status).toBe(400);
  expect((await f.request("teams/acme/servers", order, cookie)).status).toBe(201);
  expect(await lookup("loro")).toMatchObject({ available: true });
  expect(await lookup("loro", "")).toMatchObject({ available: false });
  expect(
    f.sqlite
      .query("SELECT count(*) AS n FROM onboarding_sessions WHERE status='awaiting_payment'")
      .get(),
  ).toEqual({ n: 2 });
  f.sqlite.exec("UPDATE accounts SET can_use_reserved_handles=0");
  expect(await lookup("formbro")).toMatchObject({ available: false });
});

test("a migrated owner can verify again and claim a reserved name with the same draft", async () => {
  using f = fixture();
  await f.sync();
  const token = crypto.randomUUID();
  const oldCookie = sessionCookieName(stage, false) + "=" + token;
  f.sqlite.run(
    "INSERT INTO account_sessions(id,account_id,token_hash,expires_at,created_at,last_seen_at) VALUES ('old','account',?,'2099-01-01','now','now')",
    [await sha256Hex(token)],
  );
  f.sqlite.exec(
    "UPDATE accounts SET can_use_reserved_handles=1; UPDATE organizations SET slug='clutchd', kind='personal'",
  );
  const draft = { servers: [{ handle: "clutchd" }] };
  const dashboard = await (await f.request("dashboard", undefined, oldCookie)).json();
  expect(dashboard).toMatchObject({ account: { reservedHandlesRequireSignIn: true } });
  expect(dashboard).not.toHaveProperty("account.canUseReservedHandles");
  const blocked = await f.request("teams/clutchd/servers", draft, oldCookie);
  expect(blocked.status).toBe(403);
  expect(await blocked.json()).toMatchObject({ requiresVerification: true });
  expect(f.sqlite.query("SELECT count(*) AS n FROM onboarding_sessions").get()).toEqual({ n: 0 });
  const login = await f.login();
  const cookie = login.headers.getSetCookie()[0]!.split(";")[0]!;
  expect(await login.json()).toMatchObject({ account: { canUseReservedHandles: true } });
  for (const header of [cookie + "; " + oldCookie, oldCookie + "; " + cookie]) {
    expect(await (await f.request("auth/me", undefined, header)).json()).toMatchObject({
      workosSession: true,
      account: { canUseReservedHandles: true },
    });
    expect(
      await (await f.request("public/availability?handle=clutchd", undefined, header)).json(),
    ).toMatchObject({ available: true });
  }
  const created = await f.request("teams/clutchd/servers", draft, cookie + "; " + oldCookie);
  expect(created.status).toBe(201);
  expect(await created.json()).toMatchObject({ mode: "checkout", count: 1 });
  expect(f.sqlite.query("SELECT handle, org_slug FROM onboarding_sessions").all()).toEqual([
    { handle: "clutchd", org_slug: "clutchd" },
  ]);
});

test("a migrated email session keeps its expiry and respects WorkOS membership removal", async () => {
  using f = fixture();
  f.state.user.email_verified = false;
  const token = crypto.randomUUID();
  const cookie = sessionCookieName(stage) + "=" + token;
  f.sqlite.run(
    "INSERT INTO account_sessions(id,account_id,token_hash,expires_at,created_at,last_seen_at) VALUES ('old','account',?,'2099-01-01','now','now')",
    [await sha256Hex(token)],
  );
  await f.sync();
  f.sqlite.exec("UPDATE accounts SET can_use_reserved_handles=1");
  expect(
    await (await f.request("public/availability?handle=loro", undefined, cookie)).json(),
  ).toMatchObject({ available: false });
  const dashboard = async () => (await f.request("dashboard", undefined, cookie)).json();
  expect(await dashboard()).toMatchObject({ teams: [{ slug: "acme" }] });
  f.state.active = false;
  expect(await dashboard()).toMatchObject({ teams: [] });
  f.sqlite.exec("UPDATE account_sessions SET expires_at='2020-01-01'");
  expect((await f.request("dashboard", undefined, cookie)).status).toBe(401);
});

test("sync retries failures, pins identities and only selects a linked WorkOS organization", async () => {
  using f = fixture();
  f.state.unavailable = true;
  expect(await f.sync()).toEqual({ processed: 3, failed: 2 });
  expect(f.sqlite.query("SELECT workos_org_id FROM organizations").get()).toEqual({
    workos_org_id: null,
  });
  f.state.unavailable = false;
  f.sqlite.exec("UPDATE workos_sync SET next_attempt=0");
  expect(await f.sync()).toEqual({ processed: 2, failed: 0 });
  expect(f.sqlite.query("SELECT workos_user_id,role FROM members").get()).toEqual({
    workos_user_id: owner.id,
    role: "owner",
  });
  expect(f.sqlite.query("SELECT workos_org_id,login_policy FROM organizations").get()).toEqual({
    workos_org_id: "org_acme",
    login_policy: "optional",
  });
  expect(await f.sync()).toEqual({ processed: 0, failed: 0 });
  f.state.choose = true;
  const response = await f.login();
  expect(response.status).toBe(200);
  const cookie = response.headers.getSetCookie()[0]!.split(";")[0]!;
  const teams = async () =>
    Schema.decodeUnknownSync(DashboardTeamsResponse)(
      await (await f.request("dashboard", undefined, cookie)).json(),
    ).teams;
  expect(await teams()).toHaveLength(1);
  f.state.active = false;
  expect(await teams()).toEqual([]);
  f.sqlite.exec("INSERT INTO workos_sync(action,record_id) VALUES ('member','owner')");
  await f.sync();
  expect(f.state.createdMemberships).toBe(0);
  expect((await f.request("teams/acme/servers", {}, cookie)).status).toBe(404);
});

test("verifiedAccount exits early across paginated sessions, paginates memberships concurrently, and fails closed on cursor cycles", async () => {
  const { sqlite, db } = testDatabase();
  const created = new Date().toISOString();
  const expires = new Date(Date.now() + 60_000).toISOString();
  sqlite.exec(`
    INSERT INTO accounts(id,email,workos_user_id,created_at,updated_at)
      VALUES ('acc','power@example.org','user_power','now','now');
    INSERT INTO organizations(id,slug,name,kind,owner_email,workos_org_id,created_at,updated_at)
      VALUES ('org1','acme','Acme','business','power@example.org','org_150','now','now');
    INSERT INTO members(id,org_id,email,role,workos_user_id,created_at)
      VALUES ('m1','org1','power@example.org','owner','user_power','now');
  `);
  const token = crypto.randomUUID();
  sqlite.run(
    "INSERT INTO account_sessions(id,account_id,token_hash,expires_at,created_at,last_seen_at,workos_user_id,workos_session_id,workos_method) VALUES ('s1','acc',?,'2099-01-01','now','now','user_power','sess_target','MagicAuth')",
    [await sha256Hex(token)],
  );
  const cookie = `${sessionCookieName(stage)}=${token}`;

  let sessionPagesRequested = 0;
  let membershipPagesRequested = 0;
  let cycleMemberships = false;
  let cycleSessions = false;
  let targetOnPage = 1;
  const original = globalThis.fetch;
  globalThis.fetch = mockFetch(async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.pathname === "/user_management/users/user_power") {
      return Response.json({
        id: "user_power",
        email: "power@example.org",
        email_verified: true,
        created_at: created,
        updated_at: created,
      });
    }
    if (url.pathname === "/user_management/users/user_power/sessions") {
      sessionPagesRequested++;
      expect(url.searchParams.get("limit")).toBe("100");
      expect(url.searchParams.get("order")).toBe("desc");
      const after = url.searchParams.get("after");
      const pageNum = after === "same" ? 2 : after ? Number(after.slice(4)) + 1 : 1;
      const items =
        pageNum === targetOnPage
          ? [
              {
                id: "sess_target",
                user_id: "user_power",
                auth_method: "magic_code",
                status: "active",
                created_at: created,
                updated_at: created,
                expires_at: expires,
              },
            ]
          : [
              {
                id: `sess_other_${pageNum}`,
                user_id: "user_power",
                auth_method: "magic_code",
                status: "active",
                created_at: created,
                updated_at: created,
                expires_at: expires,
              },
            ];
      return Response.json({
        object: "list",
        data: items,
        list_metadata: {
          before: null,
          after: cycleSessions ? "same" : pageNum < 3 ? `cur_${pageNum}` : null,
        },
      });
    }
    if (url.pathname === "/user_management/organization_memberships") {
      membershipPagesRequested++;
      expect(url.searchParams.get("limit")).toBe("100");
      const after = url.searchParams.get("after");
      if (cycleMemberships) {
        return Response.json({
          object: "list",
          data: [
            {
              id: "om_1",
              user_id: "user_power",
              organization_id: "org_1",
              status: "active",
            },
          ],
          list_metadata: { before: null, after: "loop_cursor" },
        });
      }
      if (!after) {
        return Response.json({
          object: "list",
          data: [
            {
              id: "om_1",
              user_id: "user_power",
              organization_id: "org_1",
              status: "active",
            },
          ],
          list_metadata: { before: null, after: "om_page_2" },
        });
      }
      return Response.json({
        object: "list",
        data: [
          {
            id: "om_150",
            user_id: "user_power",
            organization_id: "org_150",
            status: "active",
          },
        ],
        list_metadata: { before: null, after: null },
      });
    }
    throw new Error(`Unexpected fetch ${url.href}`);
  });

  const deps: ControlPlaneDeps = {
    db,
    stage,
    workos,
    baseDomain,
    adminToken: "unused",
    kv: testKv().kv,
  };
  try {
    // Page 1 match stops immediately (does not fetch pages 2 or 3)
    const ok1 = await handleControlRequest(
      new Request(`${api}/api/dashboard`, { headers: { cookie } }),
      deps,
    );
    expect(ok1.status).toBe(200);
    expect(sessionPagesRequested).toBe(1);
    expect(membershipPagesRequested).toBe(2);
    const body1 = Schema.decodeUnknownSync(DashboardTeamsResponse)(await ok1.json());
    expect(body1.teams).toEqual([{ slug: "acme" }]);

    // Page 2 match walks to page 2 and stops before page 3
    sessionPagesRequested = 0;
    membershipPagesRequested = 0;
    targetOnPage = 2;
    const ok2 = await handleControlRequest(
      new Request(`${api}/api/dashboard`, { headers: { cookie } }),
      deps,
    );
    expect(ok2.status).toBe(200);
    expect(sessionPagesRequested).toBe(2);

    // Repeated session pagination cursor fails closed even when the target session is on that page
    cycleSessions = true;
    targetOnPage = 2;
    const sessionCycleFailed = await handleControlRequest(
      new Request(`${api}/api/dashboard`, { headers: { cookie } }),
      deps,
    );
    expect(sessionCycleFailed.status).toBe(401);
    cycleSessions = false;

    // Repeated membership pagination cursor fails closed (401)
    cycleMemberships = true;
    const failed = await handleControlRequest(
      new Request(`${api}/api/dashboard`, { headers: { cookie } }),
      deps,
    );
    expect(failed.status).toBe(401);
  } finally {
    globalThis.fetch = original;
    sqlite.close();
  }
});

test("public availability skips WorkOS verification for ordinary handles while preserving reserved and resume checks", async () => {
  using f = fixture();
  const login = await f.login();
  const cookie = login.headers.getSetCookie()[0]!.split(";")[0]!;
  await f.sync();
  f.sqlite.exec("UPDATE accounts SET can_use_reserved_handles=1");

  let workosCalls = 0;
  const wrapped = globalThis.fetch;
  globalThis.fetch = mockFetch(async (input, init) => {
    const req = new Request(input, init);
    if (new URL(req.url).origin === "https://api.workos.com") workosCalls++;
    return wrapped(input, init);
  });
  try {
    // Ordinary available handle: 0 WorkOS calls
    const normal = await f.request("public/availability?handle=ordinaryname", undefined, cookie);
    expect(await normal.json()).toEqual({ available: true, handle: "ordinaryname" });
    expect(workosCalls).toBe(0);

    // Invalid non-reserved handle: 0 WorkOS calls
    const invalid = await f.request("public/availability?handle=ab", undefined, cookie);
    expect(await invalid.json()).toMatchObject({ available: false });
    expect(workosCalls).toBe(0);

    // Reserved brand handle: verifies account and allows authorized owner
    const reserved = await f.request("public/availability?handle=loro", undefined, cookie);
    expect(await reserved.json()).toEqual({ available: true, handle: "loro" });
    expect(workosCalls).toBeGreaterThan(0);

    // Malformed brand handle preserves privileged rejection reason
    workosCalls = 0;
    const malformedBrand = await f.request(
      "public/availability?handle=form-bro",
      undefined,
      cookie,
    );
    expect(await malformedBrand.json()).toEqual({
      available: false,
      handle: "form-bro",
      reason: "Use 3 to 32 lowercase letters (a–z) or digits (0–9).",
    });
    expect(workosCalls).toBeGreaterThan(0);

    // Resumable awaiting_payment reservation verifies owner
    workosCalls = 0;
    f.sqlite.exec(`
      INSERT INTO onboarding_sessions(id,access_token,handle,display_name,owner_email,org_slug,status,created_at,updated_at)
      VALUES ('o1','tok','resumable','Resumable','owner@example.org','acme','awaiting_payment','now','now');
    `);
    const resume = await f.request("public/availability?handle=resumable", undefined, cookie);
    expect(await resume.json()).toEqual({ available: true, handle: "resumable" });
    expect(workosCalls).toBeGreaterThan(0);
  } finally {
    globalThis.fetch = wrapped;
  }
});
