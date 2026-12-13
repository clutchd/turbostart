import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const approvalId = "35c28ac7-e022-4edd-b1ca-ab3a134af694";
const approvalUrl = "https://canary.turbostart.dev/dashboard?approval=" + approvalId;
const request = { workspace: "sample", machineTier: "starter", servers: [{ handle: "studio12" }] };
const token = "ts_agent_" + "a".repeat(64);

async function connect(options: { readOnly?: boolean; urls?: string[]; invite?: string } = {}) {
  const client = new Client(
    { name: "turbostart-test", version: "1.0.0" },
    { capabilities: options.urls ? { elicitation: { url: {} } } : {} },
  );
  if (options.urls) {
    client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
      if (params.mode === "url") options.urls?.push(params.url);
      return { action: "decline" };
    });
  }
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      cwd: import.meta.dir,
      args: [
        "--no-env-file",
        "--preload",
        "./fixture.ts",
        "../src/index.ts",
        "--staging",
        ...(options.readOnly ? ["--read-only"] : []),
      ],
      env: {
        TURBOSTART_TOKEN: token,
        ...(options.invite ? { TURBOSTART_INVITE_CODE: options.invite } : {}),
      },
    }),
  );
  return client;
}

test("stdio advertises only read tools in read-only mode and rejects direct writes", async () => {
  const client = await connect({ readOnly: true });
  try {
    expect(client.getServerVersion()?.name).toBe("turbostart");
    const { tools } = await client.listTools();
    expect(tools.every((tool) => tool.annotations?.readOnlyHint)).toBe(true);
    expect(tools.some((tool) => tool.name === "list_workspaces")).toBe(true);
    const read = await client.callTool({ name: "list_workspaces" });
    expect(read.isError).not.toBe(true);
    expect(JSON.stringify(read.structuredContent)).toContain("sample");
    expect(JSON.stringify(read)).not.toContain(token);
    await expect(
      client.callTool({ name: "create_servers", arguments: { ...request, confirm: true } }),
    ).rejects.toThrow("unavailable");
  } finally {
    await client.close();
  }
});

test("only a confirmed request can offer owner review, and declining the link leaves the request pending", async () => {
  const urls: string[] = [];
  const client = await connect({ urls });
  try {
    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === "delete_server")?.annotations?.destructiveHint).toBe(
      true,
    );
    const mismatch = await client.callTool({
      name: "delete_server",
      arguments: { handle: "studio12", confirmHandle: "studio13", confirm: true },
    });
    expect(mismatch.isError).toBe(true);
    expect(JSON.stringify(mismatch.content)).toContain("confirmHandle");
    const blocked = await client.callTool({ name: "create_servers", arguments: request });
    expect(blocked.isError).toBe(true);
    const invalid = await client.callTool({
      name: "create_servers",
      arguments: { ...request, servers: [{ handle: "misdirected" }], confirm: true },
    });
    expect(invalid.isError).toBe(true);
    expect(JSON.stringify(invalid)).not.toContain("stripe.com");
    expect(urls).toHaveLength(0);
    const created = await client.callTool({
      name: "create_servers",
      arguments: { ...request, confirm: true },
    });
    expect(created.structuredContent).toMatchObject({ result: { approvalUrl, status: "pending" } });
    expect(urls).toEqual([approvalUrl]);
    const checked = await client.callTool({ name: "get_approval", arguments: { approvalId } });
    expect(checked.structuredContent).toMatchObject({ result: { status: "pending" } });
    expect(urls).toHaveLength(1);
  } finally {
    await client.close();
  }
});

test("an invite is opt-in and neither invite nor onboarding credentials reach the agent", async () => {
  const invite = "EXAMPLE_INVITE";
  const urls: string[] = [];
  const client = await connect({ invite, urls });
  try {
    const { tools } = await client.listTools();
    const schema = tools.find((tool) => tool.name === "create_servers")?.inputSchema;
    expect(schema?.required).toContain("confirm");
    expect(schema?.properties).not.toHaveProperty("promoCode");
    const created = await client.callTool({
      name: "create_servers",
      arguments: { ...request, confirm: true, useInvite: true },
    });
    expect(created.structuredContent).toMatchObject({ result: { mode: "comp", count: 1 } });
    expect(JSON.stringify(created)).not.toContain(invite);
    expect(JSON.stringify(created)).not.toContain("private-onboarding-credential");
    expect(urls).toHaveLength(0);
  } finally {
    await client.close();
  }
});

test("clients without URL elicitation receive the dashboard handoff", async () => {
  const client = await connect();
  try {
    const result = await client.callTool({
      name: "create_servers",
      arguments: { ...request, confirm: true },
    });
    expect(result.structuredContent).toMatchObject({ result: { approvalUrl, status: "pending" } });
    expect(JSON.stringify(result.content)).toContain(approvalUrl);
  } finally {
    await client.close();
  }
});
