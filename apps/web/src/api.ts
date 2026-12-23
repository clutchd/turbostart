import {
  AGENT_SCOPES,
  ConnectionSnapshot,
  EdgeConnectionEvent,
  LOGIN_POLICIES,
  LOGIN_SCOPES,
  MachineTier,
  SESSION_HOURS,
  type AgentScope,
  type ConnectionTarget,
  type OperatorActivity,
  type OperatorEdgeActivityItem,
  type OperatorHealthEvent,
  type OperatorInstanceAction,
  type OperatorOverviewPayload,
  type ServerConnections,
  type TeamPolicy,
} from "@turbostart/core";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { captureEvent } from "./lib/telemetry.ts";

declare global {
  interface ImportMetaEnv {
    readonly VITE_API_URL?: string;
  }
}

export const STATUS_URL = "https://status.turbostart.dev/";
export const STUDIO_DEMO_ORIGIN = "https://studio.turbostart.dev";
export const STUDIO_DEMO_URL =
  STUDIO_DEMO_ORIGIN + "/316c4013-b294-408a-9d0e-c31d34ddcd85/11111111-1111-4111-8111-111111111101";

export type OnboardingStatus =
  | "awaiting_payment"
  | "creating_sprite"
  | "bootstrapping"
  | "starting_t3"
  | "ready"
  | "failed";

export interface PairingLink {
  readonly pairUrl: string;
  readonly expiresAt: string;
}

export interface OnboardingView {
  readonly id: string;
  readonly handle: string;
  readonly publicUrl: string;
  readonly status: OnboardingStatus;
  readonly spriteName: string | null;
  readonly t3Version: string | null;
  readonly baselineCheckpointId: string | null;
  readonly pairing: PairingLink | null;
  readonly errorDetail: string | null;
  readonly logTail?: string;
  readonly updatedAt: string;
}

export interface AccountInfo {
  readonly canUseReservedHandles?: boolean;
  readonly reservedHandlesRequireSignIn?: boolean;
  readonly isPlatformOperator?: boolean;
  readonly workspaceScoped?: boolean;
  readonly id: string;
  readonly email: string;
}

export interface ServerUsagePoint {
  readonly start: string;
  readonly cpuSeconds: number;
  readonly ramGbHours: number;
}

export interface ServerMetrics {
  readonly cpus: number;
  readonly memTotalMb: number;
  readonly memUsedMb: number;
  readonly memAvailableMb: number;
  readonly t3RssMb: number;
  readonly diskUsedPercent: string;
  readonly diskUsed: string;
  readonly diskTotal: string;
  readonly loadAvg: string;
  readonly uptimeSeconds: number;
  readonly spriteStatus?: string;
  readonly usage?: {
    readonly cpuSeconds: number;
    readonly ramGbHours: number;
    readonly storageGbAvg: number;
    readonly partial: boolean;
    readonly series24h?: ReadonlyArray<ServerUsagePoint>;
  };
}

export interface DashboardServer {
  readonly machineTier?: MachineTier;
  readonly id: string;
  readonly handle: string;
  readonly displayName: string;
  readonly ownerEmail?: string;
  readonly publicUrl: string;
  readonly spriteName: string | null;
  readonly status: string;
  readonly specs?: {
    readonly cpus: number;
    readonly ramGb: number;
  };
  readonly t3Version: string | null;
  readonly baselineCheckpointId: string | null;
  readonly onboardingId?: string;
  readonly deletionPending?: boolean;
  readonly onboardingToken?: string;
  readonly createdAt: string;
}

export interface DashboardMember {
  readonly provisionOverride: boolean | null;
  readonly workosLinked: boolean;
  readonly id: string;
  readonly email: string;
  readonly role: "owner" | "admin" | "member";
  readonly serverCount: number;
  readonly createdAt: string;
}

export interface DashboardTeam extends TeamPolicy {
  readonly identity: {
    configured: boolean;
    linked: boolean;
    verified: boolean;
    ssoVerified: boolean;
    enterpriseEnabled: boolean;
    method: string | null;
  };
  readonly locked: boolean;
  readonly canInvite: boolean;
  readonly canSeeAll: boolean;
  readonly canDeleteOwn: boolean;
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly role: "owner" | "admin" | "member";
  readonly canProvision: boolean;
  readonly subscriptionStatus: string;
  readonly hasStripeCustomer: boolean;
  readonly hasStripeSubscription?: boolean;
  readonly billableServers?: number;
  readonly monthlyUsd?: number;
  readonly members: ReadonlyArray<DashboardMember>;
  readonly servers: ReadonlyArray<DashboardServer>;
}

export interface DashboardPayload {
  readonly account: AccountInfo;
  readonly checkoutEnabled: boolean;
  readonly emailDeliveryConfigured?: boolean;
  readonly spritesBackend: "sprites1" | "sprites2";
  readonly teams: ReadonlyArray<DashboardTeam>;
}

export type RecoveryAction = "health" | "restart" | "update" | "rollback" | "pair" | "retry";
export type DashboardServerAction =
  | "pair"
  | "health"
  | "restart"
  | "update"
  | "rollback"
  | "metrics"
  | "start"
  | "suspend"
  | "invite";

export interface StripeProrationSummary {
  readonly action: "incremented" | "decremented" | "canceled" | "skipped";
  readonly quantity: number;
  readonly detail: string;
}

const ErrorPayloadSchema = Schema.Struct({
  error: Schema.optionalKey(Schema.String),
});

const TeamRoleSchema = Schema.Literals(["owner", "admin", "member"]);

const OnboardingStatusSchema = Schema.Literals([
  "awaiting_payment",
  "creating_sprite",
  "bootstrapping",
  "starting_t3",
  "ready",
  "failed",
]);

const PairingLinkSchema = Schema.Struct({
  pairUrl: Schema.String,
  expiresAt: Schema.String,
});

