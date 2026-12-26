import { expect, test } from "bun:test";
import { main } from "./cli.ts";
import {
  createClient,
  operations,
  type ClientOptions,
  type Input,
  type JsonValue,
} from "./index.ts";

const token = "ts_agent_" + "1".repeat(64);
const workspace = "example";
const approvalId = "bc014e94-d86c-4ead-884a-a2177bd42a1e";
const order = {
  workspace,
  machineTier: "starter",
  servers: [{ handle: "acmeops" }, { handle: "acmebuild", assigneeEmail: "alex@example.com" }],
  confirm: true,
} satisfies Input<"create_servers">;
const approval = {
  mode: "approval",
  approvalId,
  approvalUrl: "https://turbostart.dev/dashboard?approval=" + approvalId,
  workspace,
  requestedBy: "demo",
  status: "pending",
  machineTier: "starter",
  servers: order.servers.map(({ handle }) => ({ handle })),
  quantity: 2,
  unitAmountCents: 1200,
  monthlyIncreaseCents: 2400,
  currency: "usd",
  billing: "proration",
  expiresAt: "2026-01-01T00:00:00Z",
} as const;

function fixture(body: JsonValue, status = 200, options: ClientOptions = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const client = createClient({
    token,
    ...options,
    async fetch(url, init) {
      calls.push({ url, init });
      return Response.json(body, { status });
    },
  });
  return { calls, ...client };
}

test("paid provisioning returns an owner review link and polls only on request", async () => {
  const client = fixture({ ...approval, accessToken: "redacted" }, 402);
  expect(await client.run("create_servers", order)).toEqual(approval);
  expect(client.calls).toHaveLength(1);
  const { url, init } = client.calls[0]!;
  expect(url).toBe("https://api.turbostart.dev/api/teams/example/servers");
  expect(init.method).toBe("POST");
  expect(init.redirect).toBe("manual");
  expect(new Headers(init.headers).get("Authorization")).toBe("Bearer " + token);
  expect(JSON.parse(String(init.body))).toEqual({ machineTier: "starter", servers: order.servers });
  const invited = fixture({ ...approval, sendInvite: true }, 402);
  expect(await invited.run("create_servers", { ...order, sendInvite: true })).toMatchObject({
    status: "pending",
    sendInvite: true,
  });
  expect(JSON.parse(String(invited.calls[0]?.init.body))).toEqual({
    machineTier: order.machineTier,
    servers: order.servers,
    sendInvite: true,
  });
  const view = fixture({ ...approval, status: "checkout", checkoutUrl: "withhold" }, 200, {
    readOnly: true,
  });
  expect(await view.run("get_approval", { approvalId })).toEqual({
    ...approval,
    status: "checkout",
  });
  expect(view.calls[0]?.url).toBe("https://api.turbostart.dev/api/agent/approvals/" + approvalId);
  expect(view.calls[0]?.init.method).toBe("GET");
});

test("rejects misdirected or inconsistent payment information and does not retry", async () => {
  for (const bad of [
    { approvalUrl: "https://checkout.stripe.com/pay/withhold" },
    { monthlyIncreaseCents: 0 },
    { workspace: "other" },
    { approvalId: "invalid" },
    { machineTier: "pro" },
    { servers: [{ handle: "acmeops" }, { handle: "another" }] },
  ]) {
    const client = fixture({ ...approval, ...bad }, 402);
    await expect(client.run("create_servers", order)).rejects.toThrow("Unexpected");
    expect(client.calls).toHaveLength(1);
  }
});

test("strict input guards stop unsafe or unconfirmed writes before network access", async () => {
  const client = fixture({});
  for (const bad of [
    { confirm: false },
    { confirmProration: true },
    { servers: [] },
    { servers: [{ handle: "acmeops", role: "admin" }] },
    { servers: [{ handle: "acmeops" }, { handle: "acmeops" }] },
    { servers: [{ handle: "loro" }] },
    { servers: [{ handle: "My-App" }] },
    { servers: Array.from({ length: 11 }, (_, i) => ({ handle: "box" + i })) },
    { workspace: "../other" },
  ])
    await expect(client.run("create_servers", { ...order, ...bad })).rejects.toThrow();
  await expect(
    client.run("delete_server", { handle: "acmeops", confirmHandle: "other", confirm: true }),
  ).rejects.toThrow();
  await expect(
    client.run("invite_member", {
      workspace,
      email: "alex@example.com",
      role: "admin",
      confirm: true,
    }),
  ).rejects.toThrow();
  await expect(
    client.run("manage_server", { handle: "acmeops", action: "pair", confirm: true }),
  ).rejects.toThrow();
  await expect(client.run("get_approval", { approvalId: "../other" })).rejects.toThrow();
  await expect(client.run("list_workspaces", { token: "secret" })).rejects.toThrow();
  expect(client.calls).toHaveLength(0);
  const safe = fixture({}, 200, { readOnly: true });
  for (const command of operations.filter((op) => !op.readOnly)) {
    await expect(safe.run(command.name, order)).rejects.toThrow("read-only");
  }
  expect(safe.calls).toHaveLength(0);
});

