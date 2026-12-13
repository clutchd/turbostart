// Loaded only in the test child process, before the client captures fetch.
const token = "ts_agent_" + "a".repeat(64);
const approvalId = "35c28ac7-e022-4edd-b1ca-ab3a134af694";
const approval = {
  mode: "approval",
  approvalId,
  approvalUrl: "https://canary.turbostart.dev/dashboard?approval=" + approvalId,
  status: "pending",
  workspace: "sample",
  requestedBy: "Sample agent",
  machineTier: "starter",
  servers: [{ handle: "studio12" }],
  sendInvite: false,
  quantity: 1,
  unitAmountCents: 1200,
  monthlyIncreaseCents: 1200,
  currency: "usd",
  billing: "checkout",
  expiresAt: "2030-01-01T00:00:00.000Z",
};

async function mockApi(input: string, init?: RequestInit) {
  const request = new Request(input, init);
  const { origin, pathname } = new URL(request.url);
  if (
    origin !== "https://api.canary.turbostart.dev" ||
    request.headers.get("authorization") !== "Bearer " + token
  ) {
    return Response.json({ error: "Incorrect stage or token" }, { status: 401 });
  }
  if (request.method === "GET" && pathname === "/api/dashboard") {
    return Response.json({
      account: { id: "account", email: "example@example.invalid" },
      teams: [
        {
          id: "org",
          slug: "sample",
          name: "Sample team",
          role: "owner",
          canProvision: true,
          membersCanProvision: true,
          subscriptionStatus: "inactive",
          hasStripeCustomer: false,
          members: [],
          servers: [],
        },
      ],
    });
  }
  if (request.method === "POST" && pathname === "/api/teams/sample/servers") {
    const body = (await request.json()) as { promoCode?: string; servers: { handle: string }[] };
    if (body.promoCode === "EXAMPLE_INVITE") {
      return Response.json(
        {
          mode: "comp",
          count: 1,
          servers: [{ handle: "studio12", ownerEmail: "example@example.invalid" }],
          inviteEmailQueued: false,
          accessToken: "private-onboarding-credential",
        },
        { status: 201 },
      );
    }
    if (body.servers[0]?.handle === "misdirected") {
      return Response.json(
        { ...approval, servers: body.servers, approvalUrl: "https://checkout.stripe.com/private" },
        { status: 402 },
      );
    }
    return Response.json(approval, { status: 402 });
  }
  if (request.method === "GET" && pathname === "/api/agent/approvals/" + approvalId) {
    return Response.json(approval);
  }
  return Response.json({ error: "Unexpected request" }, { status: 400 });
}
Object.defineProperty(globalThis, "fetch", { value: mockApi });
