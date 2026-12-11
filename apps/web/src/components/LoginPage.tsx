import { useState } from "react";
import { type AccountInfo, requestEmailLoginCode, verifyEmailLoginCode } from "../api.ts";

interface LoginPageProps {
  readonly emailDeliveryConfigured: boolean;
  readonly onAuthenticated: (account: AccountInfo) => void;
  readonly onBackHome: () => void;
}

export function LoginPage({
  emailDeliveryConfigured,
  onAuthenticated,
  onBackHome,
}: LoginPageProps) {
  const [step, setStep] = useState<"email" | "code">("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function handleRequestCode(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const trimmed = email.trim();
    if (!trimmed.includes("@") || !trimmed.includes(".")) {
      setError("Enter the email address you used for your servers.");
      return;
    }

    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await requestEmailLoginCode(trimmed);
      setStep("code");
      setNotice(`We sent a 6-digit code to ${trimmed}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send sign-in code.");
    } finally {
      setBusy(false);
    }
  }

  async function handleVerifyCode(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const trimmedEmail = email.trim();
    const cleanedCode = code.replace(/\s+/g, "");
    if (!trimmedEmail.includes("@") || !trimmedEmail.includes(".")) {
      setError("Enter a valid email address.");
      return;
    }
    if (!/^\d{6}$/.test(cleanedCode)) {
      setError("Enter the 6-digit sign-in code.");
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const account = await verifyEmailLoginCode(trimmedEmail, cleanedCode);
      onAuthenticated(account);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not verify code.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mx-auto max-w-[440px] pt-14 pb-16 sm:pt-20">
      <button
        type="button"
        onClick={onBackHome}
        className="btn-ghost cursor-pointer rounded-[8px] px-2.5 py-1.5 text-[14px]"
      >
        ← Back
      </button>

      <div className="surface-card mt-6 rounded-[16px] p-[6px]">
        <div className="rounded-[10px] bg-[var(--surface-elevated)] p-6">
          <h1 className="text-[22px] leading-[1.2] font-semibold tracking-[-0.02em] text-[var(--ink-primary)]">
            Sign in to turbostart
          </h1>
          <p className="mt-1.5 text-[14px] leading-[1.5] text-[var(--ink-secondary)]">
            {step === "email"
              ? "Passwordless sign-in. We email a one-time 6-digit code so you can reach all your servers and teams."
              : "Enter the 6-digit code to open your dashboard."}
          </p>

          {notice && (
            <p
              role="status"
              className="mt-4 rounded-[8px] bg-[var(--surface-recessed)] px-3 py-2.5 text-[13px]"
              style={{ color: "var(--signal)" }}
            >
              {notice}
            </p>
          )}

          {step === "email" ? (
            <form onSubmit={(e) => void handleRequestCode(e)} className="mt-5 space-y-4" noValidate>
              <div>
                <label
                  htmlFor="login-email"
                  className="block text-[13px] font-medium text-[var(--ink-primary)]"
                >
                  Email
                </label>
                <input
                  id="login-email"
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    if (error) setError(null);
                  }}
                  placeholder="you@domain.com"
                  className="field-input mt-1.5 w-full rounded-[10px] bg-[var(--surface-recessed)] px-3 py-2.5 text-base text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 pointer-fine:text-[14px]"
                />
              </div>

              {error && (
                <p
                  role="alert"
                  className="flex items-start gap-1.5 text-[13px] leading-[1.4]"
                  style={{ color: "var(--danger)" }}
                >
                  <span aria-hidden="true" className="font-semibold">
                    !
                  </span>
                  <span>{error}</span>
                </p>
              )}

              <button
                type="submit"
                disabled={busy}
                className="btn-primary w-full cursor-pointer rounded-[10px] px-4 py-2.5 text-[15px] disabled:opacity-60"
              >
                {busy ? "Sending code…" : "Send sign-in code"}
              </button>

              <div className="pt-1 text-center">
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setStep("code");
                  }}
                  className="cursor-pointer text-[13px] text-[var(--ink-muted)] underline decoration-[var(--border-strong)] underline-offset-4 hover:text-[var(--ink-primary)]"
                >
                  {emailDeliveryConfigured
                    ? "Already have a 6-digit code?"
                    : "Enter a 6-digit CLI sign-in code"}
                </button>
              </div>
            </form>
          ) : (
            <form onSubmit={(e) => void handleVerifyCode(e)} className="mt-5 space-y-4" noValidate>
              <div>
                <label
                  htmlFor="verify-email"
                  className="block text-[13px] font-medium text-[var(--ink-primary)]"
                >
                  Email
                </label>
                <input
                  id="verify-email"
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    if (error) setError(null);
                  }}
                  placeholder="you@domain.com"
                  className="field-input mt-1.5 w-full rounded-[10px] bg-[var(--surface-recessed)] px-3 py-2.5 text-base text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 pointer-fine:text-[14px]"
                />
              </div>

              <div>
                <label
                  htmlFor="login-code"
                  className="block text-[13px] font-medium text-[var(--ink-primary)]"
                >
                  6-digit code
                </label>
                <input
                  id="login-code"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={code}
                  onChange={(e) => {
                    setCode(e.target.value.replace(/[^0-9]/g, "").slice(0, 6));
                    if (error) setError(null);
                  }}
                  placeholder="123456"
                  className="field-input mt-1.5 w-full rounded-[10px] bg-[var(--surface-recessed)] px-3 py-2.5 font-mono text-base tracking-[0.2em] tabular-nums text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 pointer-fine:text-[15px]"
                />
              </div>

              {error && (
                <p
                  role="alert"
                  className="flex items-start gap-1.5 text-[13px] leading-[1.4]"
                  style={{ color: "var(--danger)" }}
                >
                  <span aria-hidden="true" className="font-semibold">
                    !
                  </span>
                  <span>{error}</span>
                </p>
              )}

              <button
                type="submit"
                disabled={busy}
                className="btn-primary w-full cursor-pointer rounded-[10px] px-4 py-2.5 text-[15px] disabled:opacity-60"
              >
                {busy ? "Signing in…" : "Sign in"}
              </button>

              <div className="flex items-center justify-between pt-1 text-[13px]">
                <button
                  type="button"
                  onClick={() => {
                    setStep("email");
                    setError(null);
                    setNotice(null);
                  }}
                  className="cursor-pointer text-[var(--ink-muted)] underline decoration-[var(--border-strong)] underline-offset-4 hover:text-[var(--ink-primary)]"
                >
                  Use a different email
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </section>
  );
}
