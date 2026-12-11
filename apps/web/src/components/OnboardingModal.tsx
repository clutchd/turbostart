import { validateHandle } from "@turbostart/core";
import { useEffect, useRef, useState } from "react";
import { checkHandleAvailability, startSignup } from "../api.ts";

const IOS_APP_URL = "https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824";
const ANDROID_APP_URL = "https://play.google.com/store/apps/details?id=com.t3tools.t3code";

interface OnboardingModalProps {
  readonly open: boolean;
  readonly instant: boolean;
  readonly checkoutEnabled: boolean;
  readonly initialHandle: string;
  readonly initialPlan: "personal" | "business";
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
  initialPlan,
  onClose,
  onCompProvisionStarted,
}: OnboardingModalProps) {
  const [handleInput, setHandleInput] = useState(initialHandle);
  const [handleTouched, setHandleTouched] = useState(false);
  const [availabilityError, setAvailabilityError] = useState<string | null>(null);
  const [plan, setPlan] = useState<"personal" | "business">(initialPlan);
  const [email, setEmail] = useState("");
  const [emailError, setEmailError] = useState<string | null>(null);
  const [showPromoField, setShowPromoField] = useState(!checkoutEnabled);
  const [promoCode, setPromoCode] = useState("");
  const [promoError, setPromoError] = useState<string | null>(null);
  const [teamSize, setTeamSize] = useState("10");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const panelRef = useRef<HTMLDivElement>(null);
  const handleInputRef = useRef<HTMLInputElement>(null);
  const personalTabRef = useRef<HTMLButtonElement>(null);
  const businessTabRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const backdropPressStartedRef = useRef(false);

  useEffect(() => {
    if (!open) return;

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    if (window.matchMedia("(pointer: fine)").matches) {
      handleInputRef.current?.focus();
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
  }, [open, onClose]);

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
  const cleanHandle = check.ok ? check.handle : "clutchd";
  const hasPromoCode = promoCode.trim().length > 0;

  function validateEmailValue(value: string, required: boolean): string | null {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return required ? "Enter your email so we can attach your server." : null;
    }
    if (!trimmed.includes("@") || !trimmed.includes(".")) {
      return "Enter an email address with an @ symbol and domain.";
    }
    return null;
  }

  async function checkAvailabilityOnBlur() {
    setHandleTouched(true);
    if (!check.ok || plan !== "personal") {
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

  function handlePlanKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const next = plan === "personal" ? "business" : "personal";
    setPlan(next);
    setSubmitError(null);
    (next === "personal" ? personalTabRef : businessTabRef).current?.focus();
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitting) return;
    setHandleTouched(true);
    setSubmitError(null);

    if (plan === "business") {
      const nextEmailError = validateEmailValue(email, false);
      setEmailError(nextEmailError);
      if (!check.ok || nextEmailError) return;

      const subject = `turbostart for teams (${teamSize} servers)`;
      const bodyLines = [
        "Hi William,",
        "",
        "I want to set up hosted T3 Code servers for my team on turbostart:",
        `- Organization prefix: ${cleanHandle}`,
        `- Approximate servers: ${teamSize}`,
        `- Email: ${email.trim() || "(replying from this address)"}`,
      ];
      window.location.href = `mailto:william@clutchd.com?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(bodyLines.join("\n"))}`;
      return;
    }

    const nextEmailError = validateEmailValue(email, true);
    const nextPromoError =
      !checkoutEnabled && promoCode.trim().length === 0
        ? "Enter your invite code to spin up a server during private beta."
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
        plan: "personal",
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
      className={`modal-backdrop fixed inset-0 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px] ${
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
        className="modal-panel surface-modal w-full max-w-[460px] rounded-[16px] p-[6px] outline-none"
      >
        <div className="rounded-[10px] bg-[var(--surface-elevated)] p-5">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2
                id="onboarding-title"
                className="text-[18px] leading-[1.25] font-semibold tracking-[-0.015em] text-[var(--ink-primary)]"
              >
                {plan === "personal" ? "Start your server" : "Set up a team"}
              </h2>
              <p className="mt-1 text-[14px] text-[var(--ink-secondary)]">
                {plan === "personal"
                  ? checkoutEnabled
                    ? "Pick your address and email. Your private T3\u00A0Code server spins up right after checkout."
                    : "Private beta. Enter an invite code to start your T3\u00A0Code server."
                  : "Tell us how many servers your company needs and we will set up your org."}
              </p>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close dialog (Escape)"
              className="btn-ghost relative -mt-0.5 -mr-0.5 inline-flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-[8px] px-2 before:absolute before:-inset-1.5"
            >
              <kbd className="kbd">Esc</kbd>
            </button>
          </div>

          <form onSubmit={(e) => void handleSubmit(e)} className="mt-5 space-y-4" noValidate>
            <div
              role="tablist"
              aria-label="Plan type"
              onKeyDown={handlePlanKeyDown}
              className="grid grid-cols-2 gap-1 rounded-[10px] bg-[var(--surface-recessed)] p-[3px]"
            >
              <button
                ref={personalTabRef}
                type="button"
                role="tab"
                tabIndex={plan === "personal" ? 0 : -1}
                aria-selected={plan === "personal"}
                onClick={() => {
                  setPlan("personal");
                  setSubmitError(null);
                }}
                className={`cursor-pointer rounded-[7px] px-3 py-2 text-[13px] font-medium ${
                  plan === "personal"
                    ? "tab-active"
                    : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                }`}
              >
                Personal ($15/mo)
              </button>
              <button
                ref={businessTabRef}
                type="button"
                role="tab"
                tabIndex={plan === "business" ? 0 : -1}
                aria-selected={plan === "business"}
                onClick={() => {
                  setPlan("business");
                  setSubmitError(null);
                }}
                className={`cursor-pointer rounded-[7px] px-3 py-2 text-[13px] font-medium ${
                  plan === "business"
                    ? "tab-active"
                    : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                }`}
              >
                Teams
              </button>
            </div>

            <div>
              <label
                htmlFor="modal-handle"
                className="block text-[13px] font-medium text-[var(--ink-primary)]"
              >
                {plan === "personal" ? "Server address" : "Team prefix"}
              </label>
              <label
                htmlFor="modal-handle"
                data-invalid={handleError ? "true" : undefined}
                className="input-shell mt-1.5 flex cursor-text items-center rounded-[10px] bg-[var(--surface-recessed)] px-3"
              >
                <span className="select-none font-mono text-[14px] text-[var(--ink-muted)]">
                  https://
                </span>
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
                  placeholder="clutchd"
                  aria-invalid={handleError !== null}
                  className="min-w-0 flex-1 bg-transparent py-2.5 font-mono text-base font-medium text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 pointer-fine:text-[14px]"
                />
                <span className="select-none font-mono text-[14px] text-[var(--ink-muted)]">
                  .turbostart.dev
                </span>
              </label>
              {handleError && (
                <p
                  role="alert"
                  className="mt-1.5 flex items-start gap-1.5 text-[13px] leading-[1.4]"
                  style={{ color: "var(--danger)" }}
                >
                  <span aria-hidden="true" className="font-semibold">
                    !
                  </span>
                  <span>{handleError}</span>
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="modal-email"
                className="block text-[13px] font-medium text-[var(--ink-primary)]"
              >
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
                  if (emailError) setEmailError(validateEmailValue(next, plan === "personal"));
                }}
                onBlur={() => setEmailError(validateEmailValue(email, plan === "personal"))}
                placeholder="you@domain.com"
                aria-invalid={emailError !== null}
                className="field-input mt-1.5 w-full rounded-[10px] bg-[var(--surface-recessed)] px-3 py-2.5 text-base text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 pointer-fine:text-[14px]"
              />
              {emailError && (
                <p
                  role="alert"
                  className="mt-1.5 flex items-start gap-1.5 text-[13px] leading-[1.4]"
                  style={{ color: "var(--danger)" }}
                >
                  <span aria-hidden="true" className="font-semibold">
                    !
                  </span>
                  <span>{emailError}</span>
                </p>
              )}
            </div>

            {plan === "personal" && (
              <div>
                {!showPromoField ? (
                  <button
                    type="button"
                    onClick={() => setShowPromoField(true)}
                    className="cursor-pointer text-[13px] text-[var(--ink-muted)] underline decoration-[var(--border-strong)] underline-offset-4 transition-[color] duration-150 hover:text-[var(--ink-primary)]"
                  >
                    Have an invite code?
                  </button>
                ) : (
                  <div>
                    <label
                      htmlFor="modal-promo"
                      className="block text-[13px] font-medium text-[var(--ink-primary)]"
                    >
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
                      placeholder={checkoutEnabled ? "Optional 100% off code" : "Enter invite code"}
                      className="field-input mt-1.5 w-full rounded-[10px] bg-[var(--surface-recessed)] px-3 py-2.5 font-mono text-base text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 pointer-fine:text-[14px]"
                    />
                    {promoError && (
                      <p
                        role="alert"
                        className="mt-1.5 flex items-start gap-1.5 text-[13px] leading-[1.4]"
                        style={{ color: "var(--danger)" }}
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
            )}

            {plan === "business" && (
              <div>
                <label
                  htmlFor="modal-seats"
                  className="block text-[13px] font-medium text-[var(--ink-primary)]"
                >
                  Servers needed
                </label>
                <input
                  id="modal-seats"
                  type="number"
                  min={2}
                  max={1000}
                  value={teamSize}
                  onChange={(e) => setTeamSize(e.target.value)}
                  className="field-input mt-1.5 w-full rounded-[10px] bg-[var(--surface-recessed)] px-3 py-2.5 font-mono text-base tabular-nums text-[var(--ink-primary)] pointer-fine:text-[14px]"
                />
              </div>
            )}

            {submitError && (
              <p
                role="alert"
                className="flex items-start gap-2 rounded-[8px] bg-[var(--surface-recessed)] px-3 py-2.5 text-[13px]"
                style={{ color: "var(--danger)" }}
              >
                <span aria-hidden="true">!</span>
                <span>{submitError}</span>
              </p>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="btn-primary w-full cursor-pointer rounded-[10px] px-4 py-2.5 text-[15px] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {submitting
                ? hasPromoCode
                  ? "Starting your server…"
                  : "Opening checkout…"
                : plan === "business"
                  ? "Request team setup"
                  : hasPromoCode || !checkoutEnabled
                    ? check.ok
                      ? `Spin up ${check.handle}.turbostart.dev`
                      : "Spin up server"
                    : "Continue to checkout"}
            </button>

            <div className="hairline-t flex items-center justify-between pt-3.5 text-[13px] text-[var(--ink-muted)]">
              <span>Official T3 Code app</span>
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
    </div>
  );
}
