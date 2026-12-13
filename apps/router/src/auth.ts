import type * as cf from "@cloudflare/workers-types";
import type { SocialProvider } from "@turbostart/core";
import { escapeHtml } from "./routing.ts";

export const SESSION_COOKIE_NAME = "turbostart_session";
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const LOGIN_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_CODE_ATTEMPTS = 5;

export function sessionCookieName(stage?: string): string {
  if (!stage || stage === "prod" || stage === "production") {
    return SESSION_COOKIE_NAME;
  }
  const safe = stage
    .toLowerCase()
    .replaceAll(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return safe ? `${SESSION_COOKIE_NAME}_${safe}` : SESSION_COOKIE_NAME;
}

export function resolveAppHost(baseDomain: string, stage?: string): string {
  if (stage === "staging" || stage === "canary") {
    return `canary.${baseDomain}`;
  }
  return baseDomain;
}

export interface AuthenticatedAccount {
  readonly id: string;
  readonly email: string;
  readonly sessionId: string;
  readonly workosOrgId?: string;
  readonly workosUserId?: string;
  readonly workosMethod?: string;
  readonly agent?: {
    readonly id: string;
    readonly teamId: string;
    readonly scopes: readonly string[];
  };
}

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export async function countSignupEvent(
  db: cf.D1Database,
  event:
    | "visit"
    | "signup"
    | "verify"
    | "demo"
    | `auth:${"started" | "completed"}:${SocialProvider | "Email"}`,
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

export function generateSixDigitCode(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String((buf[0] ?? 0) % 1_000_000).padStart(6, "0");
}

export function parseCookieHeader(cookieHeader: string | null): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        continue;
      }
    }
  }
  return result;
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
  token: string,
  baseDomain: string,
  stage?: string,
): string {
  const url = new URL(request.url);
  const secure = url.protocol === "https:";
  const domain = resolveCookieDomain(request, baseDomain);
  const cookieName = sessionCookieName(stage);
  const parts = [
    `${cookieName}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    `Max-Age=${SESSION_TTL_SECONDS}`,
    // Keep dashboard credentials on the API host, away from customer workspaces.
    domain ? "SameSite=Lax" : secure ? "SameSite=None" : "SameSite=Lax",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearSessionCookie(
  request: Request,
  baseDomain: string,
  stage?: string,
): string {
  const url = new URL(request.url);
  const secure = url.protocol === "https:";
  const domain = resolveCookieDomain(request, baseDomain);
  const cookieName = sessionCookieName(stage);
  const parts = [
    `${cookieName}=`,
    "Path=/",
    "HttpOnly",
    "Max-Age=0",
    domain ? "SameSite=Lax" : secure ? "SameSite=None" : "SameSite=Lax",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export async function ensureAccountForEmail(
  db: cf.D1Database,
  rawEmail: string,
): Promise<{ readonly id: string; readonly email: string }> {
  const email = normalizeEmail(rawEmail);
  const existing = await db
    .prepare("SELECT id, email FROM accounts WHERE email = ?")
    .bind(email)
    .first<{ readonly id: string; readonly email: string }>();
  if (existing) return existing;

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await db
    .prepare(
      "INSERT OR IGNORE INTO accounts (id, email, created_at, updated_at) VALUES (?, ?, ?, ?)",
    )
    .bind(id, email, now, now)
    .run();
  const created = await db
    .prepare("SELECT id, email FROM accounts WHERE email = ?")
    .bind(email)
    .first<{ readonly id: string; readonly email: string }>();
  if (!created) throw new Error("Failed to create account");
  return created;
}

export async function createAccountSession(
  db: cf.D1Database,
  rawEmail: string,
  workos?: { orgId: string; userId: string; method: string; hours: number },
): Promise<{
  readonly account: { readonly id: string; readonly email: string };
  readonly token: string;
}> {
  const account = await ensureAccountForEmail(db, rawEmail);
  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresIso = new Date(
    now.getTime() + (workos ? workos.hours * 3600 : SESSION_TTL_SECONDS) * 1000,
  ).toISOString();

  await db
    .prepare(
      `INSERT INTO account_sessions (id, account_id, token_hash, expires_at, created_at, last_seen_at, workos_org_id, workos_user_id, workos_method)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      crypto.randomUUID(),
      account.id,
      tokenHash,
      expiresIso,
      nowIso,
      nowIso,
      workos?.orgId ?? null,
      workos?.userId ?? null,
      workos?.method ?? null,
    )
    .run();

  return { account, token };
}

