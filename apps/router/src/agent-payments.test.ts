import { Database, type SQLQueryBindings } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import type * as cf from "@cloudflare/workers-types";
import { createAgentApproval, handleAgentApproval } from "./agent-payments.ts";
import { type AuthenticatedAccount, sha256Hex } from "./auth.ts";
import { releaseExpiredCheckout } from "./checkout.ts";
import { handleControlRequest } from "./control-api.ts";
import type { DashboardDeps } from "./dashboard-api.ts";

const owner: AuthenticatedAccount = {
  id: "account",
  email: "owner@example.org",
  sessionId: "browser",
};
const key = { id: "key", teamId: "org", scopes: ["provision"] };
const agent: AuthenticatedAccount = { ...owner, sessionId: key.id, agent: key };
const servers = [
  { handle: "opsbox", displayName: "Ops", ownerEmail: owner.email },
  { handle: "devbox", displayName: "Dev", ownerEmail: "dev@example.org" },
];

async function setup(active = false) {
  const sqlite = new Database(":memory:");
  const dir = resolve(import.meta.dir, "../../../migrations");
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    sqlite.exec(readFileSync(resolve(dir, file), "utf8"));
  }
  const db = {
    batch: async (items: { run: () => unknown }[]) =>
      sqlite.transaction(() => items.map((i) => i.run()))(),
    prepare(sql: string) {
      const statement = sqlite.query(sql);
      const bind = (...args: SQLQueryBindings[]) => ({
        first: async () => statement.get(...args),
        all: async () => ({ results: statement.all(...args) }),
        run: () => ({ meta: { changes: statement.run(...args).changes } }),
      });
      return { ...bind(), bind };
    },
  } as unknown as cf.D1Database;
  sqlite.exec(`
    INSERT INTO accounts (id,email,created_at,updated_at) VALUES ('account','owner@example.org','now','now');
    INSERT INTO organizations(id,slug,name,kind,owner_email,created_at,updated_at,workos_org_id)
      VALUES ('org','acme','Acme','business','owner@example.org','now','now','org_workos');
    INSERT INTO members(id,org_id,email,role,created_at) VALUES ('member','org','owner@example.org','owner','now');
    INSERT INTO members(id,org_id,email,role,created_at) VALUES ('dev','org','dev@example.org','member','now');
    INSERT INTO account_sessions(id,account_id,token_hash,expires_at,created_at,last_seen_at)
      VALUES ('browser','account','${await sha256Hex("session")}','2099-01-01','now','now');
    INSERT INTO agent_keys(id,org_id,account_id,name,token_hash,suffix,scopes,created_at,expires_at)
      VALUES ('key','org','account','CI','${await sha256Hex("ts_agent_test")}','test','["provision"]',unixepoch(),unixepoch()+3600);
  `);
  if (active)
    sqlite.exec(
      "UPDATE organizations SET stripe_subscription_id='sub',subscription_status='active'",
    );
  const team = {
    id: "org",
    slug: "acme",
    kind: "business",
    owner_email: owner.email,
    stripe_subscription_id: active ? "sub" : null,
    subscription_status: active ? "active" : "inactive",
  };
  const deps = {
    db,
    kv: { get: async () => null } as unknown as cf.KVNamespace,
    stage: "canary",
    baseDomain: "turbostart.dev",
    flyOrg: "test",
    sprites2ApiToken: "test",
    resendApiKey: "test",
    stripeApiKey: "test",
    stripeWebhookSecret: "test",
    stripePortalConfigId: "test",
    stripePrices: {
      starter: { personal: "p1", business: "b1" },
      standard: { personal: "p2", business: "b2" },
      pro: { personal: "p3", business: "b3" },
    },
  } satisfies DashboardDeps;
  return { sqlite, deps, team };
}

