import { useCallback, useEffect, useState } from "react";
import {
  type OnboardingStatus,
  type OnboardingView,
  type RecoveryAction,
  fetchOnboardingStatus,
  triggerOnboardingAction,
} from "../api.ts";
import {
  ArrowUpRightIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  HeartPulseIcon,
  PhoneIcon,
  RefreshIcon,
  RewindIcon,
} from "./Icons.tsx";
import { QrCode } from "./QrCode.tsx";

const IOS_APP_URL = "https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824";
const ANDROID_APP_URL = "https://play.google.com/store/apps/details?id=com.t3tools.t3code";

interface OnboardingPageProps {
  readonly id: string;
  readonly token: string;
  readonly stripeSessionId?: string;
  readonly onBackHome: () => void;
  readonly onOpenDashboard: () => void;
}

const PROGRESS_STEPS: ReadonlyArray<{
  readonly key: OnboardingStatus;
  readonly label: string;
  readonly detail: string;
}> = [
  {
    key: "creating_sprite",
    label: "Create private server",
    detail: "Setting up your private disk",
  },
  {
    key: "bootstrapping",
    label: "Install official T3 Code",
    detail: "Downloading T3 Code and preparing your workspace",
  },
  {
    key: "starting_t3",
    label: "Start T3 Code and save a snapshot",
    detail: "Checking server health and saving a recovery point",
  },
  {
    key: "ready",
    label: "Ready to connect",
    detail: "Preparing your QR code and server address",
  },
];

const STEP_RANK: Record<OnboardingStatus, number> = {
  awaiting_payment: -1,
  creating_sprite: 0,
  bootstrapping: 1,
  starting_t3: 2,
  ready: 3,
  failed: -1,
};

function inferCompletedBeforeFailure(session: OnboardingView): number {
  if (session.baselineCheckpointId) return 3;
  if (session.t3Version) return 2;
  if (session.spriteName) return 1;
  return 0;
}

