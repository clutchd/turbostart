import {
  AGENT_SCOPES,
  LOGIN_POLICIES,
  LOGIN_SCOPES,
  MachineTier,
  SESSION_HOURS,
} from "@turbostart/core";
import * as S from "effect/Schema";

export const workspace = S.String.check(S.isPattern(/^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/u)).annotate(
  {
    description: "Workspace slug from list_workspaces.",
  },
);
export const handle = S.String.check(S.isPattern(/^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/u)).annotate({
  description: "Existing server handle, without the domain.",
});
export const newHandle = S.String.check(S.isPattern(/^[a-z0-9]{3,32}$/u)).annotate({
  description: "3 to 32 lowercase letters or digits.",
});
export const email = S.String.check(S.isPattern(/^[^@\s]+@[^@\s]+\.[^@\s]+$/u), S.isMaxLength(254));
export const approvalId = S.String.check(S.isUUID(4));
export const confirm = S.Literal(true).annotate({
  description: "Set to true only after the user confirms this action.",
});
export const nothing = S.Record(S.String, S.Never);
export const inWorkspace = S.Struct({ workspace });
const role = S.Literals(["owner", "admin", "member"]);

export const workspaceSummary = {
  slug: workspace,
  name: S.String,
  role,
  agentScopes: S.optionalKey(S.Array(S.Literals(AGENT_SCOPES))),
  canProvision: S.optionalKey(S.Boolean),
  subscriptionStatus: S.optionalKey(S.String),
  hasStripeSubscription: S.optionalKey(S.Boolean),
  billableServers: S.optionalKey(S.Number),
  monthlyUsd: S.optionalKey(S.Number),
};

export const access = {
  agentScopes: S.optionalKey(S.Array(S.Literals(AGENT_SCOPES))),
  membersCanProvision: S.Boolean,
  membersSeeAll: S.Boolean,
  membersCanDelete: S.Boolean,
  adminsCanInvite: S.Boolean,
  loginPolicy: S.Literals(LOGIN_POLICIES),
  loginScope: S.Literals(LOGIN_SCOPES),
  loginHours: S.Literals(SESSION_HOURS),
  identity: S.Struct({
    configured: S.Boolean,
    linked: S.Boolean,
    verified: S.Boolean,
    ssoVerified: S.Boolean,
    enterpriseEnabled: S.Boolean,
    method: S.NullOr(S.String),
  }),
};

export const member = S.Struct({
  id: S.String,
  email: S.String,
  role,
  serverCount: S.Number,
  createdAt: S.String,
  provisionOverride: S.optionalKey(S.NullOr(S.Boolean)),
});

export const server = S.Struct({
  handle,
  displayName: S.String,
  ownerEmail: S.optionalKey(S.String),
  status: S.String,
  machineTier: S.optionalKey(MachineTier),
  specs: S.optionalKey(S.Struct({ cpus: S.Number, ramGb: S.Number })),
  t3Version: S.NullOr(S.String),
  deletionPending: S.optionalKey(S.Boolean),
  createdAt: S.String,
});

export const actionResult = S.Struct({
  ok: S.Boolean,
  status: S.optionalKey(S.String),
  latencyMs: S.optionalKey(S.Number),
  t3Version: S.optionalKey(S.NullOr(S.String)),
  metrics: S.optionalKey(
    S.Struct({
      cpus: S.Number,
      memTotalMb: S.Number,
      memUsedMb: S.Number,
      memAvailableMb: S.Number,
      t3RssMb: S.Number,
      diskUsedPercent: S.String,
      diskUsed: S.String,
      diskTotal: S.String,
      loadAvg: S.String,
      uptimeSeconds: S.Number,
      spriteStatus: S.optionalKey(S.String),
      usage: S.optionalKey(
        S.Struct({
          cpuSeconds: S.Number,
          ramGbHours: S.Number,
          storageGbAvg: S.Number,
          partial: S.Boolean,
        }),
      ),
    }),
  ),
});

export const approval = S.Struct({
  mode: S.Literal("approval"),
  approvalId,
  approvalUrl: S.String,
  status: S.Literals([
    "pending",
    "processing",
    "checkout",
    "provisioning",
    "rejected",
    "expired",
    "failed",
  ]),
  workspace,
  requestedBy: S.String,
  machineTier: MachineTier,
  servers: S.Array(S.Struct({ handle })),
  sendInvite: S.optionalKey(S.Boolean),
  quantity: S.Int,
  unitAmountCents: S.Int,
  monthlyIncreaseCents: S.Int,
  currency: S.Literal("usd"),
  billing: S.Literals(["checkout", "proration"]),
  expiresAt: S.String,
});

export const comp = S.Struct({
  mode: S.Literal("comp"),
  count: S.Int,
  servers: S.Array(S.Struct({ handle, ownerEmail: S.String })),
  inviteEmailQueued: S.Boolean,
});