const OnboardingViewSchema = Schema.Struct({
  id: Schema.String,
  handle: Schema.String,
  publicUrl: Schema.String,
  status: OnboardingStatusSchema,
  spriteName: Schema.NullOr(Schema.String),
  t3Version: Schema.NullOr(Schema.String),
  baselineCheckpointId: Schema.NullOr(Schema.String),
  pairing: Schema.NullOr(PairingLinkSchema),
  errorDetail: Schema.NullOr(Schema.String),
  logTail: Schema.optionalKey(Schema.String),
  updatedAt: Schema.String,
});

const AccountInfoSchema = Schema.Struct({
  canUseReservedHandles: Schema.optionalKey(Schema.Boolean),
  reservedHandlesRequireSignIn: Schema.optionalKey(Schema.Boolean),
  isPlatformOperator: Schema.optionalKey(Schema.Boolean),
  workspaceScoped: Schema.optionalKey(Schema.Boolean),
  id: Schema.String,
  email: Schema.String,
});

const ServerUsagePointSchema = Schema.Struct({
  start: Schema.String,
  cpuSeconds: Schema.Number,
  ramGbHours: Schema.Number,
});

const ServerMetricsSchema = Schema.Struct({
  cpus: Schema.Number,
  memTotalMb: Schema.Number,
  memUsedMb: Schema.Number,
  memAvailableMb: Schema.Number,
  t3RssMb: Schema.Number,
  diskUsedPercent: Schema.String,
  diskUsed: Schema.String,
  diskTotal: Schema.String,
  loadAvg: Schema.String,
  uptimeSeconds: Schema.Number,
  spriteStatus: Schema.optionalKey(Schema.String),
  usage: Schema.optionalKey(
    Schema.Struct({
      cpuSeconds: Schema.Number,
      ramGbHours: Schema.Number,
      storageGbAvg: Schema.Number,
      partial: Schema.Boolean,
      series24h: Schema.optionalKey(Schema.Array(ServerUsagePointSchema)),
    }),
  ),
});

const DashboardServerSchema = Schema.Struct({
  machineTier: Schema.optionalKey(MachineTier),
  id: Schema.String,
  handle: Schema.String,
  displayName: Schema.String,
  ownerEmail: Schema.optionalKey(Schema.String),
  publicUrl: Schema.String,
  spriteName: Schema.NullOr(Schema.String),
  status: Schema.String,
  specs: Schema.optionalKey(Schema.Struct({ cpus: Schema.Number, ramGb: Schema.Number })),
  t3Version: Schema.NullOr(Schema.String),
  baselineCheckpointId: Schema.NullOr(Schema.String),
  onboardingId: Schema.optionalKey(Schema.String),
  deletionPending: Schema.optionalKey(Schema.Boolean),
  onboardingToken: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
});

const DashboardMemberSchema = Schema.Struct({
  provisionOverride: Schema.NullOr(Schema.Boolean),
  workosLinked: Schema.Boolean,
  id: Schema.String,
  email: Schema.String,
  role: TeamRoleSchema,
  serverCount: Schema.Number,
  createdAt: Schema.String,
});

const AddedMemberSchema = Schema.Struct({
  provisionOverride: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  workosLinked: Schema.optionalKey(Schema.Boolean),
  id: Schema.String,
  email: Schema.String,
  role: TeamRoleSchema,
  serverCount: Schema.Number,
  createdAt: Schema.String,
});

const DashboardTeamSchema = Schema.Struct({
  membersCanProvision: Schema.Boolean,
  membersSeeAll: Schema.Boolean,
  membersCanDelete: Schema.Boolean,
  adminsCanInvite: Schema.Boolean,
  loginPolicy: Schema.Literals(LOGIN_POLICIES),
  loginScope: Schema.Literals(LOGIN_SCOPES),
  loginHours: Schema.Literals(SESSION_HOURS),
  identity: Schema.Struct({
    configured: Schema.Boolean,
    linked: Schema.Boolean,
    verified: Schema.Boolean,
    ssoVerified: Schema.Boolean,
    enterpriseEnabled: Schema.Boolean,
    method: Schema.NullOr(Schema.String),
  }),
  locked: Schema.Boolean,
  canInvite: Schema.Boolean,
  canSeeAll: Schema.Boolean,
  canDeleteOwn: Schema.Boolean,
  id: Schema.String,
  slug: Schema.String,
  name: Schema.String,
  role: TeamRoleSchema,
  canProvision: Schema.Boolean,
  subscriptionStatus: Schema.String,
  hasStripeCustomer: Schema.Boolean,
  hasStripeSubscription: Schema.optionalKey(Schema.Boolean),
  billableServers: Schema.optionalKey(Schema.Number),
  monthlyUsd: Schema.optionalKey(Schema.Number),
  members: Schema.Array(DashboardMemberSchema),
  servers: Schema.Array(DashboardServerSchema),
});

const DashboardPayloadSchema = Schema.Struct({
  account: AccountInfoSchema,
  checkoutEnabled: Schema.Boolean,
  emailDeliveryConfigured: Schema.optionalKey(Schema.Boolean),
  spritesBackend: Schema.Literals(["sprites1", "sprites2"]),
  teams: Schema.Array(DashboardTeamSchema),
});

const StripeProrationSummarySchema = Schema.Struct({
  action: Schema.Literals(["incremented", "decremented", "canceled", "skipped"]),
  quantity: Schema.Number,
  detail: Schema.String,
});

const HandleAvailabilitySchema = Schema.Struct({
  available: Schema.Boolean,
  handle: Schema.String,
  reason: Schema.optionalKey(Schema.String),
});

const CheckoutSignupResponseSchema = Schema.Struct({
  mode: Schema.Literal("checkout"),
  count: Schema.optionalKey(Schema.Number),
  onboardingId: Schema.String,
  checkoutUrl: Schema.String,
});

const ProratedSignupResponseSchema = Schema.Struct({
  mode: Schema.Literal("prorated"),
  count: Schema.optionalKey(Schema.Number),
  onboardingId: Schema.String,
  accessToken: Schema.String,
  onboardingUrl: Schema.String,
  assigneeEmail: Schema.optionalKey(Schema.String),
  inviteEmailQueued: Schema.optionalKey(Schema.Boolean),
  proration: Schema.optionalKey(StripeProrationSummarySchema),
  shareText: Schema.optionalKey(Schema.String),
});

