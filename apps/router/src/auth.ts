import type * as cf from "@cloudflare/workers-types";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { serverReadyEmail, teamInviteEmail } from "./emails.tsx";

const CloudflareSendResult = Schema.Struct({ messageId: Schema.String });
const ResendSendResult = Schema.Struct({ id: Schema.String });

export const SESSION_COOKIE_NAME = "turbostart_session";
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
export function sessionCookieName(stage?: string, secure = true): string {
  const name = secure ? `__Host-${SESSION_COOKIE_NAME}` : SESSION_COOKIE_NAME;
  if (!stage || stage === "prod" || stage === "production") {
    return name;
  }
  const safe = stage
    .toLowerCase()
    .replaceAll(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return safe ? `${name}_${safe}` : name;
}

export function resolveAppHost(baseDomain: string, stage?: string): string {
  if (stage === "staging" || stage === "canary") {
    return `canary.${baseDomain}`;
  }
  return baseDomain;
}

interface AccountRow {
  readonly id: string;
  readonly email: string;
  readonly can_use_reserved_handles: number;
}

export interface AuthenticatedAccount {
  readonly id: string;
  readonly email: string;
  readonly canUseReservedHandles?: boolean;
  readonly reservedHandlesRequireSignIn?: boolean;
  readonly sessionId: string;
  readonly workosOrgId?: string;
  readonly workosUserId?: string;
  readonly workosMethod?: string;
  readonly workosSessionId?: string;
  readonly activeOrgIds?: ReadonlySet<string>;
  readonly agent?: {
    readonly id: string;
    readonly teamId: string;
    readonly scopes: readonly string[];
  };
}

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isPlatformOperator(
  account: AuthenticatedAccount | null | undefined,
  operatorEmails?: readonly string[],
): boolean {
  if (!account || account.agent || !account.workosSessionId) return false;
  if (!operatorEmails || operatorEmails.length === 0) return false;
  const email = normalizeEmail(account.email);
  return operatorEmails.some((allowed) => normalizeEmail(allowed) === email);
}

export function browserAccount(
  {
    id,
    email,
    canUseReservedHandles,
    reservedHandlesRequireSignIn,
  }: Pick<
    AuthenticatedAccount,
    "id" | "email" | "canUseReservedHandles" | "reservedHandlesRequireSignIn"
  >,
  platformOperator = false,
) {
  return {
    id,
    email,
    canUseReservedHandles: canUseReservedHandles || undefined,
    reservedHandlesRequireSignIn: reservedHandlesRequireSignIn || undefined,
    isPlatformOperator: platformOperator || undefined,
  };
}

export async function countSignupEvent(
  db: cf.D1Database,
  event: "visit" | "signup" | "verify" | "demo" | `auth:${"started" | "completed"}:Email`,
) {
  await db
    .prepare(`INSERT INTO signup_counts (day,event,total) VALUES(date('now'),?,1)
      ON CONFLICT(day,event) DO UPDATE SET total=total+1`)
    .bind(event)
    .run();
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function readSessionCookie(request: Request, stage?: string) {
  const parts = request.headers.get("cookie")?.split(";");
  if (!parts) return;
  // Legacy parent-domain and API cookies had the same name. The request
  // doesn't tell us their scope, so never pick a winner based on header order.
  for (const name of [sessionCookieName(stage), sessionCookieName(stage, false)]) {
    const matches = parts.filter((part) => part.split("=", 1)[0]?.trim() === name);
    if (!matches.length) continue;
    const match = matches[0]!;
    const eq = match.indexOf("=");
    if (matches.length !== 1 || eq < 0) return;
    try {
      const value = decodeURIComponent(match.slice(eq + 1).trim());
      return value ? { name, value } : undefined;
    } catch {
      return;
    }
  }
}

export function resolveCookieDomain(request: Request, baseDomain: string): string | undefined {
  const host = new URL(request.url).hostname.toLowerCase();
  const normalizedBase = baseDomain.toLowerCase();
  if (host === normalizedBase || host.endsWith(`.${normalizedBase}`)) {
    return `.${normalizedBase}`;
  }
  return undefined;
}

export function buildSessionCookie(
  request: Request,
  token: string | null,
  baseDomain: string,
  stage?: string,
  legacy = false,
): string {
  const url = new URL(request.url);
  const secure = url.protocol === "https:";
  const domain = resolveCookieDomain(request, baseDomain);
  const cookieName = sessionCookieName(stage, secure && !legacy);
  const parts = [
    `${cookieName}=${encodeURIComponent(token ?? "")}`,
    "Path=/",
    "HttpOnly",
    `Max-Age=${token ? SESSION_TTL_SECONDS : 0}`,
    // Keep dashboard credentials on the API host, away from customer workspaces.
    domain ? "SameSite=Lax" : secure ? "SameSite=None" : "SameSite=Lax",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function withSessionCookies(
  response: Response,
  request: Request,
  token: string | null,
  baseDomain: string,
  stage?: string,
): Response {
  response.headers.append("set-cookie", buildSessionCookie(request, token, baseDomain, stage));
  const clearLegacy = buildSessionCookie(request, null, baseDomain, stage, true);
  if (new URL(request.url).protocol === "https:")
    response.headers.append("set-cookie", clearLegacy);
  const domain = resolveCookieDomain(request, baseDomain);
  if (domain) response.headers.append("set-cookie", `${clearLegacy}; Domain=${domain}`);
  return response;
}

export async function ensureAccountForEmail(
  db: cf.D1Database,
  rawEmail: string,
): Promise<AccountRow> {
  const email = normalizeEmail(rawEmail);
  const find = db
    .prepare("SELECT id, email, can_use_reserved_handles FROM accounts WHERE email = ?")
    .bind(email);
  const existing = await find.first<AccountRow>();
  if (existing) return existing;

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await db
    .prepare(
      "INSERT OR IGNORE INTO accounts (id, email, created_at, updated_at) VALUES (?, ?, ?, ?)",
    )
    .bind(id, email, now, now)
    .run();
  const created = await find.first<AccountRow>();
  if (!created) throw new Error("Failed to create account");
  return created;
}

export async function createAccountSession(
  db: cf.D1Database,
  account: AccountRow,
  workos: { sessionId: string; userId: string; expiresAt: Date },
) {
  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresIso = new Date(
    Math.min(now.getTime() + SESSION_TTL_SECONDS * 1000, workos.expiresAt.getTime()),
  ).toISOString();

  await db
    .prepare(
      `INSERT INTO account_sessions (id, account_id, token_hash, expires_at, created_at, last_seen_at, workos_session_id, workos_user_id, workos_method)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      account.id,
      tokenHash,
      expiresIso,
      nowIso,
      nowIso,
      workos.sessionId,
      workos.userId,
      "MagicAuth",
    )
    .run();

  return {
    account: browserAccount({
      ...account,
      canUseReservedHandles: account.can_use_reserved_handles === 1,
    }),
    token,
  };
}

export async function resolveAuthenticatedAccount(
  request: Request,
  db: cf.D1Database,
  stage?: string,
): Promise<AuthenticatedAccount | null> {
  const cookieToken = readSessionCookie(request, stage)?.value;
  const authHeader = request.headers.get("authorization");
  const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;
  // An explicit agent credential must never inherit a browser cookie's privileges.
  if (bearerToken?.startsWith("ts_agent_")) {
    const key = await db
      .prepare(`SELECT k.id,k.org_id,k.scopes,k.account_id,a.email FROM agent_keys k
      JOIN accounts a ON a.id=k.account_id JOIN organizations o ON o.id=k.org_id AND lower(o.owner_email)=a.email
      WHERE k.token_hash=? AND k.revoked_at IS NULL AND k.expires_at>unixepoch()`)
      .bind(await sha256Hex(bearerToken))
      .first<{ id: string; org_id: string; account_id: string; email: string; scopes: string }>();
    if (!key) return null;
    await db
      .prepare(
        "UPDATE agent_keys SET last_used_at=unixepoch() WHERE id=? AND (last_used_at IS NULL OR last_used_at < unixepoch()-300)",
      )
      .bind(key.id)
      .run();
    return {
      id: key.account_id,
      email: key.email,
      sessionId: key.id,
      agent: { id: key.id, teamId: key.org_id, scopes: JSON.parse(key.scopes) },
    };
  }
  const rawToken = cookieToken || bearerToken;
  if (!rawToken) return null;

  const tokenHash = await sha256Hex(rawToken);
  const nowIso = new Date().toISOString();

  const row = await db
    .prepare(
      `SELECT s.id AS session_id, s.expires_at, s.workos_org_id,
              coalesce(s.workos_user_id,a.workos_user_id) AS workos_user_id,
              s.workos_method,s.workos_session_id, a.id, a.email, a.can_use_reserved_handles
       FROM account_sessions s
       JOIN accounts a ON a.id = s.account_id
       WHERE s.token_hash = ? AND (s.workos_session_id IS NULL OR a.workos_user_id=s.workos_user_id) AND (s.workos_org_id IS NULL OR EXISTS (
         SELECT 1 FROM organizations o JOIN members m ON m.org_id=o.id AND lower(m.email)=a.email
         WHERE o.workos_org_id=s.workos_org_id AND s.workos_user_id=m.workos_user_id
           AND unixepoch(s.created_at)+o.login_hours*3600>unixepoch()
       ))`,
    )
    .bind(tokenHash)
    .first<
      AccountRow & {
        readonly session_id: string;
        readonly workos_org_id: string | null;
        readonly workos_user_id: string | null;
        readonly workos_method: string | null;
        readonly workos_session_id: string | null;
        readonly expires_at: string;
      }
    >();

  if (!row || row.expires_at <= nowIso) {
    return null;
  }

  return {
    id: row.id,
    email: row.email,
    canUseReservedHandles: !!row.workos_session_id && row.can_use_reserved_handles === 1,
    reservedHandlesRequireSignIn: !row.workos_session_id && row.can_use_reserved_handles === 1,
    sessionId: row.session_id,
    workosOrgId: row.workos_org_id ?? undefined,
    workosUserId: row.workos_user_id ?? undefined,
    workosMethod: row.workos_method ?? undefined,
    workosSessionId: row.workos_session_id ?? undefined,
  };
}

export async function revokeAccountSession(request: Request, db: cf.D1Database, stage?: string) {
  const rawToken = readSessionCookie(request, stage)?.value;
  if (!rawToken) return;
  const row = await db
    .prepare("DELETE FROM account_sessions WHERE token_hash = ? RETURNING workos_session_id")
    .bind(await sha256Hex(rawToken))
    .first<{ workos_session_id: string | null }>();
  return row?.workos_session_id;
}

export interface EmailTransport {
  readonly sendEmailBinding?: cf.SendEmail;
  readonly sendingDomain?: string;
  readonly resendApiKey?: string;
}

export interface EmailDeliveryResult {
  readonly provider: "cloudflare" | "resend";
  readonly messageId?: string;
}

export function isEmailTransportConfigured(transport: EmailTransport): boolean {
  return Boolean(
    (transport.sendEmailBinding && transport.sendingDomain) || transport.resendApiKey?.trim(),
  );
}

export async function deliverEmail(
  transport: EmailTransport,
  input: {
    readonly fromLocal: string;
    readonly baseDomain: string;
    readonly toEmail: string;
    readonly subject: string;
    readonly text: string;
    readonly html: string;
  },
): Promise<EmailDeliveryResult> {
  if (transport.sendEmailBinding && transport.sendingDomain) {
    const rawResult = await transport.sendEmailBinding.send({
      from: {
        name: "TurboStart",
        email: `${input.fromLocal}@${transport.sendingDomain}`,
      },
      to: input.toEmail,
      subject: input.subject,
      text: input.text,
      html: input.html,
    });
    const parsed = Schema.decodeUnknownOption(CloudflareSendResult)(rawResult);
    return {
      provider: "cloudflare",
      messageId: Option.isSome(parsed) ? parsed.value.messageId : undefined,
    };
  }

  if (!transport.resendApiKey?.trim()) {
    throw new Error("Email delivery is not configured.");
  }

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      authorization: `Bearer ${transport.resendApiKey.trim()}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      from: `TurboStart <${input.fromLocal}@${input.baseDomain}>`,
      to: [input.toEmail],
      subject: input.subject,
      text: input.text,
      html: input.html,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Email delivery failed (${res.status}): ${body.slice(0, 200)}`);
  }
  const parsed = Schema.decodeUnknownOption(ResendSendResult)(await res.json().catch(() => ({})));
  return {
    provider: "resend",
    messageId: Option.isSome(parsed) ? parsed.value.id : undefined,
  };
}

export function buildServerConnectUrl(input: {
  readonly appHost: string;
  readonly handle: string;
  readonly recipientEmail?: string;
}): string {
  const params = new URLSearchParams({ connect: input.handle });
  if (input.recipientEmail) {
    params.set("email", normalizeEmail(input.recipientEmail));
  }
  return `https://${input.appHost}/dashboard?${params.toString()}`;
}

export function buildTeammateShareMessage(input: {
  readonly teamName: string;
  readonly publicUrl: string;
  readonly connectUrl: string;
  readonly appHost: string;
}): string {
  return [
    `Your private T3 Code server for ${input.teamName} is ready:`,
    `Server: ${input.publicUrl}`,
    `Open & pair: ${input.connectUrl}`,
    "Steps:",
    "1. Open the link above and sign in with your email code.",
    "2. Open in a browser, scan the QR code in T3 Code, or copy the pairing link and paste it into Address under Add environment.",
    `3. Manage or restart your server anytime at https://${input.appHost}/dashboard`,
  ].join("\n");
}

/**
 * Emails link to `/dashboard?connect=<handle>` instead of a raw one-time `/pair#token=...` URL.
 * Corporate email scanners (Safe Links, Proofpoint, Mimecast) pre-fetch emailed URLs in headless
 * browsers, which would otherwise redeem and invalidate one-time pairing tokens before the user clicks.
 */
export async function sendServerReadyEmail(input: {
  readonly transport: EmailTransport;
  readonly toEmail: string;
  readonly invitedByEmail?: string;
  readonly teamName: string;
  readonly handle: string;
  readonly publicUrl: string;
  readonly baseDomain: string;
  readonly appHost?: string;
}): Promise<EmailDeliveryResult> {
  const appHost = input.appHost ?? input.baseDomain;
  const ownServer = input.invitedByEmail === undefined;
  const connectUrl = buildServerConnectUrl({
    appHost,
    handle: input.handle,
    recipientEmail: ownServer ? undefined : input.toEmail,
  });
  const text = ownServer
    ? [
        `Your private T3 Code server at ${input.publicUrl} is ready.`,
        "",
        `Open your workspace or pair your phone at ${connectUrl}`,
        "Sign in with your email, then connect your own Claude, Codex, or Gemini account.",
        "",
        `Manage your subscription in Billing at https://${appHost}/dashboard`,
      ].join("\n")
    : buildTeammateShareMessage({
        teamName: input.teamName,
        publicUrl: input.publicUrl,
        connectUrl,
        appHost,
      });

  return deliverEmail(input.transport, {
    fromLocal: "onboarding",
    baseDomain: input.baseDomain,
    toEmail: input.toEmail,
    subject: `Your TurboStart server (${input.handle}.${input.baseDomain}) is ready`,
    text,
    html: await serverReadyEmail(input, connectUrl),
  });
}

export function buildTeamInviteMessage(input: {
  readonly teamName: string;
  readonly membersCanProvision: boolean;
  readonly appHost: string;
  readonly recipientEmail?: string;
}): string {
  const loginUrl = input.recipientEmail
    ? `https://${input.appHost}/login?email=${encodeURIComponent(normalizeEmail(input.recipientEmail))}`
    : `https://${input.appHost}/login`;
  return [
    `You've been added to the ${input.teamName} team on TurboStart.`,
    input.membersCanProvision
      ? "Sign in with your email to access team servers or spin up your own T3 Code server anytime:"
      : "Sign in with your email to access T3 Code servers assigned to you:",
    loginUrl,
  ].join("\n");
}

export async function sendTeamMemberInviteEmail(input: {
  readonly transport: EmailTransport;
  readonly toEmail: string;
  readonly invitedByEmail: string;
  readonly teamName: string;
  readonly membersCanProvision: boolean;
  readonly baseDomain: string;
  readonly appHost?: string;
}): Promise<EmailDeliveryResult> {
  const appHost = input.appHost ?? input.baseDomain;
  const loginUrl = `https://${appHost}/login?email=${encodeURIComponent(normalizeEmail(input.toEmail))}`;
  const text = buildTeamInviteMessage({
    teamName: input.teamName,
    membersCanProvision: input.membersCanProvision,
    appHost,
    recipientEmail: input.toEmail,
  });

  return deliverEmail(input.transport, {
    fromLocal: "onboarding",
    baseDomain: input.baseDomain,
    toEmail: input.toEmail,
    subject: `${input.invitedByEmail} added you to ${input.teamName} on TurboStart`,
    text,
    html: await teamInviteEmail(input, loginUrl),
  });
}
