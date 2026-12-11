import { useState } from "react";
import {
  type AccountInfo,
  prefetchDashboard,
  requestEmailLoginCode,
  verifyEmailLoginCode,
} from "../api.ts";

interface LoginPageProps {
  readonly emailDeliveryConfigured: boolean;
  readonly initialEmail?: string;
  readonly onAuthenticated: (account: AccountInfo) => void;
  readonly onBackHome: () => void;
}

export function LoginPage({
  emailDeliveryConfigured,
  initialEmail = "",
  onAuthenticated,
  onBackHome,
}: LoginPageProps) {
  const [step, setStep] = useState<"email" | "code">("email");
  const [email, setEmail] = useState(initialEmail);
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
      prefetchDashboard();
      onAuthenticated(account);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not verify code.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mx-auto max-w-[420px] pt-14 pb-16 sm:pt-20">
      <button
        type="button"
        onClick={onBackHome}
        className="btn-ghost -ml-2 h-8 cursor-pointer px-2 text-xs"
      >
        ← Back
      </button>

      <div className="surface-card mt-5 p-6">
        <h1 className="font-display text-xl text-[var(--ink-primary)]">Sign in to turbostart</h1>
        <p className="mt-1.5 text-xs leading-relaxed text-[var(--ink-secondary)]">
          {step === "email"
            ? "Passwordless sign-in. We email a one-time 6-digit code so you can reach all your servers and workspaces."
            : "Enter the 6-digit code to open your dashboard."}
        </p>

        {notice && (
          <p
            role="status"
            className="surface-well mt-4 px-3 py-2 font-mono text-xs"
            style={{ color: "var(--signal-fg)" }}
          >
            {notice}
          </p>
        )}

        {step === "email" ? (
          <form onSubmit={(e) => void handleRequestCode(e)} className="mt-5 space-y-4" noValidate>
            <div>
              <label htmlFor="login-email" className="tui-label block">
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
                className="field-input mt-1.5 h-9 w-full px-3 text-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60"
              />
            </div>

            {error && (
              <p
                role="alert"
                className="flex items-start gap-1.5 text-xs leading-snug"
                style={{ color: "var(--danger-fg)" }}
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
              className="btn-primary h-9 w-full cursor-pointer px-4 text-xs disabled:opacity-60"
            >
              Send sign-in code
            </button>

            <div className="pt-1 text-center">
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  setStep("code");
                }}
                className="cursor-pointer text-xs text-[var(--ink-muted)] underline decoration-[var(--border-strong)] underline-offset-4 hover:text-[var(--ink-primary)]"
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
              <label htmlFor="verify-email" className="tui-label block">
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
                className="field-input mt-1.5 h-9 w-full px-3 text-sm text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60"
              />
            </div>

            <div>
              <label htmlFor="login-code" className="tui-label block">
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
                className="field-input mt-1.5 h-9 w-full px-3 font-mono text-sm tracking-[0.2em] tabular-nums text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60"
              />
            </div>

            {error && (
              <p
                role="alert"
                className="flex items-start gap-1.5 text-xs leading-snug"
                style={{ color: "var(--danger-fg)" }}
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
              className="btn-primary h-9 w-full cursor-pointer px-4 text-xs disabled:opacity-60"
            >
              Sign in
            </button>

            <div className="flex items-center justify-between pt-1 text-xs">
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
    </section>
  );
}