const SignupResponseSchema = Schema.Union([
  ProratedSignupResponseSchema,
  CheckoutSignupResponseSchema,
]);

const OnboardingStatusResponseSchema = Schema.Struct({
  session: OnboardingViewSchema,
});

const OnboardingActionResponseSchema = Schema.Struct({
  ok: Schema.optionalKey(Schema.Boolean),
  message: Schema.optionalKey(Schema.String),
  latencyMs: Schema.optionalKey(Schema.Number),
  session: OnboardingViewSchema,
});

const CurrentAccountResponseSchema = Schema.Struct({
  workosConfigured: Schema.optionalKey(Schema.Boolean),
  workosSession: Schema.optionalKey(Schema.Boolean),
  account: Schema.NullOr(AccountInfoSchema),
  emailDeliveryConfigured: Schema.Boolean,
});

const RequestLoginCodeResponseSchema = Schema.Struct({
  expiresAt: Schema.optionalKey(Schema.String),
});

const VerifyLoginCodeResponseSchema = Schema.Struct({
  account: AccountInfoSchema,
});

const CreateTeamResponseSchema = Schema.Struct({
  team: Schema.Struct({
    slug: Schema.String,
  }),
});

const TeamSettingsResponseSchema = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  membersCanProvision: Schema.optionalKey(Schema.Boolean),
});

const AddTeamMemberResponseSchema = Schema.Struct({
  member: AddedMemberSchema,
  emailed: Schema.optionalKey(Schema.Boolean),
  messageId: Schema.optionalKey(Schema.String),
  emailError: Schema.optionalKey(Schema.String),
  shareText: Schema.optionalKey(Schema.String),
});

const VerificationErrorPayloadSchema = Schema.Struct({
  error: Schema.optionalKey(Schema.String),
  requiresVerification: Schema.optionalKey(Schema.Boolean),
});

const CompleteCheckoutResponseSchema = Schema.Struct({
  count: Schema.optionalKey(Schema.Number),
  handles: Schema.optionalKey(Schema.Array(Schema.String)),
  teamSlug: Schema.optionalKey(Schema.String),
  setup: Schema.optionalKey(Schema.Struct({ id: Schema.String, token: Schema.String })),
});

const ServerActionResponseSchema = Schema.Struct({
  ok: Schema.optionalKey(Schema.Boolean),
  message: Schema.optionalKey(Schema.String),
  latencyMs: Schema.optionalKey(Schema.Number),
  status: Schema.optionalKey(Schema.String),
  pairing: Schema.optionalKey(PairingLinkSchema),
  invite: Schema.optionalKey(
    Schema.Struct({
      recipientEmail: Schema.String,
      emailed: Schema.Boolean,
      messageId: Schema.optionalKey(Schema.String),
      emailError: Schema.optionalKey(Schema.String),
      transferred: Schema.optionalKey(Schema.Boolean),
      accessRevoked: Schema.optionalKey(Schema.Boolean),
      connectUrl: Schema.optionalKey(Schema.String),
      shareText: Schema.String,
    }),
  ),
  metrics: Schema.optionalKey(ServerMetricsSchema),
  t3Version: Schema.optionalKey(Schema.String),
});

const SpinDownResponseSchema = Schema.Struct({
  ok: Schema.optionalKey(Schema.Boolean),
  deleted: Schema.optionalKey(Schema.Boolean),
  handle: Schema.optionalKey(Schema.String),
  remainingServers: Schema.optionalKey(Schema.Number),
  proration: Schema.optionalKey(StripeProrationSummarySchema),
});

const BillingPortalResponseSchema = Schema.Struct({
  url: Schema.String,
});

const ConnectionOriginSchema = Schema.Struct({
  source: Schema.Literals(["link", "confirmed"]),
  role: TeamRoleSchema,
  email: Schema.optionalKey(Schema.String),
  self: Schema.Boolean,
});

const ServerConnectionsSchema = Schema.Struct({
  ...ConnectionSnapshot.fields,
  checkedAt: Schema.String,
  setupLinksExpired: Schema.optionalKey(Schema.Boolean),
  origins: Schema.optionalKey(Schema.Record(Schema.String, ConnectionOriginSchema)),
});

const ServerConnectionsResponseSchema = Schema.Struct({
  connections: Schema.NullOr(ServerConnectionsSchema),
  recentActivity: Schema.optionalKey(Schema.mutable(Schema.Array(EdgeConnectionEvent))),
});

const AgentKeySchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  suffix: Schema.String,
  expiresAt: Schema.Number,
  lastUsedAt: Schema.NullOr(Schema.Number),
  scopes: Schema.mutable(Schema.Array(Schema.Literals(AGENT_SCOPES))),
});

const AgentKeysResponseSchema = Schema.Struct({
  keys: Schema.mutable(Schema.Array(AgentKeySchema)),
});

const IssueAgentKeyResponseSchema = Schema.Struct({
  token: Schema.String,
});

const OkResponseSchema = Schema.Struct({
  ok: Schema.Boolean,
});

const SharedKeyStateSchema = Schema.Struct({
  version: Schema.Number,
  names: Schema.mutable(Schema.Array(Schema.String)),
  total: Schema.Number,
  pending: Schema.mutable(Schema.Array(Schema.String)),
});

