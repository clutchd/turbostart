import { sql } from "drizzle-orm";
import {
  index,
  primaryKey,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { LOGIN_POLICIES, LOGIN_SCOPES } from "./access.ts";
import { MACHINE_TIERS } from "./domain.ts";

export const organizations = sqliteTable(
  "organizations",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    kind: text("kind", { enum: ["personal", "business"] }).notNull(),
    ownerEmail: text("owner_email").notNull(),
    stripeCustomerId: text("stripe_customer_id"),
    stripeSubscriptionId: text("stripe_subscription_id"),
    subscriptionStatus: text("subscription_status", {
      enum: ["inactive", "trialing", "active", "past_due", "canceled"],
    })
      .notNull()
      .default("inactive"),
    maxInstances: integer("max_instances"),
    defaultMachineTier: text("default_machine_tier", {
      enum: MACHINE_TIERS,
    })
      .notNull()
      .default("starter"),
    defaultSkillsRepo: text("default_skills_repo"),
    membersSeeAll: integer("members_see_all").notNull().default(0),
    membersCanDelete: integer("members_can_delete").notNull().default(0),
    adminsCanInvite: integer("admins_can_invite").notNull().default(1),
    workosOrgId: text("workos_org_id"),
    workosVerifiedAt: text("workos_verified_at"),
    ssoVerifiedAt: text("sso_verified_at"),
    loginPolicy: text("login_policy", { enum: LOGIN_POLICIES }).notNull().default("optional"),
    loginScope: text("login_scope", { enum: LOGIN_SCOPES }).notNull().default("everyone"),
    loginHours: integer("login_hours").notNull().default(12),
    membersCanProvision: integer("members_can_provision").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_org_workos").on(table.workosOrgId),
    index("idx_organizations_stripe_customer").on(table.stripeCustomerId),
  ],
);

export const billingLocks = sqliteTable("billing_locks", {
  orgId: text("org_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  token: text("token").notNull(),
  expiresAt: integer("expires_at").notNull(),
});

export const members = sqliteTable(
  "members",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    provisionOverride: integer("provision_override"),
    workosUserId: text("workos_user_id"),
    role: text("role", { enum: ["owner", "admin", "member"] }).notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("idx_members_workos").on(table.orgId, table.workosUserId),
    uniqueIndex("idx_members_org_email").on(table.orgId, table.email),
  ],
);