test("dashboard reads include WorkOS policy but withhold service internals and pairing credentials", async () => {
  const server = {
    handle: "legacy-name",
    displayName: "Legacy",
    status: "sleeping",
    t3Version: null,
    createdAt: "2026-01-01",
  };
  const policy = {
    membersCanProvision: false,
    membersSeeAll: false,
    membersCanDelete: false,
    adminsCanInvite: true,
    loginPolicy: "sso",
    loginScope: "members",
    loginHours: 4,
    identity: {
      configured: true,
      linked: true,
      verified: true,
      ssoVerified: true,
      enterpriseEnabled: true,
      method: "SSO",
    },
  } as const;
  const summary = { slug: workspace, name: "Example", role: "owner" } as const;
  const client = fixture(
    {
      teams: [
        {
          ...summary,
          ...policy,
          servers: [
            {
              ...server,
              onboardingToken: "secret",
              onboardingId: "secret",
              publicUrl: "https://example.com/pair#token=secret",
            },
          ],
          members: [{ email: "private@example.com" }],
        },
      ],
    },
    200,
    { stage: "canary" },
  );
  expect(await client.run("list_workspaces", {})).toEqual({ teams: [summary] });
  expect(await client.run("get_server", { workspace, handle: "legacy-name" })).toEqual({
    ...server,
    publicUrl: "https://legacy-name.turbostart.dev",
  });
  expect(await client.run("list_servers", { workspace })).toEqual({
    servers: [{ ...server, publicUrl: "https://legacy-name.turbostart.dev" }],
  });
  expect(await client.run("get_access", { workspace })).toEqual({
    slug: workspace,
    ...policy,
    dashboardUrl: "https://canary.turbostart.dev/dashboard",
  });
  await expect(client.run("list_members", { workspace: "other" })).rejects.toThrow();
  expect(client.calls.map((call) => call.url)).toEqual([
    "https://api.canary.turbostart.dev/api/dashboard?view=summary",
    "https://api.canary.turbostart.dev/api/dashboard",
    "https://api.canary.turbostart.dev/api/dashboard",
    "https://api.canary.turbostart.dev/api/dashboard?view=summary",
    "https://api.canary.turbostart.dev/api/dashboard",
  ]);

  const summaryOnly = fixture({ teams: [{ ...summary, ...policy }] }, 200, { stage: "canary" });
  expect(await summaryOnly.run("list_workspaces", {})).toEqual({ teams: [summary] });
  expect(await summaryOnly.run("get_access", { workspace })).toEqual({
    slug: workspace,
    ...policy,
    dashboardUrl: "https://canary.turbostart.dev/dashboard",
  });
  await expect(summaryOnly.run("list_servers", { workspace })).rejects.toThrow(
    "Unexpected TurboStart response",
  );
  await expect(summaryOnly.run("list_members", { workspace })).rejects.toThrow(
    "Unexpected TurboStart response",
  );
});

test("confirmed member and server changes send only the requested action and return filtered summaries", async () => {
  const member = {
    id: "a1",
    email: "alex@example.com",
    role: "member",
    serverCount: 0,
    createdAt: "2026-01-01",
  } as const;
  const invite = fixture(
    { ok: true, member, emailed: true, shareText: "secret", messageId: "secret" },
    201,
  );
  expect(
    await invite.run("invite_member", { workspace, email: member.email, confirm: true }),
  ).toEqual({ ok: true, member, emailed: true });
  expect(JSON.parse(String(invite.calls[0]?.init.body))).toEqual({
    email: member.email,
    role: "member",
  });

  const handle = "acmeops";
  const change = fixture({ ok: true, status: "sleeping", pairing: { pairUrl: "secret" } });
  expect(await change.run("manage_server", { handle, action: "suspend", confirm: true })).toEqual({
    ok: true,
    status: "sleeping",
  });
  expect(JSON.parse(String(change.calls[0]?.init.body))).toEqual({ action: "suspend" });

  const deletion = {
    ok: true,
    deleted: true,
    handle,
    remainingServers: 0,
    proration: { action: "canceled", quantity: 0 },
  };
  const remove = fixture(deletion);
  expect(
    await remove.run("delete_server", { handle, confirmHandle: handle, confirm: true }),
  ).toEqual(deletion);
  expect(remove.calls[0]?.init.method).toBe("DELETE");
  expect(remove.calls[0]?.url).toBe("https://api.turbostart.dev/api/servers/acmeops");
});

