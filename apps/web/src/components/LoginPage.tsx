import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  type AccountInfo,
  InvalidEmailCodeError,
  SessionConfirmationError,
  confirmEmailSession,
  prefetchDashboard,
  requestEmailLoginCode,
  verifyEmailLoginCode,
} from "../api.ts";
import { readEmailCode } from "../keyboard.ts";
import { Canopy } from "./Canopy.tsx";
import { ArrowRightIcon } from "./Icons.tsx";
import { BrandMark } from "./Mark.tsx";

interface LoginPageProps {
  readonly initialEmail?: string;
  readonly verifyServerName?: boolean;
  readonly onAuthenticated: (account: AccountInfo) => void;
  readonly onBackHome: () => void;
}

export function LoginPage({
  initialEmail = "",
  verifyServerName = false,
  onAuthenticated,
  onBackHome,
}: LoginPageProps) {
  const [step, setStep] = useState<"email" | "code">("email");
  const [email, setEmail] = useState(initialEmail);
  const [code, setCode] = useState("");
  const codeField = useRef<HTMLInputElement>(null);
  const [checkSession, setCheckSession] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function sendCode() {
    if (busy) return;
    const trimmed = email.trim();
    if (!trimmed.includes("@") || !trimmed.includes(".")) {
      setError("Enter the email address you used for your servers.");
      return;
    }

    flushSync(() => setBusy(true));
    setError(null);
    setNotice(null);
    try {
      await requestEmailLoginCode(trimmed);
      setCode("");
      setStep("code");
      setNotice(`We sent ${step === "code" ? "a new" : "a"} 6-digit code to ${trimmed}.`);
      codeField.current?.focus();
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
    if (!trimmedEmail.includes("@") || !trimmedEmail.includes(".")) {
      setError("Enter a valid email address.");
      return;
    }
    if (!checkSession && code.length !== 6) {
      setError("Enter the 6-digit sign-in code.");
      codeField.current?.focus();
      return;
    }

    flushSync(() => setBusy(true));
    setError(null);
    try {
      const account = checkSession
        ? await confirmEmailSession(trimmedEmail)
        : await verifyEmailLoginCode(trimmedEmail, code);
      prefetchDashboard();
      onAuthenticated(account);
    } catch (err) {
      if (err instanceof SessionConfirmationError) {
        setCheckSession(true);
        setCode("");
        setNotice(null);
      } else if (err instanceof InvalidEmailCodeError) {
        setCode("");
        codeField.current?.focus();
      }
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
          {checkSession ? (
            "Check your sign-in"
          ) : step === "email" && verifyServerName ? (
            "Verify your email"
          ) : step === "email" ? (
            <>
              Sign <em>in.</em>
            </>
          ) : (
            <>
              Enter your <em>code.</em>
            </>
          )}
        </h1>
        {!notice && !checkSession && (
          <p className="mt-2 text-sm leading-relaxed text-[var(--ink-secondary)]">
            {verifyServerName
              ? "This address is reserved for your account. Verify your email to return to the server details you entered."
              : step === "email"
                ? initialEmail
                  ? "Use the email address on your invitation."
                  : "We’ll email you a six-digit code."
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
            onSubmit={(e) => {
              e.preventDefault();
              void sendCode();
            }}
            className="mt-6 space-y-4 text-left"
            noValidate
          >
            <div>
              <label htmlFor="login-email" className="field-label block">
                Email
              </label>
              <input
                id="login-email"
                type="email"
                readOnly={busy || verifyServerName}
                autoCapitalize="none"
                autoCorrect="off"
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

            <div className="flex flex-wrap items-center justify-center gap-x-5">
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setStep("code");
                }}
                className="text-link min-h-10 cursor-pointer text-[13px]"
              >
                Already have a code?
              </button>
            </div>
          </form>
        ) : (
          <form
            onSubmit={(e) => void handleVerifyCode(e)}
            className="mt-7 space-y-5 text-left"
            noValidate
          >
            {!checkSession && (
              <>
                <div>
                  <label htmlFor="verify-email" className="field-label block">
                    Email
                  </label>
                  <input
                    id="verify-email"
                    type="email"
                    readOnly={busy || verifyServerName}
                    autoCapitalize="none"
                    autoCorrect="off"
                    autoComplete="email"
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      setNotice(null);
                      setCode("");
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
                    ref={codeField}
                    type="text"
                    readOnly={busy}
                    autoFocus
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={code}
                    onChange={(e) => {
                      setCode(readEmailCode(e.currentTarget));
                      if (error) setError(null);
                    }}
                    placeholder="123456"
                    className="field-input mt-1.5 h-11 w-full px-3 font-mono text-sm tracking-[0.2em] tabular-nums text-[var(--ink-primary)]"
                  />
                </div>
              </>
            )}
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
              {checkSession
                ? "Check sign-in again"
                : verifyServerName
                  ? "Verify and return to setup"
                  : "Sign in"}
            </button>

            <div className="flex flex-wrap items-center justify-between gap-x-4">
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (checkSession) {
                    setCheckSession(false);
                    setError(null);
                    setStep("email");
                  } else void sendCode();
                }}
                className="text-link min-h-11 cursor-pointer text-[13px]"
              >
                {checkSession ? "Start over" : "Resend code"}
              </button>
              {!verifyServerName && !checkSession && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setStep("email");
                    setCode("");
                    setError(null);
                    setNotice(null);
                  }}
                  className="text-link min-h-11 cursor-pointer text-[13px]"
                >
                  Use a different email
                </button>
              )}
            </div>
          </form>
        )}
      </div>
      <button
        type="button"
        onClick={onBackHome}
        className="btn-ghost mt-6 h-9 cursor-pointer gap-2 px-3 text-[13px]"
      >
        <ArrowRightIcon className="size-4 rotate-180" />{" "}
        {verifyServerName ? "Back to server setup" : "Back to home"}
      </button>
    </section>
  );
}