export const workspaceCredentials = sqliteTable("workspace_credentials", {
  orgId: text("org_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  sealed: text("sealed").notNull(),
});

export const instances = sqliteTable(
  "instances",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    ownerEmail: text("owner_email").notNull(),
    handle: text("handle").notNull().unique(),
    displayName: text("display_name").notNull(),
    provider: text("provider").notNull().default("fly-sprite"),
    machineTier: text("machine_tier", {
      enum: MACHINE_TIERS,
    })
      .notNull()
      .default("starter"),
    spriteName: text("sprite_name").notNull().unique(),
    spriteUrl: text("sprite_url").notNull(),
    publicUrl: text("public_url").notNull(),
    status: text("status", {
      enum: ["provisioning", "running", "sleeping", "suspended", "error", "deleted"],
    })
      .notNull()
      .default("provisioning"),
    credentialsVersion: integer("credentials_version").notNull().default(0),
    lastCheckpointId: text("last_checkpoint_id"),
    t3Version: text("t3_version"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_instances_org_id").on(table.orgId),
    index("idx_instances_status").on(table.status),
  ],
);

export const connectionEvents = sqliteTable(
  "connection_events",
  {
    id: text("id").primaryKey(),
    instanceHandle: text("instance_handle").notNull(),
    eventType: text("event_type", {
      enum: ["ws_connect", "browser_pair", "token_exchange"],
    }).notNull(),
    clientIp: text("client_ip"),
    country: text("country"),
    city: text("city"),
    asn: integer("asn"),
    asOrganization: text("as_organization"),
    clientSummary: text("client_summary"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("idx_connection_events_handle_created").on(table.instanceHandle, table.createdAt),
  ],
);

export const healthEvents = sqliteTable(
  "health_events",
  {
    id: text("id").primaryKey(),
    instanceHandle: text("instance_handle").notNull(),
    eventType: text("event_type", {
      enum: [
        "provision",
        "health_check",
        "wake",
        "restart",
        "update",
        "checkpoint",
        "rollback",
        "proxy_error",
        "teardown",
      ],
    }).notNull(),
    statusCode: integer("status_code"),
    latencyMs: integer("latency_ms"),
    detail: text("detail"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("idx_health_events_handle_created").on(table.instanceHandle, table.createdAt)],
);

export const promoCodes = sqliteTable("promo_codes", {
  code: text("code").primaryKey(),
  percentOff: integer("percent_off").notNull(),
  maxRedemptions: integer("max_redemptions"),
  redeemedCount: integer("redeemed_count").notNull().default(0),
  note: text("note"),
  expiresAt: text("expires_at"),
  createdAt: text("created_at").notNull(),
});

export const onboardingSessions = sqliteTable(
  "onboarding_sessions",
  {
    id: text("id").primaryKey(),
    accessToken: text("access_token").notNull(),
    handle: text("handle").notNull(),
    displayName: text("display_name").notNull(),
    ownerEmail: text("owner_email").notNull(),
    orgSlug: text("org_slug").notNull(),
    plan: text("plan").notNull().default("personal"),
    machineTier: text("machine_tier", { enum: MACHINE_TIERS }).notNull().default("starter"),
    promoCode: text("promo_code"),
    stripeSessionId: text("stripe_session_id"),
    status: text("status", {
      enum: [
        "awaiting_payment",
        "creating_sprite",
        "bootstrapping",
        "starting_t3",
        "ready",
        "failed",
        "deleting",
      ],
    }).notNull(),
    spriteName: text("sprite_name"),
    spriteUrl: text("sprite_url"),
    baselineCheckpointId: text("baseline_checkpoint_id"),
    t3Version: text("t3_version"),
    pairUrl: text("pair_url"),
    mobileAppLink: text("mobile_app_link"),
    pairExpiresAt: text("pair_expires_at"),
    errorDetail: text("error_detail"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_onboarding_handle").on(table.handle),
    uniqueIndex("idx_onboarding_reserved_handle").on(table.handle),
    index("idx_onboarding_stripe_session").on(table.stripeSessionId),
  ],
);

export const warmSprites = sqliteTable(
  "warm_sprites",
  {
    spriteName: text("sprite_name").primaryKey(),
    package: text("package").notNull().default("t3code"),
    spriteUrl: text("sprite_url").notNull(),
    t3Version: text("t3_version").notNull(),
    baselineCheckpointId: text("baseline_checkpoint_id").notNull(),
    status: text("status", { enum: ["ready", "claimed"] })
      .notNull()
      .default("ready"),
    claimedByHandle: text("claimed_by_handle"),
    createdAt: text("created_at").notNull(),
    claimedAt: text("claimed_at"),
  },
  (table) => [index("idx_warm_sprites_status").on(table.package, table.status, table.createdAt)],
);

export const accounts = sqliteTable("accounts", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  workosUserId: text("workos_user_id").unique("idx_accounts_workos"),
  canUseReservedHandles: integer("can_use_reserved_handles").notNull().default(0),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const loginCodes = sqliteTable(
  "login_codes",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    codeHash: text("code_hash").notNull(),
    attempts: integer("attempts").notNull().default(0),
    expiresAt: text("expires_at").notNull(),
    usedAt: text("used_at"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("idx_login_codes_email_created").on(table.email, table.createdAt)],
);

export const accountSessions = sqliteTable(
  "account_sessions",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    workosOrgId: text("workos_org_id"),
    workosUserId: text("workos_user_id"),
    workosMethod: text("workos_method"),
    workosSessionId: text("workos_session_id").unique("idx_sessions_workos"),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: text("expires_at").notNull(),
    createdAt: text("created_at").notNull(),
    lastSeenAt: text("last_seen_at").notNull(),
  },
  (table) => [index("idx_account_sessions_account_id").on(table.accountId)],
);

export const workosSync = sqliteTable(
  "workos_sync",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    action: text("action", { enum: ["user", "org", "member", "remove"] }).notNull(),
    recordId: text("record_id").notNull(),
    remoteOrg: text("remote_org"),
    nextAttempt: integer("next_attempt").notNull().default(0),
    attempts: integer("attempts").notNull().default(0),
  },
  (t) => [index("idx_workos_due").on(t.nextAttempt)],
);

export const goldenCheckpoints = sqliteTable("golden_checkpoints", {
  buildHash: text("build_hash"),
  package: text("package").primaryKey(),
  spriteName: text("sprite_name").notNull(),
  checkpointId: text("checkpoint_id").notNull(),
  version: text("version").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export type OrganizationRow = typeof organizations.$inferSelect;
export type InstanceRow = typeof instances.$inferSelect;
export type PromoCodeRow = typeof promoCodes.$inferSelect;
export type OnboardingSessionDbRow = typeof onboardingSessions.$inferSelect;
export type WarmSpriteDbRow = typeof warmSprites.$inferSelect;
export type AccountRow = typeof accounts.$inferSelect;
export type AccountSessionRow = typeof accountSessions.$inferSelect;
export type GoldenCheckpointRow = typeof goldenCheckpoints.$inferSelect;

export const subscriptionCheckouts = sqliteTable(
  "subscription_checkouts",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id").notNull(),
    stripeSessionId: text("stripe_session_id").notNull().unique(),
    createdAt: text("created_at").notNull(),
    paidAt: text("paid_at"),
    readyAt: text("ready_at"),
    connectedAt: text("connected_at"),
    expiredAt: text("expired_at"),
  },
  (table) => [
    uniqueIndex("idx_open_checkout")
      .on(table.orgId)
      .where(sql`${table.paidAt} IS NULL AND ${table.expiredAt} IS NULL`),
  ],
);

export const signupCounts = sqliteTable(
  "signup_counts",
  {
    day: text("day").notNull(),
    event: text("event").notNull(),
    total: integer("total").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.day, table.event] })],
);

export const launchRequests = sqliteTable("launch_requests", {
  email: text("email").primaryKey(),
  createdAt: text("created_at").notNull(),
});

export const workosLoginAttempts = sqliteTable(
  "workos_login_attempts",
  {
    stateHash: text("state_hash").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => accountSessions.id, { onDelete: "cascade" }),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [index("idx_login_attempt_expiry").on(t.expiresAt)],
);

export const socialLoginAttempts = sqliteTable(
  "social_login_attempts",
  {
    stateHash: text("state_hash").primaryKey(),
    provider: text("provider").notNull(),
    returnPath: text("return_path").notNull(),
    sessionId: text("session_id").references(() => accountSessions.id, { onDelete: "cascade" }),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [index("idx_social_login_expiry").on(t.expiresAt)],
);

export const agentKeys = sqliteTable(
  "agent_keys",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    suffix: text("suffix").notNull(),
    scopes: text("scopes").notNull(),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    lastUsedAt: integer("last_used_at"),
    revokedAt: integer("revoked_at"),
  },
  (t) => [index("idx_agent_keys_org").on(t.orgId)],
);

export const agentApprovals = sqliteTable(
  "agent_approvals",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    keyId: text("key_id")
      .notNull()
      .references(() => agentKeys.id, { onDelete: "cascade" }),
    requestJson: text("request_json").notNull(),
    checkoutId: text("checkout_id"),
    status: text("status").notNull(),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [
    index("idx_agent_approvals_expiry").on(t.expiresAt),
    index("idx_agent_approvals_key").on(t.keyId),
  ],
);