const OperatorInstanceViewSchema = Schema.Struct({
  id: Schema.String,
  handle: Schema.String,
  publicUrl: Schema.String,
  spriteName: Schema.String,
  provider: Schema.String,
  status: Schema.String,
  liveSpriteStatus: Schema.NullOr(Schema.String),
  idleSeconds: Schema.NullOr(Schema.Number),
  scheduledWake: Schema.NullOr(
    Schema.Struct({
      reportedAt: Schema.Number,
      dueAt: Schema.NullOr(Schema.Number),
    }),
  ),
  t3Version: Schema.NullOr(Schema.String),
  machineTier: MachineTier,
  baselineCheckpointId: Schema.NullOr(Schema.String),
  ownerEmail: Schema.NullOr(Schema.String),
  orgId: Schema.String,
  orgSlug: Schema.String,
  orgName: Schema.String,
  orgKind: Schema.String,
  orgOwnerEmail: Schema.String,
  subscriptionStatus: Schema.NullOr(Schema.String),
  membersSeeAll: Schema.Boolean,
  hasKvRoute: Schema.Boolean,
  originHardened: Schema.Boolean,
  routeStatus: Schema.NullOr(Schema.Literals(["active", "suspended"])),
  publicDemo: Schema.Boolean,
  routeMatchesSprite: Schema.Boolean,
  routeUpdatedAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

const OperatorFleetRolloutViewSchema = Schema.Struct({
  id: Schema.String,
  release: Schema.String,
  pilot: Schema.String,
  state: Schema.String,
  wake: Schema.Boolean,
  reason: Schema.NullOr(Schema.String),
  verified: Schema.Number,
  total: Schema.Number,
  failed: Schema.Number,
  updatedAt: Schema.Number,
});

const OperatorOverviewPayloadSchema = Schema.Struct({
  stage: Schema.String,
  tenantDomain: Schema.String,
  checkedAt: Schema.String,
  summary: Schema.Struct({
    totalInstances: Schema.Number,
    running: Schema.Number,
    sleeping: Schema.Number,
    routeDrift: Schema.Number,
    workspaces: Schema.Number,
  }),
  instances: Schema.Array(OperatorInstanceViewSchema),
  rollouts: Schema.Array(OperatorFleetRolloutViewSchema),
});

const OperatorRequestOutcomeSchema = Schema.Struct({
  instanceId: Schema.String,
  client: Schema.String,
  operation: Schema.Literals(["connect", "upload"]),
  step: Schema.Literals(["ticket_check", "ticket", "socket", "upload_check", "upload"]),
  source: Schema.Literals(["router", "upstream", "proxy"]),
  statusCode: Schema.Number,
  latencyMs: Schema.Number,
  observedAt: Schema.Number,
  count: Schema.Number,
  success: Schema.Boolean,
});

const OperatorActivitySchema = Schema.Struct({
  checkedAt: Schema.Number,
  outcomes: Schema.Array(OperatorRequestOutcomeSchema),
});

const OperatorEdgeActivityItemSchema = Schema.Struct({
  id: Schema.String,
  eventType: Schema.Literals(["ws_connect", "browser_pair", "token_exchange"]),
  clientIp: Schema.NullOr(Schema.String),
  country: Schema.NullOr(Schema.String),
  city: Schema.NullOr(Schema.String),
  asn: Schema.NullOr(Schema.Number),
  asOrganization: Schema.NullOr(Schema.String),
  clientSummary: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});

const OperatorConnectionsResponseSchema = Schema.Struct({
  connections: Schema.NullOr(ServerConnectionsSchema),
  recentActivity: Schema.optionalKey(Schema.Array(OperatorEdgeActivityItemSchema)),
});

const OperatorInstanceActionSchema = Schema.Literals([
  "wake",
  "restart",
  "suspend",
  "reactivate",
  "health",
]);

const OperatorInstanceActionResponseSchema = Schema.Struct({
  ok: Schema.Boolean,
  action: OperatorInstanceActionSchema,
  status: Schema.optionalKey(Schema.String),
  routeStatus: Schema.optionalKey(Schema.Literals(["active", "suspended"])),
  t3Version: Schema.optionalKey(Schema.NullOr(Schema.String)),
  latencyMs: Schema.Number,
  message: Schema.String,
});

const OperatorHealthEventSchema = Schema.Struct({
  id: Schema.String,
  eventType: Schema.String,
  statusCode: Schema.NullOr(Schema.Number),
  latencyMs: Schema.NullOr(Schema.Number),
  detail: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});

const OperatorInstanceEventsResponseSchema = Schema.Struct({
  events: Schema.Array(OperatorHealthEventSchema),
});

interface DecodedResponse<A> {
  readonly data: Option.Option<A>;
  readonly error: string | undefined;
}

async function decodeJsonResponse<A>(
  res: Response,
  schema: Schema.Decoder<A>,
): Promise<DecodedResponse<A>> {
  const raw: unknown = await res.json().catch(() => undefined);
  const errorPayload = Schema.decodeUnknownOption(ErrorPayloadSchema)(raw);
  const error = Option.isSome(errorPayload) ? errorPayload.value.error : undefined;
  const data = res.ok ? Schema.decodeUnknownOption(schema)(raw) : Option.none<A>();
  return { data, error };
}

async function readErrorMessage(res: Response, fallback: string): Promise<string> {
  const raw: unknown = await res.json().catch(() => undefined);
  const parsed = Schema.decodeUnknownOption(ErrorPayloadSchema)(raw);
  return Option.isSome(parsed) && parsed.value.error ? parsed.value.error : fallback;
}

export function getApiBaseUrl(): string {
  const envUrl = import.meta.env?.VITE_API_URL;
  if (envUrl && envUrl.trim().length > 0) {
    return envUrl.replace(/\/$/, "");
  }
  const host = window.location.hostname.toLowerCase();
  if (
    host === "canary.turbostart.dev" ||
    host.includes("turbostart-web-canary") ||
    host.includes("turbostart-web-staging") ||
    host === "localhost" ||
    host === "127.0.0.1"
  ) {
    return "https://api.canary.turbostart.dev";
  }
  return "https://api.turbostart.dev";
}

export function isCanaryHost(): boolean {
  const host = window.location.hostname.toLowerCase();
  return (
    host === "canary.turbostart.dev" ||
    host.includes("turbostart-web-canary") ||
    host.includes("turbostart-web-staging")
  );
}

export function serverDomain() {
  return isCanaryHost() ? "canary.turbostart.dev" : "turbostart.dev";
}

function dashboardCacheKey(): string {
  return `turbostart:dashboard:v1:${getApiBaseUrl()}`;
}

function accountCacheKey(): string {
  return `turbostart:account:v1:${getApiBaseUrl()}`;
}

export function clearCachedDashboard(): void {
  try {
    window.sessionStorage.removeItem(dashboardCacheKey());
    window.sessionStorage.removeItem(accountCacheKey());
  } catch {
    // Ignore
  }
}

export function readCachedAccount(): AccountInfo | null {
  try {
    const raw = window.sessionStorage.getItem(accountCacheKey());
    if (!raw) return null;
    const parsed = Schema.decodeUnknownOption(AccountInfoSchema)(JSON.parse(raw));
    if (Option.isNone(parsed) || !parsed.value.id || !parsed.value.email) return null;
    return parsed.value;
  } catch {
    return null;
  }
}

let inFlightDashboard: Promise<DashboardPayload> | null = null;

export function prefetchDashboard(): void {
  if (inFlightDashboard) return;
  void fetchDashboard().catch(() => undefined);
}

const counted = new Set<string>();

export function countSignupStep(event: "visit" | "signup" | "verify" | "demo") {
  if (counted.has(event)) return;
  counted.add(event);
  captureEvent("signup_step", { step: event });
  void fetch(`${getApiBaseUrl()}/api/public/signup-count`, {
    method: "POST",
    body: JSON.stringify({ event }),
    keepalive: true,
    credentials: "omit",
    referrerPolicy: "no-referrer",
  }).catch(() => undefined);
}

export async function requestLaunchEmail(email: string) {
  const response = await fetch(`${getApiBaseUrl()}/api/public/launch-request`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
  if (!response.ok)
    throw new Error(
      response.status === 409
        ? "Subscriptions are open. Refresh to start checkout."
        : "Couldn’t save your email. Please try again.",
    );
}

export async function checkHandleAvailability(handle: string): Promise<{
  readonly available: boolean;
  readonly handle: string;
  readonly reason?: string;
}> {
  const res = await fetch(
    `${getApiBaseUrl()}/api/public/availability?handle=${encodeURIComponent(handle)}`,
    { credentials: "include" },
  );
  const unavailable = "We couldn’t check that address. Please try again.";
  if (!res.ok) throw new Error(unavailable);
  const { data } = await decodeJsonResponse(res, HandleAvailabilitySchema);
  if (Option.isNone(data)) throw new Error(unavailable);
  return data.value;
}

export type SignupResponse =
  | {
      readonly mode: "prorated";
      readonly count?: number;
      readonly onboardingId: string;
      readonly accessToken: string;
      readonly onboardingUrl: string;
      readonly assigneeEmail?: string;
      readonly inviteEmailQueued?: boolean;
      readonly proration?: StripeProrationSummary;
      readonly shareText?: string;
    }
  | {
      readonly mode: "checkout";
      readonly count?: number;
      readonly onboardingId: string;
      readonly checkoutUrl: string;
    };

export async function startSignup(input: {
  readonly handle: string;
  readonly email: string;
  readonly displayName?: string;
  readonly plan?: "personal" | "business";
  readonly machineTier?: MachineTier;
}): Promise<Extract<SignupResponse, { mode: "checkout" }>> {
  const res = await fetch(`${getApiBaseUrl()}/api/public/signup`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ...input,
      plan: input.plan ?? "personal",
    }),
  });
  const { data, error } = await decodeJsonResponse(res, CheckoutSignupResponseSchema);
  if (!res.ok) {
    throw new Error(error ?? `Signup failed (${res.status}).`);
  }
  if (Option.isNone(data) || !data.value.checkoutUrl || !data.value.onboardingId) {
    throw new Error("Couldn’t start checkout. Refresh and try again.");
  }
  return {
    mode: "checkout",
    checkoutUrl: data.value.checkoutUrl,
    onboardingId: data.value.onboardingId,
  };
}

