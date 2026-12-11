import type * as cf from "@cloudflare/workers-types";

export const SESSION_COOKIE_NAME = "turbostart_session";
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
const LOGIN_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_CODE_ATTEMPTS = 5;

export interface AuthenticatedAccount {
  readonly id: string;
  readonly email: string;
  readonly sessionId: string;
}

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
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
    if (key) result[key] = decodeURIComponent(val);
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

export function buildSessionCookie(request: Request, token: string, baseDomain: string): string {
  const url = new URL(request.url);
  const secure = url.protocol === "https:";
  const domain = resolveCookieDomain(request, baseDomain);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    `Max-Age=${SESSION_TTL_SECONDS}`,
    // Cross-subdomain prod uses SameSite=Lax with Domain=.turbostart.dev;
    // staging workers.dev origins are cross-site so SameSite=None; Secure is required there.
    domain ? "SameSite=Lax" : secure ? "SameSite=None" : "SameSite=Lax",
  ];
  if (domain) parts.push(`Domain=${domain}`);
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildClearSessionCookie(request: Request, baseDomain: string): string {
  const url = new URL(request.url);
  const secure = url.protocol === "https:";
  const domain = resolveCookieDomain(request, baseDomain);
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "Max-Age=0",
    domain ? "SameSite=Lax" : secure ? "SameSite=None" : "SameSite=Lax",
  ];
  if (domain) parts.push(`Domain=${domain}`);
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
): Promise<{
  readonly account: { readonly id: string; readonly email: string };
  readonly token: string;
}> {
  const account = await ensureAccountForEmail(db, rawEmail);
  const token = randomHex(32);
  const tokenHash = await sha256Hex(token);
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000).toISOString();

  await db
    .prepare(
      `INSERT INTO account_sessions (id, account_id, token_hash, expires_at, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(crypto.randomUUID(), account.id, tokenHash, expiresIso, nowIso, nowIso)
    .run();

  return { account, token };
}

export async function resolveAuthenticatedAccount(
  request: Request,
  db: cf.D1Database,
): Promise<AuthenticatedAccount | null> {
  const cookies = parseCookieHeader(request.headers.get("cookie"));
  const cookieToken = cookies[SESSION_COOKIE_NAME];
  const authHeader = request.headers.get("authorization");
  const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;
  const rawToken = cookieToken || bearerToken;
  if (!rawToken) return null;

  const tokenHash = await sha256Hex(rawToken);
  const nowIso = new Date().toISOString();

  const row = await db
    .prepare(
      `SELECT s.id AS session_id, s.expires_at, a.id AS account_id, a.email
       FROM account_sessions s
       JOIN accounts a ON a.id = s.account_id
       WHERE s.token_hash = ?`,
    )
    .bind(tokenHash)
    .first<{
      readonly session_id: string;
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
  };
}

export async function revokeAccountSession(request: Request, db: cf.D1Database): Promise<void> {
  const cookies = parseCookieHeader(request.headers.get("cookie"));
  const rawToken = cookies[SESSION_COOKIE_NAME];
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
): Promise<void> {
  if (transport.sendEmailBinding && transport.sendingDomain) {
    await transport.sendEmailBinding.send({
      from: {
        name: "turbostart",
        email: `${input.fromLocal}@${transport.sendingDomain}`,
      },
      to: input.toEmail,
      subject: input.subject,
      text: input.text,
      html: input.html,
    });
    return;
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
}

export async function sendLoginCodeEmail(input: {
  readonly transport: EmailTransport;
  readonly toEmail: string;
  readonly code: string;
  readonly baseDomain: string;
}): Promise<void> {
  await deliverEmail(input.transport, {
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
  <p style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:28px;font-weight:600;letter-spacing:0.18em;background:#f4f4f2;padding:14px 18px;border-radius:10px;text-align:center;margin:0 0 16px;">${input.code}</p>
  <p style="font-size:13px;color:#666;margin:0;">This code expires in 10 minutes.</p>
</div>`,
  });
}