async function fixture(active = false) {
  const { sqlite, deps, team } = await setup(active);
  const quote = () => createAgentApproval(deps, agent, team, "standard", servers);
  const { status, body } = await quote();
  expect(status).toBe(402);
  if (
    !body ||
    typeof body !== "object" ||
    !("approvalId" in body) ||
    typeof body.approvalId !== "string"
  )
    throw Error("Missing approval id");
  const id = body.approvalId;
  const url = "https://api.canary.turbostart.dev/api/agent/approvals/" + id;
  const read = async (who: AuthenticatedAccount = agent) =>
    handleAgentApproval(new Request(url), deps, who, async () => null);
  const decide = (
    run: Parameters<typeof handleAgentApproval>[3],
    action = "approve",
    who: AuthenticatedAccount = owner,
    headers: Record<string, string> = {},
  ) =>
    handleAgentApproval(
      new Request(url + "/" + action, {
        method: "POST",
        headers: {
          origin: "https://canary.turbostart.dev",
          cookie: "other=secret; turbostart_session_canary=session",
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify({
          machineTier: "pro",
          servers: [],
          promoCode: "forged",
          confirmProration: true,
        }),
      }),
      deps,
      who,
      run,
    );
  return { sqlite, deps, id, body, quote, read, decide };
}

test("retries reuse a server-priced quote scoped to the issuing key and owner", async () => {
  const { id, body, quote, read, sqlite } = await fixture();
  expect(body).toMatchObject({
    mode: "approval",
    status: "pending",
    billing: "checkout",
    machineTier: "standard",
    quantity: 2,
    unitAmountCents: 3200,
    monthlyIncreaseCents: 6400,
    currency: "usd",
    workspace: "acme",
    requestedBy: "CI",
    approvalUrl: "https://canary.turbostart.dev/dashboard?approval=" + id,
    sendInvite: true,
  });
  expect(await quote()).toEqual({ status: 402, body });
  expect((await read()).body).toEqual(body);
  expect(JSON.stringify(body)).not.toContain("@");
  expect((await read({ ...owner, workosOrgId: "org_workos" })).body).toMatchObject({
    servers: [{ ownerEmail: owner.email }, { ownerEmail: "dev@example.org" }],
  });
  for (const who of [
    { ...owner, id: "other" },
    { ...owner, workosOrgId: "other" },
    { ...agent, agent: { ...key, id: "other" } },
    { ...agent, agent: { ...key, scopes: [] } },
  ]) {
    expect((await read(who)).status).toBe(404);
  }
  expect(sqlite.query("SELECT count(*) AS n FROM onboarding_sessions").get()).toEqual({ n: 0 });
});

test("an inactive WorkOS membership blocks both reading and deciding an agent order", async () => {
  const { sqlite, read, decide } = await fixture();
  sqlite.exec("UPDATE members SET workos_user_id='user_owner' WHERE id='member'");
  const linked = { ...owner, workosUserId: "user_owner", activeOrgIds: new Set(["org_workos"]) };
  expect((await read(linked)).status).toBe(200);
  linked.activeOrgIds.clear();
  expect((await read(linked)).status).toBe(404);
  expect((await decide(async () => null, "approve", linked)).status).toBe(404);
  expect((await read()).body).toMatchObject({ status: "pending" });
});

test("only an interactive owner may decide, and rejection consumes the approval", async () => {
  const { read, decide } = await fixture();
  let calls = 0;
  const run = async () => {
    calls++;
    return null;
  };
  expect((await decide(run, "approve", agent)).status).toBe(403);
  const invalidHeaders: Record<string, string>[] = [
    { cookie: "" },
    { authorization: "Bearer ts_agent_test" },
    { origin: "https://other.turbostart.dev" },
    { "content-type": "text/plain" },
  ];
  for (const headers of invalidHeaders) {
    expect((await decide(run, "approve", owner, headers)).status).toBe(403);
  }
  expect(await decide(run, "reject")).toEqual({ status: 200, body: { status: "rejected" } });
  expect((await read()).body).toMatchObject({ status: "rejected" });
  expect((await decide(run)).status).toBe(409);
  expect(calls).toBe(0);
});

test("an issued key can request and follow one checkout, but cannot approve it or survive revocation", async () => {
  const { deps, sqlite } = await setup();
  const calls: URLSearchParams[] = [];
  let paid = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith("https://api.stripe.com/v1/checkout/sessions/cs_secret?")) {
      return Response.json({
        id: "cs_secret",
        livemode: false,
        mode: "subscription",
        status: "complete",
        payment_status: paid ? "paid" : "unpaid",
        customer: "cus",
        subscription: { id: "sub", status: "active" },
        metadata: { onboardingId: calls[0]?.get("metadata[onboardingId]"), orgSlug: "acme" },
        line_items: {
          data: [{ quantity: 2, price: { id: "b2", currency: "usd", unit_amount: 3200 } }],
        },
      });
    }
    if (
      String(input) !== "https://api.stripe.com/v1/checkout/sessions" ||
      !(init?.body instanceof URLSearchParams)
    )
      throw Error("Unexpected payment operation");
    calls.push(init.body);
    return Response.json({ id: "cs_secret", url: "https://checkout.stripe.com/private" });
  }) as typeof fetch;
  const api = (path: string, method: string, body?: unknown, token?: string) =>
    handleControlRequest(
      new Request("https://api.canary.turbostart.dev/api/" + path, {
        method,
        headers: {
          "content-type": "application/json",
          ...(token
            ? { authorization: "Bearer " + token }
            : {
                origin: "https://canary.turbostart.dev",
                cookie: "turbostart_session_canary=session",
              }),
        },
        body: JSON.stringify(body),
      }),
      {
        ...deps,
        adminToken: "test",
        // Stop the fulfillment test at the handoff to the provisioner.
        sprites2ApiToken: path === "billing/checkout-complete" ? undefined : deps.sprites2ApiToken,
      },
    );
  try {
    const issued = await api("teams/acme/keys", "POST", {
      name: "Example",
      days: 7,
      scopes: ["provision"],
    });
    expect(issued.status).toBe(201);
    const { id, token } = (await issued.json()) as { id: string; token: string };
    expect(token).toStartWith("ts_agent_");
    const request = async (handle: string) => {
      const response = await api(
        "teams/acme/servers",
        "POST",
        {
          servers: [{ handle }, { handle: handle + "b" }],
          machineTier: "standard",
          confirmProration: true,
          priceId: "forged",
          unitAmountCents: 1,
        },
        token,
      );
      expect(response.status).toBe(402);
      const quote = (await response.json()) as { approvalId: string };
      expect(quote).toMatchObject({
        status: "pending",
        unitAmountCents: 3200,
        monthlyIncreaseCents: 6400,
      });
      return "agent/approvals/" + quote.approvalId;
    };
    const approval = await request("devbox");
    const other = await request("opsbox");
    expect((await api(approval + "/approve", "POST", {}, token)).status).toBe(403);
    expect(
      (await api("public/signup", "POST", { email: owner.email, handle: "devbox" }, token)).status,
    ).toBe(403);
    expect(calls).toHaveLength(0);
    expect(sqlite.query("SELECT count(*) AS n FROM onboarding_sessions").get()).toEqual({ n: 0 });
    const approve = () =>
      api(approval + "/approve", "POST", { machineTier: "pro", promoCode: "forged" });
    const results = await Promise.all([approve(), approve()]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await results.find((r) => r.status === 201)?.json()).toMatchObject({
      mode: "checkout",
      checkoutUrl: "https://checkout.stripe.com/private",
      count: 2,
    });
    expect(calls).toHaveLength(1);
    expect(Object.fromEntries(calls[0]!)).toMatchObject({
      mode: "subscription",
      "line_items[0][quantity]": "2",
      "line_items[0][price]": "b2",
    });
    expect(sqlite.query("SELECT status FROM onboarding_sessions").all()).toEqual([
      { status: "awaiting_payment" },
      { status: "awaiting_payment" },
    ]);
    const read = async () => (await api(approval, "GET", undefined, token)).json();
    const status = await read();
    expect(status).toMatchObject({ status: "checkout" });
    expect(JSON.stringify(status)).not.toMatch(/cs_secret|private|onboardingId|checkoutUrl|@/);
    expect(
      (await api("billing/checkout-complete", "POST", { sessionId: "cs_secret" }, token)).status,
    ).toBe(403);
    const complete = () => api("billing/checkout-complete", "POST", { sessionId: "cs_secret" });
    expect((await complete()).status).toBe(402);
    expect(await read()).toMatchObject({ status: "checkout" });
    paid = true;
    expect((await complete()).status).toBe(200);
    expect(sqlite.query("SELECT status FROM onboarding_sessions").all()).toEqual([
      { status: "creating_sprite" },
      { status: "creating_sprite" },
    ]);
    expect(await read()).toMatchObject({ status: "provisioning" });
    expect((await api("teams/acme/keys/" + id, "DELETE")).ok).toBe(true);
    expect((await api(approval, "GET", undefined, token)).status).toBe(401);
    expect((await api(other + "/approve", "POST", {})).status).toBe(404);
    expect(calls).toHaveLength(1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a resumed order tracks checkout expiry across all of its onboarding rows", async () => {
  const { sqlite, deps, decide, read } = await fixture();
  sqlite.exec(`
    INSERT INTO subscription_checkouts (id,org_id,stripe_session_id,created_at)
      VALUES ('first','org','cs_pending','now');
    INSERT INTO onboarding_sessions (id,access_token,handle,display_name,owner_email,org_slug,machine_tier,stripe_session_id,status,created_at,updated_at)
      VALUES ('first','token','opsbox','Ops','owner@example.org','acme','standard','cs_pending','awaiting_payment','now','now'),
             ('second','token','devbox','Dev','dev@example.org','acme','standard','cs_pending','awaiting_payment','now','now');
  `);
  await decide(async () =>
    Response.json({
      mode: "checkout",
      onboardingId: "second",
      checkoutUrl: "https://checkout.stripe.com/private",
    }),
  );
  expect((await read()).body).toMatchObject({ status: "checkout" });
  await releaseExpiredCheckout(deps.db, "cs_pending");
  expect((await read()).body).toMatchObject({ status: "expired" });
});

