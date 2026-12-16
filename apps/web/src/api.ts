import {
  type MachineTier,
  type TeamPolicy,
  type AgentScope,
  type ConnectionTarget,
  type EdgeConnectionEvent,
  type OperatorEdgeActivityItem,
  type OperatorHealthEvent,
  type OperatorInstanceAction,
  type OperatorOverviewPayload,
  type ServerConnections,
} from "@turbostart/core";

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

export function getApiBaseUrl(): string {
  const envUrl = (import.meta as { readonly env?: Record<string, string | undefined> }).env
    ?.VITE_API_URL;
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
    const parsed = JSON.parse(raw) as Partial<AccountInfo>;
    if (!parsed.id || !parsed.email) return null;
    return parsed as AccountInfo;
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
  if (!res.ok) {
    return { available: true, handle };
  }
  return (await res.json()) as {
    readonly available: boolean;
    readonly handle: string;
    readonly reason?: string;
  };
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
  const payload = (await res.json().catch(() => ({}))) as Partial<SignupResponse> & {
    readonly error?: string;
  };
  if (!res.ok) {
    throw new Error(payload.error ?? `Signup failed (${res.status}).`);
  }
  if (payload.mode !== "checkout" || !payload.checkoutUrl || !payload.onboardingId) {
    throw new Error("Couldn’t start checkout. Refresh and try again.");
  }
  return { mode: "checkout", checkoutUrl: payload.checkoutUrl, onboardingId: payload.onboardingId };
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
  const payload = (await res.json().catch(() => ({}))) as {
    readonly session?: OnboardingView;
    readonly error?: string;
  };
  if (!res.ok || !payload.session) {
    throw new Error(payload.error ?? `Could not load onboarding status (${res.status}).`);
  }
  return payload.session;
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
  const payload = (await res.json().catch(() => ({}))) as {
    readonly ok?: boolean;
    readonly message?: string;
    readonly latencyMs?: number;
    readonly session?: OnboardingView;
    readonly error?: string;
  };
  if (!res.ok || !payload.session) {
    throw new Error(payload.error ?? `Action failed (${res.status}).`);
  }
  return {
    ok: payload.ok ?? true,
    message: payload.message ?? "Done.",
    latencyMs: payload.latencyMs ?? 0,
    session: payload.session,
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
  const data = (await res.json()) as {
    readonly workosConfigured?: boolean;
    readonly workosSession?: boolean;
    readonly account: AccountInfo | null;
    readonly emailDeliveryConfigured: boolean;
  };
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
  const payload = (await res.json().catch(() => ({}))) as {
    readonly expiresAt?: string;
    readonly error?: string;
  };
  if (!res.ok) {
    throw new Error(payload.error ?? `Could not send sign-in code (${res.status}).`);
  }
  return { expiresAt: payload.expiresAt ?? "" };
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
  const payload = (await res.json().catch(() => ({}))) as {
    readonly account?: AccountInfo;
    readonly error?: string;
  };
  if (res.status === 401) {
    throw new InvalidEmailCodeError(
      payload.error ?? "Try again with the latest code in your email.",
    );
  }
  if (!res.ok || !payload.account) {
    throw new Error(payload.error ?? `Could not verify code (${res.status}).`);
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
    const payload = (await res.json().catch(() => ({}))) as Partial<DashboardPayload> & {
      readonly error?: string;
    };
    if (res.status === 401) {
      clearCachedDashboard();
      throw new Error("UNAUTHENTICATED");
    }
    if (!res.ok || !payload.account || !payload.teams) {
      throw new Error(payload.error ?? `Could not load dashboard (${res.status}).`);
    }
    const result = payload as DashboardPayload;
    return result;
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
  const res = await fetch(`${getApiBaseUrl()}/api/teams`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name,
      ...(options?.membersCanProvision !== undefined
        ? { membersCanProvision: options.membersCanProvision }
        : {}),
    }),
  });
  const payload = (await res.json().catch(() => ({}))) as {
    readonly team?: DashboardTeam;
    readonly error?: string;
  };
  if (!res.ok || !payload.team) {
    throw new Error(payload.error ?? `Could not create team (${res.status}).`);
  }
  return payload.team;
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
  const payload = (await res.json().catch(() => ({}))) as {
    readonly name?: string;
    readonly membersCanProvision?: boolean;
    readonly error?: string;
  };
  if (!res.ok) {
    throw new Error(payload.error ?? `Could not update team settings (${res.status}).`);
  }
  return {
    name: payload.name ?? "",
    membersCanProvision: Boolean(payload.membersCanProvision),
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
  const payload = (await res.json().catch(() => ({}))) as {
    readonly member?: DashboardMember;
    readonly emailed?: boolean;
    readonly messageId?: string;
    readonly emailError?: string;
    readonly shareText?: string;
    readonly error?: string;
  };
  if (!res.ok || !payload.member) {
    throw new Error(payload.error ?? `Could not add member (${res.status}).`);
  }
  return {
    member: payload.member,
    emailed: Boolean(payload.emailed),
    messageId: payload.messageId,
    emailError: payload.emailError,
    shareText: payload.shareText ?? "",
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
  const payload = (await res.json().catch(() => ({}))) as { readonly error?: string };
  if (!res.ok) {
    throw new Error(payload.error ?? `Could not update member role (${res.status}).`);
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
  const payload = (await res.json().catch(() => ({}))) as { readonly error?: string };
  if (!res.ok) {
    throw new Error(payload.error ?? `Could not remove member (${res.status}).`);
  }
}

export async function deleteTeam(teamSlug: string): Promise<void> {
  const res = await fetch(`${getApiBaseUrl()}/api/teams/${encodeURIComponent(teamSlug)}`, {
    method: "DELETE",
    credentials: "include",
  });
  const payload = (await res.json().catch(() => ({}))) as { readonly error?: string };
  if (!res.ok) {
    throw new Error(payload.error ?? `Could not delete team (${res.status}).`);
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
  const payload = (await res.json().catch(() => ({}))) as Partial<SignupResponse> & {
    readonly error?: string;
    readonly requiresVerification?: boolean;
  };
  if (res.status === 403 && payload.requiresVerification) return { mode: "verify" };
  if (!res.ok) {
    throw new Error(payload.error ?? `Could not start server (${res.status}).`);
  }
  return payload as SignupResponse;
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
  const payload = (await res.json().catch(() => ({}))) as {
    readonly count?: number;
    readonly handles?: ReadonlyArray<string>;
    readonly teamSlug?: string;
    readonly setup?: { readonly id: string; readonly token: string };
    readonly error?: string;
  };
  if (!res.ok) {
    throw new Error(payload.error ?? `Could not finalize checkout (${res.status}).`);
  }
  return {
    count: payload.count ?? 1,
    handles: payload.handles ?? [],
    teamSlug: payload.teamSlug ?? "",
    setup: payload.setup,
  };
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
  const res = await fetch(`${getApiBaseUrl()}/api/servers/${encodeURIComponent(handle)}/actions`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      action,
      serverId: extra?.serverId,
      targetVersion: extra?.targetVersion,
      ...(extra?.recipientEmail ? { recipientEmail: extra.recipientEmail } : {}),
      ...(extra?.transferOwnership ? { transferOwnership: true } : {}),
      ...(extra?.revokeExistingAccess ? { revokeExistingAccess: true } : {}),
    }),
  });
  const payload = (await res.json().catch(() => ({}))) as {
    readonly ok?: boolean;
    readonly message?: string;
    readonly latencyMs?: number;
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
    readonly error?: string;
  };
  if (!res.ok) {
    throw new Error(payload.error ?? `Action failed (${res.status}).`);
  }
  return {
    ok: payload.ok ?? true,
    message: payload.message ?? "Done.",
    latencyMs: payload.latencyMs ?? 0,
    status: payload.status,
    pairing: payload.pairing,
    invite: payload.invite,
    metrics: payload.metrics,
    t3Version: payload.t3Version,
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
  const payload = (await res.json().catch(() => ({}))) as {
    readonly ok?: boolean;
    readonly deleted?: boolean;
    readonly handle?: string;
    readonly remainingServers?: number;
    readonly proration?: StripeProrationSummary;
    readonly error?: string;
  };
  if (!res.ok || !payload.deleted) {
    throw new Error(payload.error ?? `Could not spin down server (${res.status}).`);
  }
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
  const payload = (await res.json().catch(() => ({}))) as {
    readonly url?: string;
    readonly error?: string;
  };
  if (!res.ok || !payload.url) {
    throw new Error(payload.error ?? `Could not open billing portal (${res.status}).`);
  }
  return payload.url;
}

export type AgentKey = {
  id: string;
  name: string;
  suffix: string;
  expiresAt: number;
  lastUsedAt: number | null;
  scopes: AgentScope[];
};

async function workspaceRequest<T>(path: string, method: string, input?: object): Promise<T> {
  const response = await fetch(getApiBaseUrl() + "/api/" + path, {
    method,
    credentials: "include",
    ...(input
      ? { headers: { "content-type": "application/json" }, body: JSON.stringify(input) }
      : {}),
  });
  const result = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!result || !response.ok)
    throw new Error(result?.error ?? "Couldn’t complete the request. Try again.");
  return result;
}

