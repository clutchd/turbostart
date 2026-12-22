import * as Schema from "effect/Schema";

export const OrganizationKind = Schema.Literals(["personal", "business"]);
export type OrganizationKind = typeof OrganizationKind.Type;

export const SubscriptionStatus = Schema.Literals([
  "inactive",
  "trialing",
  "active",
  "past_due",
  "canceled",
]);
export type SubscriptionStatus = typeof SubscriptionStatus.Type;

export const MACHINE_TIERS = ["starter", "standard", "pro"] as const;
export const MachineTier = Schema.Literals(MACHINE_TIERS);
export type MachineTier = typeof MachineTier.Type;

export const InstanceStatus = Schema.Literals([
  "provisioning",
  "running",
  "sleeping",
  "suspended",
  "error",
  "deleted",
]);
export type InstanceStatus = typeof InstanceStatus.Type;

export const HealthEventType = Schema.Literals([
  "provision",
  "health_check",
  "wake",
  "restart",
  "update",
  "checkpoint",
  "rollback",
  "proxy_error",
  "teardown",
]);
export type HealthEventType = typeof HealthEventType.Type;

/** Tier metadata kept in one place so future machine sizes require no schema rewrite. */
export const MACHINE_TIER_SPECS = {
  starter: {
    label: "Agent",
    description: "Connect MCP tools, run reports, and make quick edits from your phone.",
    maxCpus: 4,
    maxRamGb: 4,
    monthlyPriceUsdCents: 1200,
  },
  standard: {
    label: "Developer",
    description: "Run a dev server, build an app, and test changes alongside your agent.",
    maxCpus: 8,
    maxRamGb: 16,
    monthlyPriceUsdCents: 3200,
  },
  pro: {
    label: "Power",
    description: "Work across large repos, run parallel builds, and test with multiple agents.",
    maxCpus: 16,
    maxRamGb: 32,
    monthlyPriceUsdCents: 6400,
  },
} as const satisfies Record<
  MachineTier,
  {
    readonly label: string;
    readonly description: string;
    readonly maxCpus: number;
    readonly maxRamGb: number;
    readonly monthlyPriceUsdCents: number;
  }
>;

export function monthlyPriceUsd(tier: MachineTier) {
  return MACHINE_TIER_SPECS[tier].monthlyPriceUsdCents / 100;
}

export interface Organization {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly kind: OrganizationKind;
  readonly ownerEmail: string;
  readonly stripeCustomerId: string | null;
  readonly stripeSubscriptionId: string | null;
  readonly subscriptionStatus: SubscriptionStatus;
  readonly maxInstances: number | null;
  readonly defaultMachineTier: MachineTier;
  readonly defaultSkillsRepo: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const Organization = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  name: Schema.String,
  kind: OrganizationKind,
  ownerEmail: Schema.String,
  stripeCustomerId: Schema.NullOr(Schema.String),
  stripeSubscriptionId: Schema.NullOr(Schema.String),
  subscriptionStatus: SubscriptionStatus,
  maxInstances: Schema.NullOr(Schema.Number),
  defaultMachineTier: MachineTier,
  defaultSkillsRepo: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

export interface Instance {
  readonly id: string;
  readonly orgId: string;
  readonly ownerEmail: string;
  readonly handle: string;
  readonly displayName: string;
  readonly provider: string;
  readonly machineTier: MachineTier;
  readonly spriteName: string;
  readonly spriteUrl: string;
  readonly publicUrl: string;
  readonly status: InstanceStatus;
  readonly lastCheckpointId: string | null;
  readonly t3Version: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const Instance = Schema.Struct({
  id: Schema.String,
  orgId: Schema.String,
  ownerEmail: Schema.String,
  handle: Schema.String,
  displayName: Schema.String,
  provider: Schema.String,
  machineTier: MachineTier,
  spriteName: Schema.String,
  spriteUrl: Schema.String,
  publicUrl: Schema.String,
  status: InstanceStatus,
  lastCheckpointId: Schema.NullOr(Schema.String),
  t3Version: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

/** Edge routing record stored in Cloudflare KV under `route:<handle>`. */
export interface TenantRouteRecord {
  readonly handle: string;
  readonly orgSlug: string;
  readonly spriteName: string;
  readonly spriteUrl: string;
  readonly status: "active" | "suspended";
  readonly originSecret?: string;
  readonly publicDemo?: boolean;
  readonly demoBearerToken?: string;
  readonly updatedAt: string;
}

export const TenantRouteRecord = Schema.Struct({
  handle: Schema.String,
  orgSlug: Schema.String,
  spriteName: Schema.String,
  spriteUrl: Schema.String,
  status: Schema.Literals(["active", "suspended"]),
  originSecret: Schema.optional(Schema.String),
  publicDemo: Schema.optional(Schema.Boolean),
  demoBearerToken: Schema.optional(Schema.String),
  updatedAt: Schema.String,
});

/** Standby relay metadata stored in Cloudflare KV under `standby:<spriteName>`. */
export interface StandbyRelayRecord {
  readonly spriteName: string;
  readonly relayHost: string;
  readonly updatedAt: string;
}

export const StandbyRelayRecord = Schema.Struct({
  spriteName: Schema.String,
  relayHost: Schema.String,
  updatedAt: Schema.String,
});

export interface HealthEventInput {
  readonly eventType: HealthEventType;
  readonly statusCode?: number;
  readonly latencyMs?: number;
  readonly detail?: string;
}

export const HealthEventInput = Schema.Struct({
  eventType: HealthEventType,
  statusCode: Schema.optional(Schema.Number),
  latencyMs: Schema.optional(Schema.Number),
  detail: Schema.optional(Schema.String),
});

export const routeKeyForHandle = (handle: string): string => `route:${handle}`;

export const standbyKeyForSprite = (spriteName: string): string => `standby:${spriteName}`;

export const isSubscriptionEntitled = (status: SubscriptionStatus): boolean =>
  status === "active" || status === "trialing";

export const canOrgProvisionAnotherInstance = (
  org: Pick<Organization, "subscriptionStatus" | "maxInstances">,
  activeInstanceCount: number,
  options?: { readonly bypassBilling?: boolean },
): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } => {
  if (!options?.bypassBilling && !isSubscriptionEntitled(org.subscriptionStatus)) {
    return {
      allowed: false,
      reason: `Organization subscription is "${org.subscriptionStatus}". An active subscription is required.`,
    };
  }
  if (org.maxInstances !== null && activeInstanceCount >= org.maxInstances) {
    return {
      allowed: false,
      reason: `Organization reached its instance limit (${activeInstanceCount}/${org.maxInstances}).`,
    };
  }
  return { allowed: true };
};
