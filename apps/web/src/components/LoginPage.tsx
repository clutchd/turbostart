import { useState } from "react";
import {
  type AccountInfo,
  prefetchDashboard,
  requestEmailLoginCode,
  verifyEmailLoginCode,
} from "../api.ts";
import { Canopy } from "./Canopy.tsx";
import { ArrowRightIcon } from "./Icons.tsx";
import { BrandMark } from "./Mark.tsx";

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
    <section className="login">
      <Canopy />
      <div className="login-panel">
        <BrandMark className="mx-auto mb-5 size-10 text-[var(--ink-primary)]" />
        <h1 className="font-display text-[32px] leading-tight">
          {step === "email" ? (
            <>
              Welcome <em>back.</em>
            </>
          ) : (
            <>
              Enter your <em>code.</em>
            </>
          )}
        </h1>
        {!notice && (
          <p className="mt-2 text-sm leading-relaxed text-[var(--ink-secondary)]">
            {step === "email"
              ? "Enter your workspace email to get a six-digit sign-in code."
              : "Use the code for your email address to open your dashboard."}
          </p>
        )}

        {notice && (
          <p role="status" className="mt-3 text-[13px]" style={{ color: "var(--signal-fg)" }}>
            {notice}
          </p>
        )}

        {step === "email" ? (
          <form
            onSubmit={(e) => void handleRequestCode(e)}
            className="mt-7 space-y-5 text-left"
            noValidate
          >
            <div>
              <label htmlFor="login-email" className="field-label block">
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
                className="field-input mt-1.5 h-11 w-full px-3 text-sm text-[var(--ink-primary)]"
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
              className="btn-primary h-11 w-full cursor-pointer px-4 text-sm disabled:opacity-60"
            >
              Send sign-in code <ArrowRightIcon />
            </button>

            <div className="pt-1 text-center">
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  setStep("code");
                }}
                className="text-link cursor-pointer text-[13px]"
              >
                {emailDeliveryConfigured
                  ? "Already have a 6-digit code?"
                  : "Enter a 6-digit CLI sign-in code"}
              </button>
            </div>
          </form>
        ) : (
          <form
            onSubmit={(e) => void handleVerifyCode(e)}
            className="mt-7 space-y-5 text-left"
            noValidate
          >
            <div>
              <label htmlFor="verify-email" className="field-label block">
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
                className="field-input mt-1.5 h-11 w-full px-3 text-sm text-[var(--ink-primary)]"
              />
            </div>

            <div>
              <label htmlFor="login-code" className="field-label block">
                6-digit code
              </label>
              <input
                id="login-code"
                type="text"
                autoFocus
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={code}
                onChange={(e) => {
                  setCode(e.target.value.replace(/[^0-9]/g, "").slice(0, 6));
                  if (error) setError(null);
                }}
                placeholder="123456"
                className="field-input mt-1.5 h-11 w-full px-3 font-mono text-sm tracking-[0.2em] tabular-nums text-[var(--ink-primary)]"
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
              className="btn-primary h-11 w-full cursor-pointer px-4 text-sm disabled:opacity-60"
            >
              Sign in
            </button>

            <div className="flex items-center justify-center pt-1">
              <button
                type="button"
                onClick={() => {
                  setStep("email");
                  setError(null);
                  setNotice(null);
                }}
                className="text-link cursor-pointer text-[13px]"
              >
                Use a different email
              </button>
            </div>
          </form>
        )}
      </div>
      <button
        type="button"
        onClick={onBackHome}
        className="btn-ghost mt-6 h-9 cursor-pointer gap-2 px-3 text-[13px]"
      >
        <ArrowRightIcon className="size-4 rotate-180" /> Back to home
      </button>
    </section>
  );
}
