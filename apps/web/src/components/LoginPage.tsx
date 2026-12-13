import { useRef, useState } from "react";
import {
  type AccountInfo,
  openIdentity,
  InvalidEmailCodeError,
  prefetchDashboard,
  requestEmailLoginCode,
  verifyEmailLoginCode,
} from "../api.ts";
import { readEmailCode } from "../keyboard.ts";
import { Canopy } from "./Canopy.tsx";
import { ArrowRightIcon } from "./Icons.tsx";
import { BrandMark } from "./Mark.tsx";
import { SocialSignIn, socialLoginError } from "./SocialSignIn.tsx";

interface LoginPageProps {
  readonly workosConfigured: boolean;
  readonly emailDeliveryConfigured: boolean;
  readonly initialEmail?: string;
  readonly nextPath?: string;
  readonly onAuthenticated: (account: AccountInfo) => void;
  readonly onBackHome: () => void;
}

export function LoginPage({
  workosConfigured,
  emailDeliveryConfigured,
  initialEmail = "",
  nextPath,
  onAuthenticated,
  onBackHome,
}: LoginPageProps) {
  const [slug, setSlug] = useState("");
  const [step, setStep] = useState<"email" | "code" | "workos">("email");
  const [email, setEmail] = useState(initialEmail);
  const [code, setCode] = useState("");
  const codeField = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(
    new URLSearchParams(window.location.search).get("workos") === "failed"
      ? "Workspace sign-in didn’t finish. Use your invite email to link your account."
      : socialLoginError(),
  );
  const [notice, setNotice] = useState<string | null>(null);

  async function sendCode() {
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
    if (code.length !== 6) {
      setError("Enter the 6-digit sign-in code.");
      codeField.current?.focus();
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const account = await verifyEmailLoginCode(trimmedEmail, code);
      prefetchDashboard();
      onAuthenticated(account);
    } catch (err) {
      if (err instanceof InvalidEmailCodeError) {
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
          {step === "workos" ? (
            <>
              Workspace <em>sign-in.</em>
            </>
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
        {!notice && (
          <p className="mt-2 text-sm leading-relaxed text-[var(--ink-secondary)]">
            {step === "workos"
              ? "Enter your workspace name. If you just joined, sign in with your invite email first."
              : step === "email"
                ? initialEmail
                  ? "Use the email address on your invitation."
                  : "New here? We’ll create your account."
                : "Use the code for your email address to open your dashboard."}
          </p>
        )}

        {notice && (
          <p role="status" className="mt-3 text-[13px]" style={{ color: "var(--signal-fg)" }}>
            {notice}
          </p>
        )}

        {step === "workos" ? (
          <form
            className="mt-7 space-y-5 text-left"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setError(null);
              try {
                await openIdentity(slug.trim(), "login");
              } catch (err) {
                setError(err instanceof Error ? err.message : "Couldn’t open WorkOS.");
                setBusy(false);
              }
            }}
          >
            <label className="field-label block">
              Workspace address
              <input
                className="field-input mt-1.5 h-11 w-full px-3 text-base"
                placeholder="acme"
                required
                autoCapitalize="none"
                autoCorrect="off"
                pattern="[a-z0-9]{2,32}"
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
              />
            </label>
            {error && (
              <p role="alert" className="text-sm text-[var(--danger-fg)]">
                {error}
              </p>
            )}
            <button disabled={busy} className="btn-primary h-11 w-full text-sm">
              {busy ? "Opening…" : "Continue with company SSO"}
            </button>
            <button
              type="button"
              className="text-link w-full cursor-pointer text-center text-sm"
              onClick={() => {
                setStep("email");
                setError(null);
              }}
            >
              Other sign-in options
            </button>
          </form>
        ) : step === "email" ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void sendCode();
            }}
            className="mt-6 space-y-4 text-left"
            noValidate
          >
            {workosConfigured && (
              <SocialSignIn
                destination={{ next: nextPath }}
                busy={busy}
                onBusy={setBusy}
                onError={setError}
              />
            )}
            <div>
              <label htmlFor="login-email" className="field-label block">
                Email
              </label>
              <input
                id="login-email"
                type="email"
                readOnly={busy}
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
              Continue with email <ArrowRightIcon />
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
                {emailDeliveryConfigured ? "Already have a code?" : "Use a CLI sign-in code"}
              </button>
              {workosConfigured && (
                <button
                  type="button"
                  disabled={busy}
                  className="text-link min-h-10 cursor-pointer text-[13px]"
                  onClick={() => {
                    setStep("workos");
                    setError(null);
                    setNotice(null);
                  }}
                >
                  Company SSO
                </button>
              )}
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
                readOnly={busy}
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

            <div className="flex flex-wrap items-center justify-between gap-x-4">
              <button
                type="button"
                disabled={busy}
                onClick={() => void sendCode()}
                className="text-link min-h-11 cursor-pointer text-[13px]"
              >
                Resend code
              </button>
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