export async function resolveAuthenticatedAccount(
  request: Request,
  db: cf.D1Database,
  stage?: string,
): Promise<AuthenticatedAccount | null> {
  const cookies = parseCookieHeader(request.headers.get("cookie"));
  const cookieToken = cookies[sessionCookieName(stage)];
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
      `SELECT s.id AS session_id, s.expires_at, s.workos_org_id,s.workos_user_id,s.workos_method, a.id AS account_id, a.email
       FROM account_sessions s
       JOIN accounts a ON a.id = s.account_id
       WHERE s.token_hash = ? AND (s.workos_org_id IS NULL OR EXISTS (
         SELECT 1 FROM organizations o JOIN members m ON m.org_id=o.id AND lower(m.email)=a.email
         WHERE o.workos_org_id=s.workos_org_id AND s.workos_user_id=m.workos_user_id
           AND unixepoch(s.created_at)+o.login_hours*3600>unixepoch()
       ))`,
    )
    .bind(tokenHash)
    .first<{
      readonly session_id: string;
      readonly workos_org_id: string | null;
      readonly workos_user_id: string | null;
      readonly workos_method: string | null;
      readonly expires_at: string;
      readonly account_id: string;
      readonly email: string;
    }>();

  if (!row || row.expires_at <= nowIso) {
    return null;
  }

  return {
    id: row.account_id,
    email: row.email,
    sessionId: row.session_id,
    workosOrgId: row.workos_org_id ?? undefined,
    workosUserId: row.workos_user_id ?? undefined,
    workosMethod: row.workos_method ?? undefined,
  };
}

export async function revokeAccountSession(
  request: Request,
  db: cf.D1Database,
  stage?: string,
): Promise<void> {
  const cookies = parseCookieHeader(request.headers.get("cookie"));
  const rawToken = cookies[sessionCookieName(stage)];
  if (!rawToken) return;
  const tokenHash = await sha256Hex(rawToken);
  await db.prepare("DELETE FROM account_sessions WHERE token_hash = ?").bind(tokenHash).run();
}

export async function createLoginCodeRecord(
  db: cf.D1Database,
  rawEmail: string,
): Promise<{ readonly email: string; readonly code: string; readonly expiresAt: string }> {
  const email = normalizeEmail(rawEmail);
  const code = generateSixDigitCode();
  const codeHash = await sha256Hex(`${email}:${code}`);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + LOGIN_CODE_TTL_MS).toISOString();

  await db
    .prepare(
      `INSERT INTO login_codes (id, email, code_hash, attempts, expires_at, created_at)
       VALUES (?, ?, ?, 0, ?, ?)`,
    )
    .bind(crypto.randomUUID(), email, codeHash, expiresAt, now.toISOString())
    .run();

  return { email, code, expiresAt };
}

export async function verifyLoginCode(
  db: cf.D1Database,
  rawEmail: string,
  rawCode: string,
): Promise<
  | {
      readonly ok: true;
      readonly account: { readonly id: string; readonly email: string };
      readonly token: string;
    }
  | { readonly ok: false; readonly reason: string }
