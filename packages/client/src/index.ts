import {
  MACHINE_TIERS,
  MACHINE_TIER_SPECS,
  MachineTier,
  validateHandle,
  type AgentScope,
} from "@turbostart/core";
import * as S from "effect/Schema";
import { ClientError, createApi, decode, type Api, type ClientOptions } from "./api.ts";
import * as fields from "./schemas.ts";

export { ClientError, type ClientOptions };

const { workspace, handle, newHandle, email, confirm, nothing, inWorkspace, approvalId } = fields;

function operation<const Name extends string, A, Output>(
  name: Name,
  description: string,
  scopes: readonly AgentScope[],
  schema: S.ConstraintDecoder<A>,
  run: (api: Api, args: A) => Output,
  flags: { write?: boolean; destructive?: boolean; sensitive?: boolean } = {},
) {
  const spec = {
    name,
    description,
    scopes,
    readOnly: !flags.write,
    destructive: !!flags.destructive,
    sensitive: !!flags.sensitive,
    inputSchema: S.toJsonSchemaDocument(schema, { onExcessProperty: "error" }).schema,
  };
  const parse = S.decodeUnknownSync(schema, { onExcessProperty: "error" });
  return {
    spec,
    parse,
    execute(api: Api, args: unknown) {
      let input: A;
      try {
        input = parse(args);
      } catch {
        const hint = flags.write ? " Check that you confirmed this change." : "";
        throw new ClientError(
          `Invalid arguments for ${name}.${hint} See turboctl ${name.replaceAll("_", "-")} --help.`,
        );
      }
      return run(api, input);
    },
  };
}

async function team<T extends { slug: string }>(
  api: Api,
  slug: string,
  schema: S.ConstraintDecoder<T>,
) {
  const result = await api.send(S.Struct({ teams: S.Array(schema) }), "/dashboard");
  const selected = result.teams.find((item) => item.slug === slug);
  if (!selected)
    throw new ClientError(
      "Workspace unavailable to this token. Run list_workspaces to see its scope.",
    );
  return selected;
}

function withAddress<T extends { handle: string }>(server: T) {
  return { ...server, publicUrl: "https://" + server.handle + ".turbostart.dev" };
}

async function listServers(api: Api, slug: string) {
  const result = await team(
    api,
    slug,
    S.Struct({ slug: workspace, servers: S.Array(fields.server) }),
  );
  return result.servers.map(withAddress);
}

function paymentRequest(api: Api, data: unknown) {
  const summary = decode(fields.approval, data);
  if (
    summary.approvalUrl !== api.dashboardUrl + "?approval=" + summary.approvalId ||
    summary.quantity !== summary.servers.length ||
    summary.quantity < 1 ||
    summary.unitAmountCents <= 0 ||
    summary.monthlyIncreaseCents !== summary.unitAmountCents * summary.quantity
  ) {
    throw new ClientError("Unexpected payment response. Review the request in the dashboard.");
  }
  return summary;
}

const createInput = S.Struct({
  workspace,
  machineTier: MachineTier,
  servers: S.Array(
    S.Struct({
      handle: newHandle,
      displayName: S.optionalKey(S.String.check(S.isPattern(/\S/u))),
      assigneeEmail: S.optionalKey(email),
    }),
  ).check(S.isMinLength(1), S.isMaxLength(10)),
  sendInvite: S.optionalKey(
    S.Literal(true).annotate({
      description:
        "Email the assigned owner when their server is ready. Teammates receive this automatically.",
    }),
  ),
  useInvite: S.optionalKey(
    S.Literal(true).annotate({
      description: "Apply TURBOSTART_INVITE_CODE to start an Agent server immediately.",
    }),
  ),
  confirm,
});

