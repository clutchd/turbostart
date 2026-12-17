import { flow } from "effect/Function";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const DashboardReturnPath = Schema.String.check(
  Schema.isPattern(
    /^\/dashboard(?:\?(?:(?:connect|inspect)=[a-z0-9]{2,32}|approval=[a-f0-9-]{36}|checkout=success&session_id=cs_[A-Za-z0-9_]{1,240}))?$/,
  ),
);

export const dashboardReturnPath = flow(
  Schema.decodeUnknownOption(DashboardReturnPath),
  Option.getOrUndefined,
);

export const LOGIN_POLICIES = ["optional", "workos", "sso"] as const;
export const LOGIN_SCOPES = ["everyone", "admins", "members"] as const;
export const SESSION_HOURS = [4, 12, 24] as const;
export type TeamRole = "owner" | "admin" | "member";

export interface TeamPolicy {
  membersCanProvision: boolean;
  membersSeeAll: boolean;
  membersCanDelete: boolean;
  adminsCanInvite: boolean;
  loginPolicy: (typeof LOGIN_POLICIES)[number];
  loginScope: (typeof LOGIN_SCOPES)[number];
  loginHours: (typeof SESSION_HOURS)[number];
}

export function teamPermissions(policy: TeamPolicy, role: TeamRole, override: boolean | null) {
  const isOwner = role === "owner";
  const manager = role !== "member";
  return {
    canProvision: manager || (override ?? policy.membersCanProvision),
    canInvite: isOwner || (role === "admin" && policy.adminsCanInvite),
    canSeeAll: manager || policy.membersSeeAll,
    canDeleteOwn: manager || policy.membersCanDelete,
    requiresLogin:
      !isOwner &&
      policy.loginPolicy !== "optional" &&
      (policy.loginScope === "everyone" || policy.loginScope === role + "s"),
  };
}

export const AGENT_SCOPES = ["read", "provision", "operate", "members", "delete"] as const;
export type AgentScope = (typeof AGENT_SCOPES)[number];