> {
  const email = normalizeEmail(rawEmail);
  const code = rawCode.replace(/\s+/g, "").trim();
  if (!/^\d{6}$/.test(code)) {
    return { ok: false, reason: "Enter the 6-digit code from your email." };
  }

  const nowIso = new Date().toISOString();
  const latest = await db
    .prepare(
      `SELECT id, code_hash, attempts, expires_at, used_at
       FROM login_codes
       WHERE email = ? AND used_at IS NULL
       ORDER BY created_at DESC
       LIMIT 1`,
    )
    .bind(email)
    .first<{
      readonly id: string;
      readonly code_hash: string;
      readonly attempts: number;
      readonly expires_at: string;
      readonly used_at: string | null;
    }>();

  if (!latest || latest.expires_at <= nowIso) {
    return { ok: false, reason: "That code expired. Request a fresh one." };
  }
  if (latest.attempts >= MAX_CODE_ATTEMPTS) {
    return { ok: false, reason: "Too many attempts. Request a new sign-in code." };
  }

  const candidateHash = await sha256Hex(`${email}:${code}`);
  if (candidateHash !== latest.code_hash) {
    await db
      .prepare("UPDATE login_codes SET attempts = attempts + 1 WHERE id = ?")
      .bind(latest.id)
      .run();
    return { ok: false, reason: "Incorrect sign-in code. Try again." };
  }

  await db.prepare("UPDATE login_codes SET used_at = ? WHERE id = ?").bind(nowIso, latest.id).run();

  const { account, token } = await createAccountSession(db, email);
  return { ok: true, account, token };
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

async function deliverEmail(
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
    const rawResult = (await transport.sendEmailBinding.send({
      from: {
        name: "turbostart",
        email: `${input.fromLocal}@${transport.sendingDomain}`,
      },
      to: input.toEmail,
      subject: input.subject,
      text: input.text,
      html: input.html,
    })) as { readonly messageId?: string } | void;
    return {
      provider: "cloudflare",
      messageId:
        rawResult && typeof rawResult === "object" && typeof rawResult.messageId === "string"
          ? rawResult.messageId
          : undefined,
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
      from: `turbostart <${input.fromLocal}@${input.baseDomain}>`,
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
  const data = (await res.json().catch(() => ({}))) as { readonly id?: string };
  return {
    provider: "resend",
    messageId: typeof data.id === "string" ? data.id : undefined,
  };
}

export async function sendLoginCodeEmail(input: {
  readonly transport: EmailTransport;
  readonly toEmail: string;
  readonly code: string;
  readonly baseDomain: string;
}): Promise<EmailDeliveryResult> {
  return deliverEmail(input.transport, {
    fromLocal: "login",
    baseDomain: input.baseDomain,
    toEmail: input.toEmail,
    subject: `Your turbostart sign-in code: ${input.code}`,
    text: [
      `Your turbostart sign-in code is: ${input.code}`,
      "",
      "It expires in 10 minutes. If you did not request this code, you can safely ignore this email.",
    ].join("\n"),
    html: `<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;max-width:420px;margin:0 auto;padding:24px;color:#111;">
  <p style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;color:#666;margin:0 0 16px;">turbostart</p>
  <p style="font-size:15px;line-height:1.5;margin:0 0 16px;">Enter this code to sign in to your turbostart dashboard:</p>
  <p style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:28px;font-weight:600;letter-spacing:0.18em;background:#f4f4f2;padding:14px 18px;border-radius:6px;text-align:center;margin:0 0 16px;">${input.code}</p>
  <p style="font-size:13px;color:#666;margin:0;">This code expires in 10 minutes.</p>
</div>`,
  });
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
    subject: `Your T3 Code server (${input.handle}.${input.baseDomain}) is ready`,
    text,
    html: `<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#111;">
  <p style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;color:#666;margin:0 0 16px;">turbostart</p>
  <h2 style="font-size:20px;line-height:1.25;margin:0 0 12px;">Your private T3 Code server is ready.</h2>
  <p style="font-size:14px;line-height:1.55;color:#444;margin:0 0 18px;">
    ${
      ownServer
        ? `Your address is <strong>${escapeHtml(input.publicUrl)}</strong>. You can manage your subscription in Billing on the dashboard.`
        : `<strong>${escapeHtml(input.invitedByEmail)}</strong> assigned <code>${escapeHtml(input.publicUrl)}</code> to you in <strong>${escapeHtml(input.teamName)}</strong>.`
    }
  </p>
  <p style="margin:0 0 20px;">
    <a href="${connectUrl}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font-size:14px;font-weight:500;padding:11px 18px;border-radius:6px;">Open &amp; pair server</a>
  </p>
  <ol style="font-size:13px;line-height:1.65;color:#444;padding-left:18px;margin:0 0 18px;">
    <li>Sign in with your email address (${escapeHtml(input.toEmail)}).</li>
    <li>Open in a browser or copy the pairing link. In T3 Code, paste it into <strong>Address</strong> under <strong>Add environment</strong>.</li>
    <li>Sign in with your own Claude, Codex, or Gemini account inside T3 Code.</li>
  </ol>
  <p style="font-size:12px;color:#777;margin:0;">This link stays valid anytime you need to pair a new browser or device.</p>
</div>`,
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
    `You've been added to the ${input.teamName} team on turbostart.`,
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
    subject: `${input.invitedByEmail} added you to ${input.teamName} on turbostart`,
    text,
    html: `<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#111;">
  <p style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;color:#666;margin:0 0 16px;">turbostart</p>
  <h2 style="font-size:20px;line-height:1.25;margin:0 0 12px;">You're on the ${input.teamName} team.</h2>
  <p style="font-size:14px;line-height:1.55;color:#444;margin:0 0 18px;">
    <strong>${input.invitedByEmail}</strong> added you to <strong>${input.teamName}</strong>. ${
      input.membersCanProvision
        ? "You can sign in now to spin up your own private T3 Code server under the team."
        : "Sign in anytime to access the T3 Code servers assigned to you."
    }
  </p>
  <p style="margin:0 0 18px;">
    <a href="${loginUrl}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font-size:14px;font-weight:500;padding:11px 18px;border-radius:6px;">Sign in to dashboard</a>
  </p>
</div>`,
  });
}