export function buildTeammateShareMessage(input: {
  readonly teamName: string;
  readonly publicUrl: string;
  readonly pairUrl?: string;
  readonly setupUrl?: string;
  readonly baseDomain: string;
}): string {
  const lines = [
    `Your private T3 Code server for ${input.teamName} is ready:`,
    `Server: ${input.publicUrl}`,
  ];
  if (input.pairUrl) {
    lines.push(`1-click web pair (30 min): ${input.pairUrl}`);
  } else if (input.setupUrl) {
    lines.push(`Setup & QR code: ${input.setupUrl}`);
  }
  lines.push(
    "Steps:",
    "1. Open the link above in your browser or install the official T3 Code mobile app.",
    "2. Pair your device and sign in with your Claude, Codex, or Gemini account.",
    `3. Manage your server anytime at https://${input.baseDomain}/login`,
  );
  return lines.join("\n");
}

export async function sendTeammateOnboardingEmail(input: {
  readonly transport: EmailTransport;
  readonly toEmail: string;
  readonly invitedByEmail: string;
  readonly teamName: string;
  readonly handle: string;
  readonly publicUrl: string;
  readonly pairUrl?: string;
  readonly setupUrl?: string;
  readonly baseDomain: string;
}): Promise<void> {
  const primaryLink = input.pairUrl ?? input.setupUrl ?? input.publicUrl;
  const primaryLabel = input.pairUrl ? "Connect to T3 Code" : "Open server setup";
  const text = buildTeammateShareMessage({
    teamName: input.teamName,
    publicUrl: input.publicUrl,
    pairUrl: input.pairUrl,
    setupUrl: input.setupUrl,
    baseDomain: input.baseDomain,
  });

  await deliverEmail(input.transport, {
    fromLocal: "onboarding",
    baseDomain: input.baseDomain,
    toEmail: input.toEmail,
    subject: `Your T3 Code server (${input.handle}.${input.baseDomain}) is ready`,
    text,
    html: `<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#111;">
  <p style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;color:#666;margin:0 0 16px;">turbostart</p>
  <h2 style="font-size:20px;line-height:1.25;margin:0 0 12px;">Your private T3 Code server is ready.</h2>
  <p style="font-size:14px;line-height:1.55;color:#444;margin:0 0 18px;">
    <strong>${input.invitedByEmail}</strong> provisioned <code>${input.publicUrl}</code> for you in <strong>${input.teamName}</strong>.
  </p>
  <p style="margin:0 0 20px;">
    <a href="${primaryLink}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font-size:14px;font-weight:500;padding:11px 18px;border-radius:9px;">${primaryLabel}</a>
  </p>
  <ol style="font-size:13px;line-height:1.65;color:#444;padding-left:18px;margin:0 0 18px;">
    <li>Click the button above to pair your browser, or install the official T3 Code app on iOS / Android.</li>
    <li>Sign in with your own Claude, Codex, or Gemini account inside T3 Code.</li>
    <li>Sign in anytime at <a href="https://${input.baseDomain}/login" style="color:#111;">https://${input.baseDomain}/login</a> to mint fresh QR codes or restart your server.</li>
  </ol>
  <p style="font-size:12px;color:#777;margin:0;">Direct pairing links expire after 30 minutes. You can mint a new one anytime from your dashboard.</p>
</div>`,
  });
}

export function buildTeamInviteMessage(input: {
  readonly teamName: string;
  readonly membersCanProvision: boolean;
  readonly baseDomain: string;
}): string {
  const loginUrl = `https://${input.baseDomain}/login`;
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
}): Promise<void> {
  const loginUrl = `https://${input.baseDomain}/login`;
  const text = buildTeamInviteMessage({
    teamName: input.teamName,
    membersCanProvision: input.membersCanProvision,
    baseDomain: input.baseDomain,
  });

  await deliverEmail(input.transport, {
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
    <a href="${loginUrl}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font-size:14px;font-weight:500;padding:11px 18px;border-radius:9px;">Sign in to dashboard</a>
  </p>
</div>`,
  });
}