async function createServers(
  api: Api,
  { workspace, machineTier, servers, useInvite, sendInvite }: typeof createInput.Type,
) {
  if (
    servers.some((item) => !validateHandle(item.handle).ok) ||
    new Set(servers.map((item) => item.handle)).size !== servers.length
  ) {
    throw new ClientError("Each server needs its own available, unreserved address.");
  }
  const promoCode = useInvite ? process.env.TURBOSTART_INVITE_CODE?.trim() : undefined;
  if (useInvite && (!promoCode || machineTier !== "starter")) {
    throw new ClientError(
      "Set TURBOSTART_INVITE_CODE and choose the starter tier to redeem an invite.",
    );
  }
  const result = await api.request("/teams/" + workspace + "/servers", {
    method: "POST",
    body: { machineTier, servers, sendInvite, promoCode },
    acceptApproval: !useInvite,
  });
  if (result.status === 402) {
    const summary = paymentRequest(api, result.data);
    if (
      summary.workspace === workspace &&
      summary.machineTier === machineTier &&
      summary.status === "pending" &&
      summary.servers.length === servers.length &&
      servers.every((item) => summary.servers.some((server) => server.handle === item.handle))
    ) {
      return summary;
    }
  }
  if (result.status === 201 && useInvite) {
    const created = decode(fields.comp, result.data);
    if (
      created.count === servers.length &&
      created.servers.length === servers.length &&
      servers.every((item) => created.servers.some((server) => server.handle === item.handle))
    ) {
      return { ...created, servers: created.servers.map(withAddress) };
    }
  }
  throw new ClientError("Unexpected provisioning response. Check the dashboard before retrying.");
}

