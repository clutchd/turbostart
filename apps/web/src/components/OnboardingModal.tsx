import {
  MACHINE_TIER_SPECS,
  type MachineTier,
  monthlyPriceUsd,
  validateHandle,
} from "@turbostart/core";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  type AccountInfo,
  InvalidEmailCodeError,
  STATUS_URL,
  STUDIO_DEMO_URL,
  checkHandleAvailability,
  countSignupStep,
  requestEmailLoginCode,
  requestLaunchEmail,
  startSignup,
  verifyEmailLoginCode,
} from "../api.ts";
import { readEmailCode } from "../keyboard.ts";
import { ArrowRightIcon, CloseIcon, GlobeIcon } from "./Icons.tsx";
import { MachinePicker } from "./MachinePicker.tsx";
import { SocialSignIn, socialLoginError } from "./SocialSignIn.tsx";

interface OnboardingModalProps {
  readonly open: boolean;
  readonly instant: boolean;
  readonly checkoutEnabled: boolean | null;
  readonly offline: boolean;
  readonly onRetry: () => void;
  readonly account: AccountInfo | null;
  readonly onSignedIn: (account: AccountInfo) => void;
  readonly initialHandle: string;
  readonly initialInvite?: boolean;
  readonly tier: MachineTier;
  readonly onTierChange: (tier: MachineTier) => void;
  readonly onClose: () => void;
  readonly onCompProvisionStarted: (input: { readonly id: string; readonly token: string }) => void;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function OnboardingModal({
  open,
  instant,
  checkoutEnabled,
  account,
  onSignedIn,
  offline,
  onRetry,
  initialHandle,
  initialInvite = false,
  tier,
  onTierChange,
  onClose,
  onCompProvisionStarted,
}: OnboardingModalProps) {
  const [handleInput, setHandleInput] = useState(initialHandle);
  const [handleTouched, setHandleTouched] = useState(false);
  const [availabilityError, setAvailabilityError] = useState<string | null>(null);
  const [enteredEmail, setEmail] = useState<string>();
  const email = enteredEmail ?? account?.email ?? "";
  const [step, setStep] = useState<"details" | "verify" | "saved">("details");
  const [code, setCode] = useState("");
  const [showPromoField, setShowPromoField] = useState(initialInvite);
  const [resent, setResent] = useState(false);
  const [signInEmail, setSignInEmail] = useState<string>();
  const [promoCode, setPromoCode] = useState("");
  const waitingList = checkoutEnabled === false && !showPromoField;
  const emailField = useRef<HTMLInputElement>(null);
  const inviteField = useRef<HTMLInputElement>(null);
  const codeField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (step === "verify") codeField.current?.focus();
  }, [step]);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(socialLoginError);

  const backdropRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const handleInputRef = useRef<HTMLInputElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const backdropPressStartedRef = useRef(false);

  useEffect(() => {
    const viewport = window.visualViewport;
    const backdrop = backdropRef.current;
    if (!open || !viewport || !backdrop) return;

    // iOS keeps the layout viewport full height behind the keyboard and floating toolbar.
    const fitDialog = (event?: Event) => {
      const inset = window.innerHeight - viewport.height;
      const keyboard = viewport.scale === 1 && inset > 100;
      backdrop.toggleAttribute("data-keyboard", keyboard);
      backdrop.style.paddingTop = keyboard ? `${viewport.offsetTop + 8}px` : "";
      backdrop.style.paddingBottom = keyboard ? `${inset - viewport.offsetTop + 32}px` : "";
      const field = document.activeElement;
      if (
        keyboard &&
        event?.type !== "scroll" &&
        field instanceof HTMLInputElement &&
        backdrop.contains(field)
      ) {
        field.scrollIntoView({ block: "nearest" });
      }
    };
    fitDialog();
    backdrop.addEventListener("focusin", fitDialog);
    viewport.addEventListener("resize", fitDialog);
    viewport.addEventListener("scroll", fitDialog);
    return () => {
      backdrop.removeEventListener("focusin", fitDialog);
      viewport.removeEventListener("resize", fitDialog);
      viewport.removeEventListener("scroll", fitDialog);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    if (window.matchMedia("(pointer: fine)").matches) {
      if (initialHandle || !handleInputRef.current) emailField.current?.focus();
      else handleInputRef.current.focus();
    } else {
      panelRef.current?.focus();
    }

    function onKeyDown(e: KeyboardEvent) {
      if (e.isComposing) return;

      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }

      if (e.key === "Tab" && panelRef.current) {
        const focusables = Array.from(
          panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) return;

        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (!first || !last) return;

        const active = document.activeElement;
        if (e.shiftKey) {
          if (active === first || !panelRef.current.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (active === last || !panelRef.current.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    }

    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      previousFocusRef.current?.focus();
    };
  }, [open, onClose, initialHandle, checkoutEnabled]);

  if (!open) return null;

  const check = validateHandle(handleInput);
  const formattedHandleError =
    handleInput.trim().length === 0
      ? "Choose a server address to continue."
      : !check.ok
        ? check.reason
        : availabilityError;
  const handleError = handleTouched ? formattedHandleError : null;
  const redeeming = showPromoField && promoCode.trim().length > 0;
  const normalizedEmail = email.trim().toLowerCase();
  const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail);
  const signedIn = account?.email === normalizedEmail && signInEmail !== normalizedEmail;
  const needsCode = !signedIn && (!redeeming || signInEmail === normalizedEmail);
  const verifying = step === "verify";
  const busy = submitting || checkoutEnabled === null;
  const title =
    step === "saved"
      ? "You’re on the list."
      : verifying
        ? "Check your email"
        : waitingList
          ? "Get a launch email"
          : showPromoField
            ? "Use your invite"
            : "Start your workspace";
  const description =
    step === "saved"
      ? "We’ll email you when you can subscribe. You can explore the live workspace now."
      : verifying
        ? `Enter the ${resent ? "new " : ""}6-digit code we sent to ${normalizedEmail}.`
        : waitingList
          ? `We’ll email you when ${MACHINE_TIER_SPECS[tier].label} hosting opens at $${monthlyPriceUsd(tier)}/month. No payment today.`
          : showPromoField
            ? "Your invite covers an Agent server with 4 vCPUs and 4 GB of RAM."
            : signedIn
              ? "Review your workspace, then subscribe on Stripe."
              : "Sign in to continue to Stripe.";

  async function resendCode() {
    if (busy) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await requestEmailLoginCode(normalizedEmail);
      setCode("");
      setResent(true);
      codeField.current?.focus();
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : "Couldn’t send a new code.");
    } finally {
      setSubmitting(false);
    }
  }

  async function confirmAddress() {
    if (!handleInput.trim()) return true;
    if (check.ok) {
      const result = await checkHandleAvailability(check.handle);
      if (result.available) return true;
      setAvailabilityError(result.reason ?? "This address is already in use.");
    }
    setHandleTouched(true);
    handleInputRef.current?.focus();
    return false;
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    setSubmitError(null);
    const handle = check.ok ? check.handle : "";
    if (!waitingList && !handle) {
      setHandleTouched(true);
      handleInputRef.current?.focus();
      return;
    }
    if (!validEmail) {
      setSubmitError("Enter a valid email address.");
      emailField.current?.focus();
      return;
    }
    if (showPromoField && !redeeming) {
      setSubmitError("Enter your invite code.");
      inviteField.current?.focus();
      return;
    }
    setSubmitting(true);
    try {
      if (waitingList) {
        await requestLaunchEmail(normalizedEmail);
        setStep("saved");
        return;
      }
      if (!verifying && !(await confirmAddress())) return;
      if (needsCode) {
        if (!verifying) {
          await requestEmailLoginCode(normalizedEmail);
          countSignupStep("verify");
          setStep("verify");
          return;
        }
        if (code.length !== 6) {
          setSubmitError("Enter all six digits.");
          codeField.current?.focus();
          return;
        }
        const signedInAccount = await verifyEmailLoginCode(normalizedEmail, code);
        onSignedIn(signedInAccount);
        setSignInEmail(undefined);
        setStep("details");
        setCode("");
      }
      const result = await startSignup({
        handle,
        email: normalizedEmail,
        promoCode: redeeming ? promoCode.trim() : undefined,
        machineTier: redeeming ? "starter" : tier,
      });
      if (result.mode === "verify") {
        setSignInEmail(normalizedEmail);
        setSubmitError("Verify your email to continue. We’ve kept your details here.");
        return;
      }
      if (result.mode === "checkout") {
        window.location.assign(result.checkoutUrl);
        return;
      }
      onCompProvisionStarted({ id: result.onboardingId, token: result.accessToken });
    } catch (error) {
      if (error instanceof InvalidEmailCodeError) {
        setCode("");
        codeField.current?.focus();
      }
      setSubmitError(
        error instanceof Error ? error.message : "Couldn’t start setup. Please try again.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      ref={backdropRef}
      className={`modal-backdrop fixed inset-0 flex items-center justify-center bg-black/40 p-4 ${
        instant ? "modal-instant" : ""
      }`}
      style={{ zIndex: "var(--z-modal)" }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="onboarding-title"
      onPointerDown={(e) => {
        backdropPressStartedRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && backdropPressStartedRef.current) {
          onClose();
        }
        backdropPressStartedRef.current = false;
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="modal-panel surface-modal w-full max-w-[448px] outline-none"
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="onboarding-title" className="font-display text-[var(--ink-primary)]">
              {title}
            </h2>
            {checkoutEnabled !== null && (
              <p
                role="status"
                className="mt-2 text-sm leading-relaxed wrap-anywhere text-[var(--ink-secondary)]"
              >
                {description}
              </p>
            )}
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog (Escape)"
            title="Close (Esc)"
            className="btn-ghost size-8 cursor-pointer"
          >
            <CloseIcon />
          </button>
        </div>

        {offline ? (
          <div className="mt-5 text-sm">
            <p role="alert">We couldn’t reach the server.</p>
            <div className="mt-1 flex flex-wrap items-center gap-x-5">
              <button type="button" className="text-link min-h-11 cursor-pointer" onClick={onRetry}>
                Try again
              </button>
              <a
                href={STATUS_URL}
                target="_blank"
                rel="noreferrer"
                className="text-link inline-flex min-h-11 items-center"
              >
                Check service status
              </a>
            </div>
          </div>
        ) : checkoutEnabled === null ? (
          <p className="mt-5 text-sm" role="status">
            Checking availability…
          </p>
        ) : step === "saved" ? (
          <a
            href={STUDIO_DEMO_URL}
            target="_blank"
            rel="noreferrer"
            onClick={() => countSignupStep("demo")}
            className="btn-primary mt-6 h-11 w-full text-sm"
          >
            Explore the demo <ArrowRightIcon />
          </a>
        ) : (
          <form
            onSubmit={(e) => void handleSubmit(e)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.nativeEvent.isComposing || busy) return;
              if (e.target === handleInputRef.current && check.ok && !normalizedEmail) {
                e.preventDefault();
                emailField.current?.focus();
              } else if (
                e.target === emailField.current &&
                validEmail &&
                showPromoField &&
                !redeeming
              ) {
                e.preventDefault();
                inviteField.current?.focus();
              }
            }}
            className="mt-4 space-y-3 sm:mt-6 sm:space-y-4"
            noValidate
          >
            {verifying ? (
              <div>
                <label htmlFor="modal-code" className="sr-only">
                  Email code
                </label>
                <input
                  ref={codeField}
                  id="modal-code"
                  type="text"
                  value={code}
                  readOnly={submitting}
                  inputMode="numeric"
                  enterKeyHint="go"
                  autoComplete="one-time-code"
                  onChange={(e) => {
                    setCode(readEmailCode(e.currentTarget));
                    setSubmitError(null);
                  }}
                  className="field-input h-12 w-full px-3 text-center font-mono text-lg tracking-[.3em]"
                  placeholder="000000"
                />
                <div className="flex flex-wrap items-center justify-between gap-x-4">
                  <button
                    type="button"
                    className="text-link min-h-11 cursor-pointer text-[13px]"
                    disabled={submitting}
                    onClick={() => void resendCode()}
                  >
                    Resend code
                  </button>
                  <button
                    type="button"
                    className="text-link min-h-11 cursor-pointer text-[13px]"
                    disabled={submitting}
                    onClick={() => {
                      // Safari needs the field mounted and focused during the tap to show the keyboard.
                      flushSync(() => setStep("details"));
                      setCode("");
                      setResent(false);
                      setSubmitError(null);
                      emailField.current?.focus();
                    }}
                  >
                    Change email
                  </button>
                </div>
              </div>
            ) : (
              <>
                {!waitingList && (
                  <div>
                    <label htmlFor="modal-handle" className="field-label block">
                      Server address
                    </label>
                    <label
                      htmlFor="modal-handle"
                      data-invalid={handleError ? "true" : undefined}
                      className="input-shell mt-1.5 flex h-11 cursor-text items-center px-3"
                    >
                      <GlobeIcon className="mr-2 size-4 text-[var(--ink-muted)]" />
                      <input
                        ref={handleInputRef}
                        id="modal-handle"
                        type="text"
                        enterKeyHint={normalizedEmail ? "go" : "next"}
                        readOnly={submitting}
                        value={handleInput}
                        onChange={(e) => {
                          setHandleInput(e.target.value.toLowerCase());
                          setAvailabilityError(null);
                          setSubmitError(null);
                        }}
                        onBlur={() => {
                          setHandleTouched(true);
                          if (check.ok) setHandleInput(check.handle);
                        }}
                        spellCheck={false}
                        autoCorrect="off"
                        autoComplete="off"
                        data-lpignore="true"
                        data-1p-ignore=""
                        maxLength={32}
                        placeholder="mystudio"
                        autoCapitalize="none"
                        aria-invalid={handleError !== null}
                        className="min-w-0 flex-1 bg-transparent font-mono text-sm font-medium text-[var(--ink-primary)]"
                      />
                      <span className="select-none font-mono text-[13px] text-[var(--ink-muted)]">
                        .turbostart.dev
                      </span>
                    </label>
                    {handleError && (
                      <p
                        role="alert"
                        className="mt-1.5 flex items-start gap-1.5 text-xs leading-snug"
                        style={{ color: "var(--danger-fg)" }}
                      >
                        <span aria-hidden="true" className="font-semibold">
                          !
                        </span>
                        <span>{handleError}</span>
                      </p>
                    )}
                  </div>
                )}
                {checkoutEnabled && !account && !showPromoField && (
                  <SocialSignIn
                    destination={{ signup: { tier, handle: check.ok ? check.handle : "" } }}
                    beforeStart={confirmAddress}
                    busy={busy}
                    onBusy={setSubmitting}
                    onError={setSubmitError}
                  />
                )}
                <div>
                  <label htmlFor="modal-email" className="field-label block">
                    Email
                  </label>
                  <input
                    ref={emailField}
                    id="modal-email"
                    type="email"
                    enterKeyHint={showPromoField && !redeeming ? "next" : "go"}
                    autoComplete="email"
                    autoCapitalize="none"
                    autoCorrect="off"
                    readOnly={submitting}
                    maxLength={254}
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      setSubmitError(null);
                    }}
                    placeholder="you@example.com"
                    className="field-input mt-1.5 h-11 w-full px-3 text-sm text-[var(--ink-primary)]"
                  />
                </div>
                {showPromoField && (
                  <div>
                    <label htmlFor="modal-promo" className="field-label block">
                      Invite code
                    </label>
                    <input
                      ref={inviteField}
                      id="modal-promo"
                      enterKeyHint="go"
                      autoComplete="off"
                      autoCorrect="off"
                      spellCheck={false}
                      readOnly={submitting}
                      value={promoCode}
                      onChange={(e) => {
                        setPromoCode(e.target.value.toUpperCase());
                        setSubmitError(null);
                      }}
                      placeholder="Enter code"
                      className="field-input mt-1.5 h-11 w-full px-3 font-mono text-sm"
                    />
                  </div>
                )}
              </>
            )}

            {!showPromoField && (
              <div className={checkoutEnabled ? "order-summary" : undefined}>
                {checkoutEnabled && (
                  <MachinePicker tier={tier} onChange={onTierChange} disabled={submitting} />
                )}
                {verifying ? (
                  <p className="order-context font-mono text-[13px] wrap-anywhere text-[var(--ink-secondary)]">
                    {handleInput}.turbostart.dev
                  </p>
                ) : (
                  <p className="order-context text-[13px] leading-normal text-[var(--ink-secondary)]">
                    {MACHINE_TIER_SPECS[tier].description} Sleeps when idle.
                  </p>
                )}
                {checkoutEnabled && (
                  <p className="text-xs leading-normal text-[var(--ink-secondary)]">
                    Renews monthly. Cancel in Billing. AI usage is separate. Review the total at
                    checkout.
                  </p>
                )}
              </div>
            )}
            {submitError && (
              <p
                role="alert"
                className="surface-well flex items-start gap-2 px-3 py-2 text-xs"
                style={{ color: "var(--danger-fg)" }}
              >
                <span aria-hidden="true">!</span>
                <span>
                  {submitError}{" "}
                  {signedIn && (
                    <a href="/dashboard" className="text-link">
                      Open dashboard
                    </a>
                  )}
                </span>
              </p>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="btn-primary min-h-11 w-full cursor-pointer px-4 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-60"
            >
              {submitting
                ? "Just a moment…"
                : waitingList
                  ? "Notify me"
                  : !verifying && needsCode && (!showPromoField || redeeming)
                    ? "Send verification code"
                    : showPromoField
                      ? "Redeem invite"
                      : "Continue to Stripe"}
              <ArrowRightIcon />
            </button>

            {!verifying && (
              <div className="text-center">
                <button
                  type="button"
                  className="text-link min-h-11 cursor-pointer text-[13px]"
                  disabled={submitting}
                  onClick={() => {
                    setShowPromoField(!showPromoField);
                    setPromoCode("");
                    setSubmitError(null);
                  }}
                >
                  {showPromoField
                    ? checkoutEnabled
                      ? "Subscribe without a code"
                      : "Get a launch email instead"
                    : "Have an invite code?"}
                </button>
              </div>
            )}
          </form>
        )}
      </div>
    </div>
  );
}