export class PendingCheckoutError extends Error {}
export class InvalidSetupLinkError extends Error {
  constructor() {
    super(
      "This setup link is invalid or no longer available. Sign in with your workspace email to find your server.",
    );
  }
}

export async function fetchOnboardingStatus(input: {
  readonly id: string;
  readonly token: string;
}): Promise<OnboardingView> {
  if (!input.id || !input.token) throw new InvalidSetupLinkError();
  const params = new URLSearchParams({ token: input.token });

  const res = await fetch(
    `${getApiBaseUrl()}/api/public/onboarding/${encodeURIComponent(input.id)}?${params.toString()}`,
    { credentials: "include", signal: AbortSignal.timeout(10000) },
  );
  if (res.status === 402) throw new PendingCheckoutError();
  if ([400, 401, 403, 404, 410].includes(res.status)) throw new InvalidSetupLinkError();
  const { data, error } = await decodeJsonResponse(res, OnboardingStatusResponseSchema);
  if (!res.ok || Option.isNone(data)) {
    throw new Error(error ?? `Could not load onboarding status (${res.status}).`);
  }
  return data.value.session;
}

export async function triggerOnboardingAction(input: {
  readonly id: string;
  readonly token: string;
  readonly action: RecoveryAction;
}): Promise<{
  readonly ok: boolean;
  readonly message: string;
  readonly latencyMs: number;
  readonly session: OnboardingView;
}> {
  const res = await fetch(
    `${getApiBaseUrl()}/api/public/onboarding/${encodeURIComponent(input.id)}/actions`,
    {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: input.token, action: input.action }),
    },
  );
  const { data, error } = await decodeJsonResponse(res, OnboardingActionResponseSchema);
  if (!res.ok || Option.isNone(data)) {
    throw new Error(error ?? `Action failed (${res.status}).`);
  }
  return {
    ok: data.value.ok ?? true,
    message: data.value.message ?? "Done.",
    latencyMs: data.value.latencyMs ?? 0,
    session: data.value.session,
  };
}