function formatElapsed(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function OnboardingPage({
  id,
  token,
  stripeSessionId,
  onBackHome,
  onOpenDashboard,
}: OnboardingPageProps) {
  const [session, setSession] = useState<OnboardingView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pollTrigger, setPollTrigger] = useState(0);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [copiedKey, setCopiedKey] = useState<"url" | "pair" | null>(null);
  const [busyAction, setBusyAction] = useState<RecoveryAction | null>(null);
  const [actionNotice, setActionNotice] = useState<{
    readonly ok: boolean;
    readonly text: string;
  } | null>(null);

  const pollOnce = useCallback(async () => {
    try {
      const next = await fetchOnboardingStatus({ id, token, stripeSessionId });
      setSession(next);
      setLoadError(null);
      return next;
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "Could not reach turbostart.");
      return null;
    }
  }, [id, token, stripeSessionId]);

  useEffect(() => {
    let active = true;
    let timer: number | undefined;

    async function loop() {
      const next = await pollOnce();
      if (!active) return;
      if (!next || (next.status !== "ready" && next.status !== "failed")) {
        timer = window.setTimeout(() => {
          void loop();
        }, 800);
      }
    }

    void loop();
    return () => {
      active = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [pollOnce, pollTrigger]);

  const isProvisioning =
    session !== null && session.status !== "ready" && session.status !== "failed";

  useEffect(() => {
    if (!isProvisioning) return;
    const startMs = Date.now();
    const interval = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - startMs) / 1000));
    }, 1000);
    return () => window.clearInterval(interval);
  }, [isProvisioning]);

  useEffect(() => {
    if (!copiedKey) return;
    const timer = window.setTimeout(() => setCopiedKey(null), 1500);
    return () => window.clearTimeout(timer);
  }, [copiedKey]);

  function copyValue(value: string, key: "url" | "pair") {
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(value);
    }
    setCopiedKey(key);
  }

  async function runAction(action: RecoveryAction) {
    if (busyAction) return;
    setBusyAction(action);
    setActionNotice(null);
    try {
      const result = await triggerOnboardingAction({ id, token, action });
      setSession(result.session);
      setActionNotice({ ok: result.ok, text: result.message });
      if (action === "retry") {
        setElapsedSec(0);
        setPollTrigger((n) => n + 1);
      }
    } catch (error) {
      setActionNotice({
        ok: false,
        text: error instanceof Error ? error.message : "Action failed.",
      });
    } finally {
      setBusyAction(null);
    }
  }

  const currentRank = session
    ? session.status === "failed"
      ? inferCompletedBeforeFailure(session)
      : STEP_RANK[session.status]
    : 0;
  const progressFraction =
    session?.status === "ready"
      ? 1
      : session?.status === "failed"
        ? Math.max(0.25, currentRank / PROGRESS_STEPS.length)
        : Math.max(0, Math.min(0.92, (currentRank + 0.5) / PROGRESS_STEPS.length));

  return (
    <section className="mx-auto max-w-[870px] pt-5 pb-14 sm:pt-10">
      <div className="flex items-center justify-between gap-4">
        <button
          type="button"
          onClick={onBackHome}
          className="btn-ghost -ml-2 h-8 shrink-0 cursor-pointer px-2 text-xs"
        >
          ← Back
        </button>
        {session && session.status !== "ready" && (
          <span className="truncate font-mono text-xs text-[var(--ink-muted)]">
            {session.publicUrl}
          </span>
        )}
      </div>

      {!session && !loadError && (
        <div className="flex min-h-[30vh] items-center justify-center py-12">
          <p aria-live="polite" className="tui-label inline-flex items-center">
            Checking server status…
          </p>
        </div>
      )}

      {loadError && !session && (
        <div className="mt-8">
          <h1 className="font-display text-xl text-[var(--ink-primary)]">
            Could not open this setup link
          </h1>
          <p className="mt-2 text-sm text-[var(--ink-secondary)]">{loadError}</p>
        </div>
      )}

      {session && session.status !== "ready" && (
        <div className="mx-auto mt-8 max-w-[620px]">
          <div className="h-[2px] w-full bg-[var(--surface-recessed)]">
            <div
              className="progress-bar-fill h-full w-full"
              style={{
                transform: `scaleX(${progressFraction})`,
                backgroundColor: session.status === "failed" ? "var(--danger)" : "var(--signal)",
              }}
            />
          </div>

          <div className="pt-8">
            <div className="flex flex-wrap items-baseline justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2.5">
                <h1 className="font-display text-[28px] leading-tight text-[var(--ink-primary)]">
                  {session.status === "failed"
                    ? "Server setup ran into an error"
                    : session.status === "awaiting_payment"
                      ? "Confirming checkout"
                      : "Setting up your server"}
                </h1>
                {session.status === "failed" ? (
                  <span className="badge badge-error">Failed</span>
                ) : (
                  <span className="badge badge-warning">Provisioning</span>
                )}
              </div>

              <div className="flex items-center gap-3 font-mono text-xs text-[var(--ink-muted)]">
                {session.spriteName && <span>{session.spriteName}</span>}
                {isProvisioning && (
                  <span className="tabular-nums">{formatElapsed(elapsedSec)}</span>
                )}
              </div>
            </div>

            <p className="mt-2.5 max-w-[56ch] text-sm text-[var(--ink-secondary)]">
              {session.status === "failed"
                ? "Retry setup to continue from where it stopped."
                : "Setup continues in the background. You can close this tab and return to this link later."}
            </p>

            <ol className="mt-8 space-y-5">
              {PROGRESS_STEPS.map((step, index) => {
                const done = currentRank > index;
                const failedHere = session.status === "failed" && currentRank === index;
                const active = isProvisioning && currentRank === index;
                return (
                  <li key={step.key} className="flex items-start gap-3.5 text-sm">
                    <span
                      className={`flex size-6 shrink-0 items-center justify-center rounded-sm font-mono text-xs ${
                        done
                          ? "bg-[var(--signal-bg)] text-[var(--signal-fg)]"
                          : failedHere
                            ? "bg-[var(--danger-bg)] text-[var(--danger-fg)]"
                            : active
                              ? "bg-[var(--btn-bg)] text-[var(--btn-fg)]"
                              : "bg-[var(--surface-recessed)] text-[var(--ink-muted)]"
                      }`}
                    >
                      {done ? <CheckIcon /> : failedHere ? "!" : index + 1}
                    </span>

                    <div className="min-w-0">
                      <div
                        className={
                          done || active || failedHere
                            ? "font-medium text-[var(--ink-primary)]"
                            : "text-[var(--ink-muted)]"
                        }
                      >
                        {step.label}
                      </div>
                      {active && (
                        <p className="mt-1 text-[13px] text-[var(--ink-muted)]">{step.detail}</p>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>

            {session.status === "failed" && (
              <div className="mt-6 space-y-4">
                {session.errorDetail && (
                  <pre
                    role="alert"
                    className="surface-well overflow-x-auto p-3.5 font-mono text-xs leading-relaxed"
                    style={{ color: "var(--danger-fg)" }}
                  >
                    {session.errorDetail}
                  </pre>
                )}
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void runAction("retry")}
                  className="btn-primary h-9 cursor-pointer px-4 text-xs disabled:opacity-60"
                >
                  Retry setup
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {session && session.status === "ready" && (
        <div className="ready mt-5 space-y-10">
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--signal-fg)]">
                  <i className="size-1.5 rounded-full bg-[var(--signal)]" />
                  Live
                </span>
                <span className="truncate font-mono text-[13px] font-medium text-[var(--ink-primary)]">
                  {session.publicUrl.replace(/^https?:\/\//, "")}
                </span>
                <button
                  type="button"
                  onClick={() => copyValue(session.publicUrl, "url")}
                  aria-label={copiedKey === "url" ? "Copied address" : "Copy server address"}
                  className="btn-ghost h-8 w-8 shrink-0 cursor-pointer justify-center"
                >
                  {copiedKey === "url" ? (
                    <CheckIcon className="size-4 text-[var(--signal)]" />
                  ) : (
                    <CopyIcon />
                  )}
                </button>
              </div>

              <span className="font-mono text-xs text-[var(--ink-muted)]">
                {session.t3Version ?? "Official T3 Code"}
              </span>
            </div>

            <div className="pairing-panel">
              <div className="pairing-code">
                {session.pairing ? (
                  <QrCode value={session.pairing.pairUrl} size={208} />
                ) : (
                  <p className="tui-label">Select New QR code to pair a device</p>
                )}
              </div>

              <div className="flex min-w-0 flex-col justify-between">
                <div>
                  <h1 className="font-display text-[28px] leading-tight text-[var(--ink-primary)]">
                    Your workspace is ready.
                  </h1>
                  <p className="mt-2 max-w-[48ch] text-sm leading-relaxed text-[var(--ink-secondary)]">
                    {session.pairing
                      ? "Scan the code with your phone or open T3 Code below. Sign in with Claude, Codex, or Gemini to start your first task."
                      : "Generate a pairing code to connect T3 Code on your phone or in your browser."}
                  </p>

                  <div className="pairing-actions">
                    {session.pairing && (
                      <>
                        <a
                          href={session.pairing.mobileAppLink}
                          className="btn-primary inline-flex h-9 items-center px-3.5 text-xs no-underline"
                        >
                          <PhoneIcon /> Mobile app
                        </a>
                        <a
                          href={session.pairing.pairUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="btn-secondary inline-flex h-9 items-center px-3.5 text-xs no-underline"
                        >
                          Web app <ArrowUpRightIcon />
                        </a>
                        <button
                          type="button"
                          onClick={() => copyValue(session.pairing!.pairUrl, "pair")}
                          className="btn-ghost h-9 cursor-pointer gap-1.5 px-2 text-xs"
                        >
                          <CopyIcon /> {copiedKey === "pair" ? "Copied" : "Copy link"}
                        </button>
                      </>
                    )}
                  </div>
                </div>

                <div className="mt-5 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-[var(--ink-muted)]">
                  <div className="flex items-center gap-3.5">
                    <span>Get T3 Code</span>
                    <a href={IOS_APP_URL} target="_blank" rel="noreferrer" className="text-link">
                      App Store
                    </a>
                    <a
                      href={ANDROID_APP_URL}
                      target="_blank"
                      rel="noreferrer"
                      className="text-link"
                    >
                      Google Play
                    </a>
                  </div>

                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void runAction("pair")}
                    className="btn-ghost h-8 cursor-pointer gap-1.5 text-xs disabled:opacity-60"
                  >
                    <RefreshIcon /> New QR code
                  </button>
                </div>
              </div>
            </div>
          </div>

          <div className="hairline-t pt-6">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-[var(--ink-primary)]">
                  Server controls
                </h2>
                <p className="mt-1 text-[13px] text-[var(--ink-secondary)]">
                  Manage servers, teammates, and billing in your{" "}
                  <button
                    type="button"
                    onClick={onOpenDashboard}
                    className="cursor-pointer font-medium text-[var(--ink-primary)] underline decoration-[var(--border-strong)] underline-offset-4"
                  >
                    turbostart dashboard
                  </button>
                  .
                </p>
              </div>
              {session.baselineCheckpointId && (
                <span className="max-w-full truncate font-mono text-xs text-[var(--ink-muted)]">
                  Snapshot {session.baselineCheckpointId}
                </span>
              )}
            </div>

            <div className="mt-5 grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
              {(
                [
                  { id: "health", icon: HeartPulseIcon, label: "Check health" },
                  { id: "restart", icon: RefreshIcon, label: "Restart T3" },
                  { id: "update", icon: DownloadIcon, label: "Update T3" },
                  { id: "rollback", icon: RewindIcon, label: "Restore snapshot" },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void runAction(item.id)}
                  className="btn-secondary h-9 cursor-pointer px-1 text-xs disabled:opacity-60 sm:px-3"
                >
                  <item.icon />
                  {item.label}
                </button>
              ))}
            </div>

            {actionNotice && (
              <p
                role="status"
                className="mt-4 font-mono text-xs tabular-nums"
                style={{ color: actionNotice.ok ? "var(--signal-fg)" : "var(--danger-fg)" }}
              >
                {actionNotice.text}
              </p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