test("active subscriptions require a matching price and explicit owner confirmation", async () => {
  const { body, read, decide, deps } = await fixture(true);
  expect(body).toMatchObject({ billing: "proration" });
  const requests: Request[] = [];
  const run = async (r: Request) => {
    requests.push(r);
    return Response.json({ mode: "prorated", accessToken: "private" }, { status: 201 });
  };
  deps.stripePrices.standard.business = "new";
  expect((await decide(run)).status).toBe(409);
  deps.stripePrices.standard.business = "b2";
  expect((await decide(run)).status).toBe(201);
  expect(requests).toHaveLength(1);
  const request = requests[0]!;
  expect(new URL(request.url).pathname).toBe("/api/teams/acme/servers");
  expect(request.headers.get("cookie")).toBe("turbostart_session_canary=session");
  expect(request.headers.has("authorization")).toBe(false);
  expect(await request.json()).toEqual({
    machineTier: "standard",
    confirmProration: true,
    sendInvite: false,
    servers: servers.map(({ ownerEmail, ...s }) => ({ ...s, assigneeEmail: ownerEmail })),
  });
  const result = await read();
  expect(result.body).toMatchObject({ status: "provisioning" });
  expect(JSON.stringify(result)).not.toContain("private");
});

test("expiration, revocation and changes to ownership or subscription invalidate pending decisions", async () => {
  for (const [sql, expected] of [
    ["UPDATE agent_approvals SET expires_at=unixepoch()-1", 409],
    ["UPDATE agent_keys SET expires_at=unixepoch()-1", 404],
    ["UPDATE agent_keys SET revoked_at=unixepoch()", 404],
    ["UPDATE agent_keys SET scopes='[]'", 404],
    ["DELETE FROM members WHERE id='dev'", 409],
    ["UPDATE organizations SET owner_email='other@example.org'", 404],
    ["UPDATE organizations SET stripe_subscription_id='sub2',subscription_status='active'", 409],
  ] as const) {
    const { sqlite, decide } = await fixture();
    sqlite.exec(sql);
    expect((await decide(async () => null)).status).toBe(expected);
  }
});

test("an ambiguous checkout failure cannot replay a billing operation", async () => {
  const { decide, read } = await fixture();
  const run = async () => {
    throw Error("timeout");
  };
  expect((await decide(run)).status).toBe(502);
  expect((await decide(run)).status).toBe(409);
  expect((await read()).body).toMatchObject({ status: "failed" });
});