export function checkServerConnections(
  server: DashboardServer,
  wake: boolean,
  revoke?: ConnectionTarget,
  revokeAll?: { readonly expireSetup?: boolean },
) {
  return workspaceRequest<{
    connections: ServerConnections | null;
    recentActivity?: EdgeConnectionEvent[];
  }>("servers/" + encodeURIComponent(server.handle) + "/connections", "POST", {
    serverId: server.id,
    wake,
    ...(revoke ? { revoke } : {}),
    ...(revokeAll ? { revokeAll } : {}),
  });
}

export function listAgentKeys(slug: string) {
  return workspaceRequest<{ keys: AgentKey[] }>(
    "teams/" + encodeURIComponent(slug) + "/keys",
    "GET",
  );
}
export function issueAgentKey(
  slug: string,
  input: { name: string; days: number; scopes: AgentScope[] },
) {
  return workspaceRequest<{ token: string }>(
    "teams/" + encodeURIComponent(slug) + "/keys",
    "POST",
    input,
  );
}
export function revokeAgentKey(slug: string, id: string) {
  return workspaceRequest<{ ok: boolean }>(
    "teams/" + encodeURIComponent(slug) + "/keys/" + encodeURIComponent(id),
    "DELETE",
  );
}
export type SharedKeyState = { version: number; names: string[]; total: number; pending: string[] };
export type SharedKeyChange = (
  | { action: "save"; name: string; value: string }
  | { action: "remove"; name: string }
  | { action: "retry" }
) & { version: number };
export function sharedKeys(slug: string, change?: SharedKeyChange) {
  return workspaceRequest<SharedKeyState>(
    "teams/" + encodeURIComponent(slug) + "/credentials",
    change ? "POST" : "GET",
    change,
  );
}