export async function fetchCurrentAccount(): Promise<{
  readonly workosConfigured?: boolean;
  readonly workosSession?: boolean;
  readonly account: AccountInfo | null;
  readonly emailDeliveryConfigured: boolean;
}> {
  const res = await fetch(`${getApiBaseUrl()}/api/auth/me`, { credentials: "include" });
  if (!res.ok) throw new Error("Couldn’t check your sign-in.");
  const { data: decoded } = await decodeJsonResponse(res, CurrentAccountResponseSchema);
  if (Option.isNone(decoded)) throw new Error("Couldn’t check your sign-in.");
  const data = decoded.value;
  try {
    window.sessionStorage.removeItem(dashboardCacheKey());
    if (data.account) {
      window.sessionStorage.setItem(accountCacheKey(), JSON.stringify(data.account));
    } else {
      clearCachedDashboard();
    }
  } catch {
    // Ignore
  }
  return data;
}

export async function requestEmailLoginCode(
  email: string,
): Promise<{ readonly expiresAt: string }> {
  const res = await fetch(`${getApiBaseUrl()}/api/auth/request-code`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
  const { data, error } = await decodeJsonResponse(res, RequestLoginCodeResponseSchema);
  if (!res.ok) {
    throw new Error(error ?? `Could not send sign-in code (${res.status}).`);
  }
  return { expiresAt: Option.isSome(data) ? (data.value.expiresAt ?? "") : "" };
}

export class InvalidEmailCodeError extends Error {}
export class SessionConfirmationError extends Error {}

export async function confirmEmailSession(email: string): Promise<AccountInfo> {
  const current = await fetchCurrentAccount().catch(() => null);
  if (!current) {
    throw new SessionConfirmationError(
      "Your email was verified. We couldn’t confirm your session. Check your connection and try again.",
    );
  }
  if (!current.workosSession || current.account?.email !== email.trim().toLowerCase()) {
    throw new SessionConfirmationError(
      "Your email was verified, but this browser didn’t keep you signed in. Allow cookies for turbostart.dev or open this page in your browser, then try again.",
    );
  }
  return current.account;
}

export async function verifyEmailLoginCode(email: string, code: string): Promise<AccountInfo> {
  const res = await fetch(`${getApiBaseUrl()}/api/auth/verify-code`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, code }),
  });
  const { data, error } = await decodeJsonResponse(res, VerifyLoginCodeResponseSchema);
  if (res.status === 401) {
    throw new InvalidEmailCodeError(error ?? "Try again with the latest code in your email.");
  }
  if (!res.ok || Option.isNone(data)) {
    throw new Error(error ?? `Could not verify code (${res.status}).`);
  }
  // Only continue once the browser sends the new HTTP-only cookie back to the API.
  return confirmEmailSession(email);
}

export async function logoutAccount(): Promise<void> {
  clearCachedDashboard();
  await fetch(`${getApiBaseUrl()}/api/auth/logout`, {
    method: "POST",
    credentials: "include",
  }).catch(() => undefined);
}

export async function fetchDashboard(): Promise<DashboardPayload> {
  if (inFlightDashboard) return inFlightDashboard;
  const req = (async () => {
    const res = await fetch(`${getApiBaseUrl()}/api/dashboard`, { credentials: "include" });
    const { data, error } = await decodeJsonResponse(res, DashboardPayloadSchema);
    if (res.status === 401) {
      clearCachedDashboard();
      throw new Error("UNAUTHENTICATED");
    }
    if (!res.ok || Option.isNone(data)) {
      throw new Error(error ?? `Could not load dashboard (${res.status}).`);
    }
    return data.value;
  })();

  inFlightDashboard = req;
  try {
    return await req;
  } finally {
    if (inFlightDashboard === req) {
      inFlightDashboard = null;
    }
  }
}

export async function createTeam(
  name: string,
  options?: { readonly membersCanProvision?: boolean },
): Promise<Pick<DashboardTeam, "slug">> {
  const body =
    options?.membersCanProvision !== undefined
      ? { name, membersCanProvision: options.membersCanProvision }
      : { name };
  const res = await fetch(`${getApiBaseUrl()}/api/teams`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const { data, error } = await decodeJsonResponse(res, CreateTeamResponseSchema);
  if (!res.ok || Option.isNone(data)) {
    throw new Error(error ?? `Could not create team (${res.status}).`);
  }
  return data.value.team;
}

export async function updateTeamSettings(
  teamSlug: string,
  input: Partial<TeamPolicy> & { readonly name?: string },
): Promise<{ readonly name: string; readonly membersCanProvision: boolean }> {
  const res = await fetch(`${getApiBaseUrl()}/api/teams/${encodeURIComponent(teamSlug)}/settings`, {
    method: "PATCH",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const { data, error } = await decodeJsonResponse(res, TeamSettingsResponseSchema);
  if (!res.ok) {
    throw new Error(error ?? `Could not update team settings (${res.status}).`);
  }
  return {
    name: Option.isSome(data) ? (data.value.name ?? "") : "",
    membersCanProvision: Option.isSome(data) && Boolean(data.value.membersCanProvision),
  };
}

export async function addTeamMember(
  teamSlug: string,
  input: { readonly email: string; readonly role?: "admin" | "member" },
): Promise<{
  readonly member: DashboardMember;
  readonly emailed: boolean;
  readonly messageId?: string;
  readonly emailError?: string;
  readonly shareText: string;
}> {
  const res = await fetch(`${getApiBaseUrl()}/api/teams/${encodeURIComponent(teamSlug)}/members`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const { data, error } = await decodeJsonResponse(res, AddTeamMemberResponseSchema);
  if (!res.ok || Option.isNone(data)) {
    throw new Error(error ?? `Could not add member (${res.status}).`);
  }
  return {
    member: {
      ...data.value.member,
      provisionOverride: data.value.member.provisionOverride ?? null,
      workosLinked: data.value.member.workosLinked ?? false,
    },
    emailed: Boolean(data.value.emailed),
    messageId: data.value.messageId,
    emailError: data.value.emailError,
    shareText: data.value.shareText ?? "",
  };
}

export async function updateTeamMember(
  teamSlug: string,
  memberId: string,
  input: { role: "admin" | "member"; provisionOverride: boolean | null },
): Promise<void> {
  const res = await fetch(
    `${getApiBaseUrl()}/api/teams/${encodeURIComponent(teamSlug)}/members/${encodeURIComponent(memberId)}`,
    {
      method: "PATCH",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, `Could not update member role (${res.status}).`));
  }
}

export async function removeTeamMember(teamSlug: string, memberId: string): Promise<void> {
  const res = await fetch(
    `${getApiBaseUrl()}/api/teams/${encodeURIComponent(teamSlug)}/members/${encodeURIComponent(memberId)}`,
    {
      method: "DELETE",
      credentials: "include",
    },
  );
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, `Could not remove member (${res.status}).`));
  }
}

