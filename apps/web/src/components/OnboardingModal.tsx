import { validateHandle } from "@turbostart/core";
import { useEffect, useRef, useState } from "react";

const IOS_APP_URL = "https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824";
const ANDROID_APP_URL = "https://play.google.com/store/apps/details?id=com.t3tools.t3code";

interface OnboardingModalProps {
  readonly open: boolean;
  readonly instant: boolean;
  readonly initialHandle: string;
  readonly initialPlan: "personal" | "business";
  readonly onClose: () => void;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function OnboardingModal({
  open,
  instant,
  initialHandle,
  initialPlan,
  onClose,
}: OnboardingModalProps) {
  const [handleInput, setHandleInput] = useState(initialHandle);
  const [handleTouched, setHandleTouched] = useState(false);
  const [plan, setPlan] = useState<"personal" | "business">(initialPlan);
  const [email, setEmail] = useState("");
  const [emailError, setEmailError] = useState<string | null>(null);
  const [teamSize, setTeamSize] = useState("10");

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
  const showHandleError = handleTouched && !check.ok;
  const cleanHandle = check.ok ? check.handle : "clutchd";

  function validateEmailValue(value: string): string | null {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    if (!trimmed.includes("@") || !trimmed.includes(".")) {
      return "Enter an email address with an @ symbol and domain.";
    }
    return null;
  }

  function handlePlanKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const next = plan === "personal" ? "business" : "personal";
    setPlan(next);
    (next === "personal" ? personalTabRef : businessTabRef).current?.focus();
  }

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setHandleTouched(true);
    const nextEmailError = validateEmailValue(email);
    setEmailError(nextEmailError);
    if (!check.ok || nextEmailError) return;

    const subject =
      plan === "personal"
        ? `turbostart server request (${cleanHandle}.turbostart.dev, $15/mo)`
        : `turbostart for teams (${teamSize} servers)`;

    const bodyLines =
      plan === "personal"
        ? [
            "Hi William,",
            "",
            "I want to set up a hosted T3 Code server on turbostart ($15/mo):",
            `- Address: https://${cleanHandle}.turbostart.dev`,
            `- Email: ${email.trim() || "(replying from this address)"}`,
          ]
        : [
            "Hi William,",
            "",
            "I want to set up hosted T3 Code servers for my team on turbostart:",
            `- Organization prefix: ${cleanHandle}`,
            `- Approximate servers: ${teamSize}`,
            `- Email: ${email.trim() || "(replying from this address)"}`,
          ];

    const mailtoHref = `mailto:william@clutchd.com?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(bodyLines.join("\n"))}`;
    window.location.href = mailtoHref;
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
                {plan === "personal" ? "Reserve your server" : "Set up a team"}
              </h2>
              <p className="mt-1 text-[14px] text-[var(--ink-secondary)]">
                Automated checkout is wrapping up. Send your address below and I’ll spin up your
                server and email your pairing QR code.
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

          <form onSubmit={handleSubmit} className="mt-5 space-y-4" noValidate>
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
                onClick={() => setPlan("personal")}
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
                onClick={() => setPlan("business")}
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
                className={`mt-1.5 flex cursor-text items-center rounded-[10px] border bg-[var(--surface-recessed)] px-3 transition-[border-color] duration-150 focus-within:border-[var(--ink-primary)] ${
                  showHandleError ? "border-[var(--danger)]" : "border-[var(--border-strong)]"
                }`}
              >
                <span className="select-none font-mono text-[14px] text-[var(--ink-muted)]">
                  https://
                </span>
                <input
                  ref={handleInputRef}
                  id="modal-handle"
                  type="text"
                  value={handleInput}
                  onChange={(e) => setHandleInput(e.target.value)}
                  onBlur={() => setHandleTouched(true)}
                  spellCheck={false}
                  autoComplete="off"
                  data-lpignore="true"
                  data-1p-ignore=""
                  placeholder="clutchd"
                  aria-invalid={showHandleError}
                  className="min-w-0 flex-1 bg-transparent py-2.5 font-mono text-base font-medium text-[var(--ink-primary)] outline-none placeholder:text-[var(--ink-muted)] pointer-fine:text-[14px]"
                />
                <span className="select-none font-mono text-[14px] text-[var(--ink-muted)]">
                  .turbostart.dev
                </span>
              </label>
              {showHandleError && (
                <p
                  role="alert"
                  className="mt-1.5 flex items-center gap-1.5 text-[13px]"
                  style={{ color: "var(--danger)" }}
                >
                  <span aria-hidden="true">!</span>
                  <span>{check.reason}</span>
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
                  if (emailError) setEmailError(validateEmailValue(next));
                }}
                onBlur={() => setEmailError(validateEmailValue(email))}
                placeholder="you@domain.com"
                aria-invalid={emailError !== null}
                className={`mt-1.5 w-full rounded-[10px] border bg-[var(--surface-recessed)] px-3 py-2.5 text-base text-[var(--ink-primary)] transition-[border-color] duration-150 outline-none placeholder:text-[var(--ink-muted)] focus:border-[var(--ink-primary)] pointer-fine:text-[14px] ${
                  emailError ? "border-[var(--danger)]" : "border-[var(--border-strong)]"
                }`}
              />
              {emailError && (
                <p
                  role="alert"
                  className="mt-1.5 flex items-center gap-1.5 text-[13px]"
                  style={{ color: "var(--danger)" }}
                >
                  <span aria-hidden="true">!</span>
                  <span>{emailError}</span>
                </p>
              )}
            </div>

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
                  className="mt-1.5 w-full rounded-[10px] border border-[var(--border-strong)] bg-[var(--surface-recessed)] px-3 py-2.5 font-mono text-base tabular-nums text-[var(--ink-primary)] transition-[border-color] duration-150 outline-none focus:border-[var(--ink-primary)] pointer-fine:text-[14px]"
                />
              </div>
            )}

            <button
              type="submit"
              className="btn-primary w-full cursor-pointer rounded-[10px] px-4 py-2.5 text-[15px]"
            >
              {plan === "personal" ? `Request ${cleanHandle}.turbostart.dev` : "Request team setup"}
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
