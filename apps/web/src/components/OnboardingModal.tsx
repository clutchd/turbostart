import { validateHandle } from "@turbostart/core";
import { useEffect, useRef, useState } from "react";
import { checkHandleAvailability, startSignup } from "../api.ts";
import { ArrowRightIcon, CloseIcon, GlobeIcon } from "./Icons.tsx";

const IOS_APP_URL = "https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824";
const ANDROID_APP_URL = "https://play.google.com/store/apps/details?id=com.t3tools.t3code";

interface OnboardingModalProps {
  readonly open: boolean;
  readonly instant: boolean;
  readonly checkoutEnabled: boolean;
  readonly initialHandle: string;
  readonly onClose: () => void;
  readonly onCompProvisionStarted: (input: { readonly id: string; readonly token: string }) => void;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function OnboardingModal({
  open,
  instant,
  checkoutEnabled,
  initialHandle,
  onClose,
  onCompProvisionStarted,
}: OnboardingModalProps) {
  const [handleInput, setHandleInput] = useState(initialHandle);
  const [handleTouched, setHandleTouched] = useState(false);
  const [availabilityError, setAvailabilityError] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [emailError, setEmailError] = useState<string | null>(null);
  const [showPromoField, setShowPromoField] = useState(!checkoutEnabled);
  const [promoCode, setPromoCode] = useState("");
  const [promoError, setPromoError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const panelRef = useRef<HTMLDivElement>(null);
  const handleInputRef = useRef<HTMLInputElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const backdropPressStartedRef = useRef(false);

  useEffect(() => {
    if (!open) return;

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    if (window.matchMedia("(pointer: fine)").matches) {
      if (initialHandle) panelRef.current?.querySelector<HTMLInputElement>("#modal-email")?.focus();
      else handleInputRef.current?.focus();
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
  }, [open, onClose, initialHandle]);

  if (!open) return null;

  const check = validateHandle(handleInput);
  const formattedHandleError =
    handleInput.trim().length === 0
      ? "Choose a server address to continue."
      : !check.ok
        ? check.reason.includes("reserved")
          ? check.reason
          : "Use 3 to 32 lowercase letters, numbers, or hyphens."
        : availabilityError;
  const handleError = handleTouched ? formattedHandleError : null;
  const hasPromoCode = promoCode.trim().length > 0;

  function validateEmailValue(value: string): string | null {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return "Enter your email so we can attach your server.";
    }
    if (!trimmed.includes("@") || !trimmed.includes(".")) {
      return "Enter an email address with an @ symbol and domain.";
    }
    return null;
  }

  async function checkAvailabilityOnBlur() {
    setHandleTouched(true);
    if (!check.ok) {
      setAvailabilityError(null);
      return;
    }
    const res = await checkHandleAvailability(check.handle).catch(() => null);
    if (res && !res.available) {
      setAvailabilityError(res.reason ?? `${check.handle}.turbostart.dev is already taken.`);
    } else {
      setAvailabilityError(null);
    }
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitting) return;
    setHandleTouched(true);
    setSubmitError(null);

    const nextEmailError = validateEmailValue(email);
    const nextPromoError =
      !checkoutEnabled && promoCode.trim().length === 0
        ? "An invite code is required during the private beta."
        : null;
    setEmailError(nextEmailError);
    setPromoError(nextPromoError);
    if (!check.ok || nextEmailError || nextPromoError) return;

    setSubmitting(true);
    try {
      const result = await startSignup({
        handle: check.handle,
        email: email.trim(),
        displayName: check.handle,
        promoCode: promoCode.trim() || undefined,
      });

      if (result.mode === "checkout") {
        window.location.assign(result.checkoutUrl);
        return;
      }

      onCompProvisionStarted({
        id: result.onboardingId,
        token: result.accessToken,
      });
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : "Could not start server setup.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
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
              Reserve your workspace
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-[var(--ink-secondary)]">
              {checkoutEnabled
                ? "We’ll set up your private T3 Code server after checkout."
                : "Use your invite code to join the private beta."}
            </p>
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

        <form onSubmit={(e) => void handleSubmit(e)} className="mt-6 space-y-5" noValidate>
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
                value={handleInput}
                onChange={(e) => {
                  setHandleInput(e.target.value);
                  if (availabilityError) setAvailabilityError(null);
                }}
                onBlur={() => void checkAvailabilityOnBlur()}
                spellCheck={false}
                autoComplete="off"
                data-lpignore="true"
                data-1p-ignore=""
                placeholder="studio"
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

          <div>
            <label htmlFor="modal-email" className="field-label block">
              Email
            </label>
            <input
              id="modal-email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => {
                const next = e.target.value;
                setEmail(next);
                if (emailError) setEmailError(validateEmailValue(next));
              }}
              onBlur={() => setEmailError(validateEmailValue(email))}
              placeholder="you@domain.com"
              aria-invalid={emailError !== null}
              className="field-input mt-1.5 h-11 w-full px-3 text-sm text-[var(--ink-primary)]"
            />
            {emailError && (
              <p
                role="alert"
                className="mt-1.5 flex items-start gap-1.5 text-xs leading-snug"
                style={{ color: "var(--danger-fg)" }}
              >
                <span aria-hidden="true" className="font-semibold">
                  !
                </span>
                <span>{emailError}</span>
              </p>
            )}
          </div>

          <div className="order-summary">
            {checkoutEnabled && !hasPromoCode && (
              <span className="text-sm font-medium">$9 / month</span>
            )}
            {!showPromoField ? (
              <button
                type="button"
                onClick={() => setShowPromoField(true)}
                className="text-link cursor-pointer text-[13px]"
              >
                Have an invite code?
              </button>
            ) : (
              <div className="w-full">
                <label htmlFor="modal-promo" className="field-label block">
                  Invite code
                </label>
                <input
                  id="modal-promo"
                  type="text"
                  value={promoCode}
                  onChange={(e) => {
                    setPromoCode(e.target.value.toUpperCase());
                    if (promoError) setPromoError(null);
                  }}
                  spellCheck={false}
                  autoComplete="off"
                  data-lpignore="true"
                  data-1p-ignore=""
                  aria-invalid={promoError !== null}
                  placeholder={checkoutEnabled ? "Enter code (optional)" : "Enter invite code"}
                  className="field-input mt-1.5 h-11 w-full px-3 font-mono text-sm text-[var(--ink-primary)]"
                />
                {promoError && (
                  <p
                    role="alert"
                    className="mt-1.5 flex items-start gap-1.5 text-xs leading-snug"
                    style={{ color: "var(--danger-fg)" }}
                  >
                    <span aria-hidden="true" className="font-semibold">
                      !
                    </span>
                    <span>{promoError}</span>
                  </p>
                )}
              </div>
            )}
          </div>

          {submitError && (
            <p
              role="alert"
              className="surface-well flex items-start gap-2 px-3 py-2 text-xs"
              style={{ color: "var(--danger-fg)" }}
            >
              <span aria-hidden="true">!</span>
              <span>{submitError}</span>
            </p>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="btn-primary min-h-11 w-full cursor-pointer px-4 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-60"
          >
            {hasPromoCode || !checkoutEnabled ? "Create workspace" : "Continue to checkout"}{" "}
            <ArrowRightIcon />
          </button>

          <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-xs text-[var(--ink-muted)]">
            <span>Get T3 Code</span>
            <div className="flex items-center gap-4">
              <a href={IOS_APP_URL} target="_blank" rel="noreferrer" className="text-link">
                App Store
              </a>
              <a href={ANDROID_APP_URL} target="_blank" rel="noreferrer" className="text-link">
                Google Play
              </a>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