export async function deleteTeam(teamSlug: string): Promise<void> {
  const res = await fetch(`${getApiBaseUrl()}/api/teams/${encodeURIComponent(teamSlug)}`, {
    method: "DELETE",
    credentials: "include",
  });
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, `Could not delete team (${res.status}).`));
  }
}

export async function createTeamServer(
  teamSlug: string,
  input: {
    readonly handle?: string;
    readonly assigneeEmail?: string;
    readonly servers?: ReadonlyArray<{
      readonly handle: string;
      readonly assigneeEmail?: string;
    }>;
    readonly sendInvite?: boolean;
    readonly confirmProration?: boolean;
    readonly machineTier?: MachineTier;
  },
): Promise<SignupResponse | { readonly mode: "verify" }> {
  const res = await fetch(`${getApiBaseUrl()}/api/teams/${encodeURIComponent(teamSlug)}/servers`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      handle: input.handle,
      assigneeEmail: input.assigneeEmail,
      servers: input.servers,
      sendInvite: input.sendInvite,
      confirmProration: input.confirmProration,
      machineTier: input.machineTier,
    }),
  });
  const raw: unknown = await res.json().catch(() => undefined);
  if (res.status === 403) {
    const verification = Schema.decodeUnknownOption(VerificationErrorPayloadSchema)(raw);
    if (Option.isSome(verification) && verification.value.requiresVerification) {
      return { mode: "verify" };
    }
  }
  const errorPayload = Schema.decodeUnknownOption(ErrorPayloadSchema)(raw);
  const error = Option.isSome(errorPayload) ? errorPayload.value.error : undefined;
  if (!res.ok) {
    throw new Error(error ?? `Could not start server (${res.status}).`);
  }
  const parsed = Schema.decodeUnknownOption(SignupResponseSchema)(raw);
  if (Option.isNone(parsed)) {
    throw new Error(`Could not start server (${res.status}).`);
  }
  return parsed.value;
}

export async function completeCheckout(sessionId: string): Promise<{
  readonly count: number;
  readonly handles: ReadonlyArray<string>;
  readonly teamSlug: string;
  readonly setup?: { readonly id: string; readonly token: string };
}> {
  const res = await fetch(`${getApiBaseUrl()}/api/billing/checkout-complete`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      sessionId,
    }),
  });
  const { data, error } = await decodeJsonResponse(res, CompleteCheckoutResponseSchema);
  if (!res.ok) {
    throw new Error(error ?? `Could not finalize checkout (${res.status}).`);
  }
  const payload = Option.isSome(data) ? data.value : undefined;
  return {
    count: payload?.count ?? 1,
    handles: payload?.handles ?? [],
    teamSlug: payload?.teamSlug ?? "",
    setup: payload?.setup,
  };
}

interface ServerActionBody {
  action: DashboardServerAction;
  serverId?: string;
  targetVersion?: string;
  recipientEmail?: string;
  transferOwnership?: true;
  revokeExistingAccess?: true;
}

export async function runServerAction(
  handle: string,
  action: DashboardServerAction,
  extra?: {
    readonly serverId?: string;
    readonly targetVersion?: string;
    readonly recipientEmail?: string;
    readonly transferOwnership?: boolean;
    readonly revokeExistingAccess?: boolean;
  },
): Promise<{
  readonly ok: boolean;
  readonly message: string;
  readonly latencyMs: number;
  readonly status?: string;
  readonly pairing?: PairingLink;
  readonly invite?: {
    readonly recipientEmail: string;
    readonly emailed: boolean;
    readonly messageId?: string;
    readonly emailError?: string;
    readonly transferred?: boolean;
    readonly accessRevoked?: boolean;
    readonly connectUrl?: string;
    readonly shareText: string;
  };
  readonly metrics?: ServerMetrics;
  readonly t3Version?: string;
}> {
  const body: ServerActionBody = {
    action,
    serverId: extra?.serverId,
    targetVersion: extra?.targetVersion,
  };
  if (extra?.recipientEmail) body.recipientEmail = extra.recipientEmail;
  if (extra?.transferOwnership) body.transferOwnership = true;
  if (extra?.revokeExistingAccess) body.revokeExistingAccess = true;

  const res = await fetch(`${getApiBaseUrl()}/api/servers/${encodeURIComponent(handle)}/actions`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const { data, error } = await decodeJsonResponse(res, ServerActionResponseSchema);
  if (!res.ok) {
    throw new Error(error ?? `Action failed (${res.status}).`);
  }
  const payload = Option.isSome(data) ? data.value : undefined;
  return {
    ok: payload?.ok ?? true,
    message: payload?.message ?? "Done.",
    latencyMs: payload?.latencyMs ?? 0,
    status: payload?.status,
    pairing: payload?.pairing,
    invite: payload?.invite,
    metrics: payload?.metrics,
    t3Version: payload?.t3Version,
  };
}

export async function spinDownServer(handle: string): Promise<{
  readonly ok: boolean;
  readonly deleted: boolean;
  readonly handle: string;
  readonly remainingServers: number;
  readonly proration: StripeProrationSummary;
}> {
  const res = await fetch(`${getApiBaseUrl()}/api/servers/${encodeURIComponent(handle)}`, {
    method: "DELETE",
    credentials: "include",
  });
  const { data, error } = await decodeJsonResponse(res, SpinDownResponseSchema);
  if (!res.ok || Option.isNone(data) || !data.value.deleted) {
    throw new Error(error ?? `Could not spin down server (${res.status}).`);
  }
  const payload = data.value;
  return {
    ok: payload.ok ?? true,
    deleted: true,
    handle: payload.handle ?? handle,
    remainingServers: payload.remainingServers ?? 0,
    proration: payload.proration ?? {
      action: "skipped",
      quantity: payload.remainingServers ?? 0,
      detail: "Server deleted.",
    },
  };
}

export async function openBillingPortal(teamSlug: string): Promise<string> {
  const res = await fetch(`${getApiBaseUrl()}/api/billing/portal`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      teamSlug,
    }),
  });
  const { data, error } = await decodeJsonResponse(res, BillingPortalResponseSchema);
  if (!res.ok || Option.isNone(data) || !data.value.url) {
    throw new Error(error ?? `Could not open billing portal (${res.status}).`);
  }
  return data.value.url;
}