export function fetchOperatorOverview() {
  return workspaceRequest<OperatorOverviewPayload>("operator/overview", "GET");
}

export function hardenOperatorOrigin(handle: string) {
  return workspaceRequest<{
    readonly ok: boolean;
    readonly handle: string;
    readonly spriteName: string;
    readonly hardened: boolean;
    readonly latencyMs: number;
  }>("operator/instances/" + encodeURIComponent(handle) + "/harden-origin", "POST");
}

export function checkOperatorConnections(
  handle: string,
  serverId: string,
  wake: boolean,
  revoke?: ConnectionTarget,
) {
  return workspaceRequest<{
    readonly connections: ServerConnections | null;
    readonly recentActivity?: readonly OperatorEdgeActivityItem[];
  }>("operator/instances/" + encodeURIComponent(handle) + "/connections", "POST", {
    serverId,
    wake,
    ...(revoke ? { revoke } : {}),
  });
}

export function runOperatorInstanceAction(
  handle: string,
  serverId: string,
  action: OperatorInstanceAction,
) {
  return workspaceRequest<{
    readonly ok: boolean;
    readonly action: OperatorInstanceAction;
    readonly status?: string;
    readonly routeStatus?: "active" | "suspended";
    readonly t3Version?: string | null;
    readonly latencyMs: number;
    readonly message: string;
  }>("operator/instances/" + encodeURIComponent(handle) + "/action", "POST", {
    serverId,
    action,
  });
}

export function fetchOperatorInstanceEvents(handle: string) {
  return workspaceRequest<{ readonly events: readonly OperatorHealthEvent[] }>(
    "operator/instances/" + encodeURIComponent(handle) + "/events",
    "GET",
  );
}