const catalog = [
  operation(
    "list_plans",
    "Compare monthly US dollar prices in cents, CPU and RAM limits per server.",
    [],
    nothing,
    () => ({
      plans: MACHINE_TIERS.map((machineTier) => ({
        machineTier,
        ...MACHINE_TIER_SPECS[machineTier],
      })),
    }),
  ),
  operation(
    "check_address",
    "Check a new server handle without reserving it.",
    [],
    S.Struct({ handle: newHandle }),
    (api, { handle }) =>
      api.send(
        S.Struct({ handle: newHandle, available: S.Boolean }),
        "/public/availability?handle=" + handle,
        { public: true },
      ),
  ),
  operation(
    "list_workspaces",
    "Show workspace slugs, role and subscription summary for this token.",
    ["read"],
    nothing,
    (api) =>
      api.send(S.Struct({ teams: S.Array(S.Struct(fields.workspaceSummary)) }), "/dashboard"),
  ),
  operation(
    "get_access",
    "Inspect provisioning, team access and WorkOS sign-in policy. Owners manage SSO, roles and access policy in the dashboard.",
    ["read"],
    inWorkspace,
    async (api, { workspace: slug }) => ({
      ...(await team(api, slug, S.Struct({ slug: workspace, ...fields.access }))),
      dashboardUrl: api.dashboardUrl,
    }),
  ),
  operation(
    "list_members",
    "List workspace members, roles, provisioning overrides and server counts.",
    ["read"],
    inWorkspace,
    (api, { workspace: slug }) =>
      team(api, slug, S.Struct({ slug: workspace, members: S.Array(fields.member) })),
    { sensitive: true },
  ),
  operation(
    "list_servers",
    "List servers, assignments, plans and current status without waking them.",
    ["read"],
    inWorkspace,
    async (api, { workspace }) => ({ servers: await listServers(api, workspace) }),
  ),
  operation(
    "get_server",
    "Read the current server status without waking it or retrieving pairing credentials.",
    ["read"],
    S.Struct({ workspace, handle }),
    async (api, { workspace, handle }) => {
      const server = (await listServers(api, workspace)).find((server) => server.handle === handle);
      if (!server) throw new ClientError("No matching server in this workspace.");
      return server;
    },
  ),
  operation(
    "create_servers",
    "Request 1–10 servers. Paid requests require owner approval at the returned URL. Never retry automatically. An explicit invite starts provisioning immediately. Assigning teammates may send email.",
    ["provision"],
    createInput,
    createServers,
    { write: true, sensitive: true },
  ),
  operation(
    "get_approval",
    "Check an existing provisioning request by ID. This cannot approve or charge a payment.",
    ["provision"],
    S.Struct({ approvalId }),
    async (api, { approvalId }) => {
      const result = await api.request("/agent/approvals/" + approvalId);
      const summary = paymentRequest(api, result.data);
      if (summary.approvalId !== approvalId)
        throw new ClientError("Unexpected approval ID. Review the dashboard.");
      return summary;
    },
    { sensitive: true },
  ),
  operation(
    "invite_member",
    "Grant regular member access and email an invitation. Administrative roles require the owner dashboard.",
    ["members"],
    S.Struct({ workspace, email, confirm }),
    (api, { workspace, email }) =>
      api.send(
        S.Struct({ ok: S.Boolean, member: fields.member, emailed: S.Boolean }),
        "/teams/" + workspace + "/members",
        { method: "POST", body: { email, role: "member" } },
      ),
    { write: true, sensitive: true },
  ),
  operation(
    "remove_member",
    "Revoke a regular member’s workspace access. Reassign their servers first.",
    ["members"],
    S.Struct({
      workspace,
      memberId: S.String.check(S.isPattern(/^[a-zA-Z0-9_-]{1,128}$/u)),
      confirm,
    }),
    (api, { workspace, memberId }) =>
      api.send(
        S.Struct({ ok: S.Boolean, deleted: S.Boolean, memberId: S.String }),
        "/teams/" + workspace + "/members/" + memberId,
        { method: "DELETE" },
      ),
    { write: true, destructive: true },
  ),
  operation(
    "rename_workspace",
    "Change the workspace display name. The slug stays the same.",
    ["members"],
    S.Struct({
      workspace,
      name: S.String.check(S.isPattern(/^\S.*\S$/u), S.isMinLength(2), S.isMaxLength(48)),
      confirm,
    }),
    (api, { workspace, name }) =>
      api.send(S.Struct({ ok: S.Boolean, name: S.String }), "/teams/" + workspace + "/settings", {
        method: "PATCH",
        body: { name },
      }),
    { write: true },
  ),
  operation(
    "reassign_server",
    "Transfer a server and its existing data to another teammate.",
    ["operate", "members"],
    S.Struct({ handle, ownerEmail: email, confirm }),
    (api, { handle, ownerEmail }) =>
      api.send(
        S.Struct({ ok: S.Boolean, handle: fields.handle, ownerEmail: S.String }),
        "/servers/" + handle,
        { method: "PATCH", body: { ownerEmail } },
      ),
    { write: true, destructive: true, sensitive: true },
  ),
  operation(
    "manage_server",
    "Operate one server. Health and metrics may wake it. Suspend, restart and update can interrupt running jobs.",
    ["operate"],
    S.Struct({
      handle,
      action: S.Literals(["health", "metrics", "start", "suspend", "restart", "update"]),
      confirm,
    }),
    (api, { handle, action }) =>
      api.send(fields.actionResult, "/servers/" + handle + "/actions", {
        method: "POST",
        body: { action },
      }),
    { write: true, destructive: true },
  ),
  operation(
    "delete_server",
    "Permanently delete a server and its files. This may change or cancel a subscription. Repeat the exact handle in confirmHandle.",
    ["delete"],
    S.Struct({ handle, confirmHandle: handle, confirm }),
    (api, { handle, confirmHandle }) => {
      if (handle !== confirmHandle)
        throw new ClientError("confirmHandle must match the server handle exactly.");
      return api.send(
        S.Struct({
          ok: S.Boolean,
          deleted: S.Boolean,
          handle: fields.handle,
          remainingServers: S.Int,
          proration: S.Struct({ action: S.String, quantity: S.Int }),
        }),
        "/servers/" + handle,
        { method: "DELETE" },
      );
    },
    { write: true, destructive: true },
  ),
];

type Entry = (typeof catalog)[number];
export type ClientOperation = Entry["spec"];
export type Command = ClientOperation["name"];
type ByName<N extends Command> = Extract<Entry, { spec: { name: N } }>;
export type Input<N extends Command> = ReturnType<ByName<N>["parse"]>;
export type Output<N extends Command> = Awaited<ReturnType<ByName<N>["execute"]>>;
export const operations: readonly ClientOperation[] = catalog.map((op) => op.spec);

export function createClient(options: ClientOptions = {}) {
  const api = createApi(options);
  const readOnly = options.readOnly;
  function run<N extends Command>(name: N, args: Input<N>): Promise<Output<N>>;
  function run(name: string, args?: unknown): Promise<unknown>;
  async function run(name: string, args: unknown = {}): Promise<unknown> {
    const entry = catalog.find((op) => op.spec.name === name);
    if (!entry) throw new ClientError("Unknown command. Use --help for the available commands.");
    if (readOnly && !entry.spec.readOnly)
      throw new ClientError("This command is unavailable in read-only mode.");
    return api.guard(await entry.execute(api, args));
  }
  return { run };
}