export type AgentKey = {
  id: string;
  name: string;
  suffix: string;
  expiresAt: number;
  lastUsedAt: number | null;
  scopes: AgentScope[];
};

interface ServerConnectionsBody {
  serverId: string;
  wake: boolean;
  revoke?: ConnectionTarget;
  revokeAll?: { readonly expireSetup?: boolean };
}

interface IssueAgentKeyBody {
  readonly name: string;
  readonly days: number;
  readonly scopes: AgentScope[];
}

interface OperatorConnectionsBody {
  serverId: string;
  wake: boolean;
  revoke?: ConnectionTarget;
}

interface OperatorActionBody {
  readonly serverId: string;
  readonly action: OperatorInstanceAction;
}

type WorkspaceRequestInput =
  | ServerConnectionsBody
  | IssueAgentKeyBody
  | SharedKeyChange
  | OperatorConnectionsBody
  | OperatorActionBody;

async function workspaceRequest<A>(
  path: string,
  method: string,
  schema: Schema.Decoder<A>,
  input?: WorkspaceRequestInput,
): Promise<A> {
  const init: RequestInit = {
    method,
    credentials: "include",
  };
  if (input) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(input);
  }
  const response = await fetch(getApiBaseUrl() + "/api/" + path, init);
  const { data, error } = await decodeJsonResponse(response, schema);
  if (!response.ok || Option.isNone(data)) {
    throw new Error(error ?? "Couldn’t complete the request. Try again.");
  }
  return data.value;
}

export function checkServerConnections(
  server: DashboardServer,
  wake: boolean,
  revoke?: ConnectionTarget,
  revokeAll?: { readonly expireSetup?: boolean },
): Promise<{
  connections: ServerConnections | null;
  recentActivity?: EdgeConnectionEvent[];
}> {
  const body: ServerConnectionsBody = { serverId: server.id, wake };
  if (revoke) body.revoke = revoke;
  if (revokeAll) body.revokeAll = revokeAll;
  return workspaceRequest(
    "servers/" + encodeURIComponent(server.handle) + "/connections",
    "POST",
    ServerConnectionsResponseSchema,
    body,
  );
}

export function listAgentKeys(slug: string): Promise<{ keys: AgentKey[] }> {
  return workspaceRequest(
    "teams/" + encodeURIComponent(slug) + "/keys",
    "GET",
    AgentKeysResponseSchema,
  );
}
export function issueAgentKey(
  slug: string,
  input: { name: string; days: number; scopes: AgentScope[] },
): Promise<{ token: string }> {
  return workspaceRequest(
    "teams/" + encodeURIComponent(slug) + "/keys",
    "POST",
    IssueAgentKeyResponseSchema,
    input,
  );
}
export function revokeAgentKey(slug: string, id: string): Promise<{ ok: boolean }> {
  return workspaceRequest(
    "teams/" + encodeURIComponent(slug) + "/keys/" + encodeURIComponent(id),
    "DELETE",
    OkResponseSchema,
  );
}
export type SharedKeyState = { version: number; names: string[]; total: number; pending: string[] };
export type SharedKeyChange = (
  | { action: "save"; name: string; value: string }
  | { action: "remove"; name: string }
  | { action: "retry" }
) & { version: number };
export function sharedKeys(slug: string, change?: SharedKeyChange): Promise<SharedKeyState> {
  return workspaceRequest(
    "teams/" + encodeURIComponent(slug) + "/credentials",
    change ? "POST" : "GET",
    SharedKeyStateSchema,
    change,
  );
}

export function fetchOperatorOverview(): Promise<OperatorOverviewPayload> {
  return workspaceRequest("operator/overview", "GET", OperatorOverviewPayloadSchema);
}

export function fetchOperatorActivity(): Promise<OperatorActivity> {
  return workspaceRequest("operator/activity", "GET", OperatorActivitySchema);
}

export function checkOperatorConnections(
  handle: string,
  serverId: string,
  wake: boolean,
  revoke?: ConnectionTarget,
): Promise<{
  readonly connections: ServerConnections | null;
  readonly recentActivity?: readonly OperatorEdgeActivityItem[];
}> {
  const body: OperatorConnectionsBody = { serverId, wake };
  if (revoke) body.revoke = revoke;
  return workspaceRequest(
    "operator/instances/" + encodeURIComponent(handle) + "/connections",
    "POST",
    OperatorConnectionsResponseSchema,
    body,
  );
}

export function runOperatorInstanceAction(
  handle: string,
  serverId: string,
  action: OperatorInstanceAction,
): Promise<{
  readonly ok: boolean;
  readonly action: OperatorInstanceAction;
  readonly status?: string;
  readonly routeStatus?: "active" | "suspended";
  readonly t3Version?: string | null;
  readonly latencyMs: number;
  readonly message: string;
}> {
  return workspaceRequest(
    "operator/instances/" + encodeURIComponent(handle) + "/action",
    "POST",
    OperatorInstanceActionResponseSchema,
    { serverId, action },
  );
}

export function fetchOperatorInstanceEvents(
  handle: string,
): Promise<{ readonly events: readonly OperatorHealthEvent[] }> {
  return workspaceRequest(
    "operator/instances/" + encodeURIComponent(handle) + "/events",
    "GET",
    OperatorInstanceEventsResponseSchema,
  );
}
