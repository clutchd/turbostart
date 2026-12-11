import { validateHandle } from "@turbostart/core";
import { useState } from "react";

const IOS_APP_URL = "https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824";
const ANDROID_APP_URL = "https://play.google.com/store/apps/details?id=com.t3tools.t3code";

interface OnboardingModalProps {
  readonly open: boolean;
  readonly initialHandle: string;
  readonly initialPlan: "personal" | "business";
  readonly onClose: () => void;
}

export function OnboardingModal({
  open,
  initialHandle,
  initialPlan,
  onClose,
}: OnboardingModalProps) {
  const [handleInput, setHandleInput] = useState(initialHandle);
  const [plan, setPlan] = useState<"personal" | "business">(initialPlan);
  const [email, setEmail] = useState("");
  const [teamSize, setTeamSize] = useState("10");

  if (!open) return null;

  const check = validateHandle(handleInput);
  const cleanHandle = check.ok ? check.handle : "yourname";
  const subject =
    plan === "personal"
      ? `turbostart early access — ${cleanHandle}.turbostart.dev ($15/mo)`
      : `turbostart for Teams — ${teamSize} hosted T3 Code servers`;

  const bodyLines =
    plan === "personal"
      ? [
          `Hi William,`,
          ``,
          `I'd like to set up a personal hosted T3 Code server on turbostart ($15/mo):`,
          `- Preferred link: https://${cleanHandle}.turbostart.dev`,
          `- Email: ${email || "(replying from this address)"}`,
        ]
      : [
          `Hi William,`,
          ``,
          `I'd like to roll out hosted T3 Code servers for my team on turbostart:`,
          `- Organization / link prefix: ${cleanHandle}`,
          `- Approximate servers needed: ${teamSize}`,
          `- Contact email: ${email || "(replying from this address)"}`,
        ];

  const mailtoHref = `mailto:william@clutchd.com?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(bodyLines.join("\n"))}`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="onboarding-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-[480px] rounded-[6px] border border-[var(--border-strong)] bg-[var(--surface)] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[var(--border)] px-5 py-4">
          <div className="flex items-center gap-2">
            <span className="h-2 w-2 rounded-full bg-[var(--signal)]" />
            <h2 id="onboarding-title" className="text-[15px] font-semibold text-[var(--ink)]">
              Reserve your turbostart server
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-[4px] border border-[var(--border)] px-2 py-0.5 font-mono text-[12px] text-[var(--ink-muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--ink)]"
          >
            esc
          </button>
        </div>

        <div className="space-y-4 p-5">
          {/* Plan toggle */}
          <div className="grid grid-cols-2 rounded-[4px] border border-[var(--border)] bg-[var(--surface-subtle)] p-1">
            <button
              type="button"
              onClick={() => setPlan("personal")}
              className={`cursor-pointer rounded-[3px] px-3 py-1.5 text-[13px] font-medium transition ${
                plan === "personal"
                  ? "bg-[var(--surface)] text-[var(--ink)] shadow-xs"
                  : "text-[var(--ink-muted)] hover:text-[var(--ink)]"
              }`}
            >
              Personal · $15/mo
            </button>
            <button
              type="button"
              onClick={() => setPlan("business")}
              className={`cursor-pointer rounded-[3px] px-3 py-1.5 text-[13px] font-medium transition ${
                plan === "business"
                  ? "bg-[var(--surface)] text-[var(--ink)] shadow-xs"
                  : "text-[var(--ink-muted)] hover:text-[var(--ink)]"
              }`}
            >
              Business · Multi-VM
            </button>
          </div>

          {/* Handle field */}
          <div>
            <label
              htmlFor="modal-handle"
              className="block font-mono text-[11px] uppercase tracking-[0.1em] text-[var(--ink-muted)]"
            >
              {plan === "personal" ? "Your private link" : "Organization name"}
            </label>
            <div className="mt-1.5 flex items-center rounded-[4px] border border-[var(--border-strong)] bg-[var(--surface-subtle)] px-3 py-2 font-mono text-[13px]">
              <span className="text-[var(--ink-muted)]">https://</span>
              <input
                id="modal-handle"
                type="text"
                value={handleInput}
                onChange={(e) => setHandleInput(e.target.value)}
                placeholder="yourname"
                className="min-w-0 flex-1 bg-transparent font-medium text-[var(--ink)] outline-none"
              />
              <span className="text-[var(--ink-muted)]">.turbostart.dev</span>
            </div>
            {handleInput.trim().length > 0 && !check.ok && (
              <p className="mt-1 font-mono text-[11px] text-[var(--danger)]">{check.reason}</p>
            )}
          </div>

          {/* Email field */}
          <div>
            <label
              htmlFor="modal-email"
              className="block font-mono text-[11px] uppercase tracking-[0.1em] text-[var(--ink-muted)]"
            >
              Your email
            </label>
            <input
              id="modal-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@company.com"
              className="mt-1.5 w-full rounded-[4px] border border-[var(--border-strong)] bg-[var(--surface-subtle)] px-3 py-2 text-[14px] text-[var(--ink)] outline-none placeholder:text-[var(--ink-muted)]"
            />
          </div>

          {plan === "business" && (
            <div>
              <label
                htmlFor="modal-seats"
                className="block font-mono text-[11px] uppercase tracking-[0.1em] text-[var(--ink-muted)]"
              >
                Approximate servers needed
              </label>
              <input
                id="modal-seats"
                type="number"
                min={2}
                max={1000}
                value={teamSize}
                onChange={(e) => setTeamSize(e.target.value)}
                className="mt-1.5 w-full rounded-[4px] border border-[var(--border-strong)] bg-[var(--surface-subtle)] px-3 py-2 font-mono text-[13px] text-[var(--ink)] outline-none"
              />
            </div>
          )}

          <div className="rounded-[4px] border border-[var(--border)] bg-[var(--surface-subtle)] p-3.5 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
            Self-serve Stripe checkout is finishing final testing right now. Send your reservation
            and we&apos;ll spin up{" "}
            <span className="font-mono text-[var(--ink)]">{cleanHandle}.turbostart.dev</span> and
            email your pairing QR code directly.
          </div>

          <a
            href={mailtoHref}
            className="flex w-full items-center justify-center rounded-[4px] bg-[var(--btn-bg)] px-4 py-2.5 text-[14px] font-medium text-[var(--btn-fg)] transition hover:bg-[var(--btn-hover)]"
          >
            {plan === "personal"
              ? `Request ${cleanHandle}.turbostart.dev →`
              : "Request team onboarding →"}
          </a>

          <div className="flex items-center justify-between border-t border-[var(--border)] pt-3 text-[12px] text-[var(--ink-muted)]">
            <span>Get the official T3 Code app:</span>
            <div className="flex items-center gap-3 font-mono text-[12px]">
              <a
                href={IOS_APP_URL}
                target="_blank"
                rel="noreferrer"
                className="underline decoration-[var(--border-strong)] underline-offset-4 hover:text-[var(--ink)]"
              >
                iOS
              </a>
              <a
                href={ANDROID_APP_URL}
                target="_blank"
                rel="noreferrer"
                className="underline decoration-[var(--border-strong)] underline-offset-4 hover:text-[var(--ink)]"
              >
                Android
              </a>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