test("public requests omit authorization and error output withholds server-provided secrets", async () => {
  const client = fixture({ error: "secret" }, 403, { token: "sk_invalid" });
  await expect(client.run("list_workspaces")).rejects.toThrow("TURBOSTART_TOKEN");
  await expect(client.run("check_address", { handle: "acmeops" })).rejects.toThrow(
    /^Access denied\. Check the token scopes and workspace permissions\.$/,
  );
  expect(client.calls).toHaveLength(1);
  expect(new Headers(client.calls[0]?.init.headers).has("Authorization")).toBe(false);
  const reflected = fixture({ teams: [{ slug: workspace, name: token, role: "member" }] });
  await expect(reflected.run("list_workspaces")).rejects.toThrow("Sensitive response withheld");
});

test("CLI exposes schemas and enforces the same safeguards for named flags and JSON", async () => {
  expect(await main(["create-servers", "--help"])).toMatchObject({
    name: "create_servers",
    inputSchema: {
      additionalProperties: false,
      required: ["workspace", "machineTier", "servers", "confirm"],
    },
  });
  await expect(
    main([
      "create-servers",
      "--workspace",
      "example",
      "--machine-tier",
      "starter",
      "--handle",
      "acmeops",
      "--confirm",
      "--unknown-flag",
    ]),
  ).rejects.toThrow("Unknown flag");
  await expect(
    main([
      "create-servers",
      "--workspace",
      "example",
      "--machine-tier",
      "starter",
      "--handle",
      "acmeops",
      "--confirm",
      "--unknown-flag",
      "extra",
    ]),
  ).rejects.toThrow("Invalid arguments");
  await expect(
    main([
      "create-servers",
      "--workspace",
      "example",
      "--machine-tier",
      "starter",
      "--servers",
      '[{"handle":"acmeops"}]',
    ]),
  ).rejects.toThrow("Invalid arguments");
  await expect(main(["--read-only", "create-servers", JSON.stringify(order)])).rejects.toThrow(
    "read-only",
  );
});

test("Canary uses a separate Cloudflare Access cookie and never follows or prints the sign-in redirect", async () => {
  const original = process.env.TURBOSTART_CF_ACCESS_TOKEN;
  const jwt = "mock.header-payload.signature_value";
  try {
    process.env.TURBOSTART_CF_ACCESS_TOKEN = jwt;
    const prod = fixture({ teams: [] });
    await prod.run("list_workspaces");
    expect(new Headers(prod.calls[0]?.init.headers).has("Cookie")).toBe(false);
    const canary = fixture({ teams: [] }, 200, { stage: "canary" });
    await canary.run("list_workspaces");
    const headers = new Headers(canary.calls[0]?.init.headers);
    expect(headers.get("Authorization")).toBe("Bearer " + token);
    expect(headers.get("Cookie")).toBe("CF_Authorization=" + jwt);

    const reflected = fixture({ teams: [{ slug: workspace, name: jwt, role: "owner" }] }, 200, {
      stage: "canary",
    });
    await expect(reflected.run("list_workspaces")).rejects.toThrow("Sensitive response withheld");

    let requests = 0;
    const gated = createClient({
      stage: "canary",
      async fetch(url, init) {
        requests++;
        expect(new URL(url).origin).toBe("https://api.canary.turbostart.dev");
        expect(init.redirect).toBe("manual");
        const sent = new Headers(init.headers);
        expect(sent.get("Cookie")).toBe("CF_Authorization=" + jwt);
        expect(sent.has("Authorization")).toBe(false);
        return Response.redirect("https://example.org/login?secret=" + jwt, 302);
      },
    });
    await expect(gated.run("check_address", { handle: "acmeops" })).rejects.toThrow(
      /^Canary redirected the request\. Sign in through Cloudflare Access and refresh TURBOSTART_CF_ACCESS_TOKEN\.$/,
    );
    expect(requests).toBe(1);
    process.env.TURBOSTART_CF_ACCESS_TOKEN = jwt + "; extra=value";
    const malformed = fixture({}, 200, { stage: "canary" });
    await expect(malformed.run("list_workspaces")).rejects.toThrow(
      "raw Canary Cloudflare Access JWT",
    );
    expect(malformed.calls).toHaveLength(0);
  } finally {
    if (original === undefined) delete process.env.TURBOSTART_CF_ACCESS_TOKEN;
    else process.env.TURBOSTART_CF_ACCESS_TOKEN = original;
  }
});
