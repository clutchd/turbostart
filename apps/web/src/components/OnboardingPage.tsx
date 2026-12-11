import { useCallback, useEffect, useState } from "react";
import {
  type OnboardingStatus,
  type OnboardingView,
  type RecoveryAction,
  fetchOnboardingStatus,
  triggerOnboardingAction,
} from "../api.ts";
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
    detail: "Allocating an isolated Fly Sprite with persistent storage",
  },
  {
    key: "bootstrapping",
    label: "Install official T3 Code",
    detail: "Downloading upstream t3 and initializing your workspace",
  },
  {
    key: "starting_t3",
    label: "Start service and recovery snapshot",
    detail: "Booting T3 Code, verifying health, and saving your baseline snapshot",
  },
  {
    key: "ready",
    label: "Ready to connect",
    detail: "Minting your pairing QR code and routing your custom link",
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
        : Math.min(0.92, (currentRank + 0.5) / PROGRESS_STEPS.length);

  return (
    <section className="pt-10 pb-14 sm:pt-14">
      <div className="flex items-center justify-between gap-4">
        <button
          type="button"
          onClick={onBackHome}
          className="btn-ghost cursor-pointer rounded-[8px] px-2.5 py-1.5 text-[14px]"
        >
          ← Back
        </button>
        {session && (
          <span className="font-mono text-[13px] text-[var(--ink-muted)]">{session.publicUrl}</span>
        )}
      </div>

      {!session && !loadError && (
        <div className="surface-card mt-8 flex items-center gap-3 rounded-[14px] p-6">
          <span className="spinner-ring shrink-0" aria-hidden="true" />
          <span className="text-[14px] text-[var(--ink-secondary)]">
            Loading your server status…
          </span>
        </div>
      )}

      {loadError && !session && (
        <div className="surface-card mt-8 rounded-[14px] p-6 sm:p-8">
          <h1 className="text-[22px] font-semibold text-[var(--ink-primary)]">
            Could not open this setup link.
          </h1>
          <p className="mt-2 text-[15px] text-[var(--ink-secondary)]">{loadError}</p>
        </div>
      )}

      {session && session.status !== "ready" && (
        <div className="surface-card mt-8 overflow-hidden rounded-[14px]">
          {/* GPU-composited progress bar across top edge */}
          <div className="h-[2px] w-full bg-[var(--surface-recessed)]">
            <div
              className="progress-bar-fill h-full w-full"
              style={{
                transform: `scaleX(${progressFraction})`,
                backgroundColor:
                  session.status === "failed" ? "var(--danger)" : "var(--ink-primary)",
              }}
            />
          </div>

          <div className="p-6 sm:p-8">
            <div className="flex flex-wrap items-baseline justify-between gap-3">
              <div className="flex items-center gap-3">
                {isProvisioning && <span className="spinner-ring shrink-0" aria-hidden="true" />}
                <h1 className="text-[22px] leading-[1.2] font-semibold tracking-[-0.02em] text-[var(--ink-primary)] sm:text-[26px]">
                  {session.status === "failed"
                    ? "Server setup ran into an error."
                    : session.status === "awaiting_payment"
                      ? "Confirming checkout…"
                      : `Setting up ${session.handle}.turbostart.dev`}
                </h1>
              </div>

              <div className="flex items-center gap-3 font-mono text-[12px] text-[var(--ink-muted)]">
                {session.spriteName && <span>{session.spriteName}</span>}
                {isProvisioning && (
                  <span className="tabular-nums">{formatElapsed(elapsedSec)}</span>
                )}
              </div>
            </div>

            <p className="mt-2.5 max-w-[56ch] text-[15px] text-[var(--ink-secondary)]">
              {session.status === "failed"
                ? "Nothing was lost. Retry below and setup picks up cleanly from where it stopped."
                : "Usually ready in a few seconds. You can close this tab and come back anytime. Setup keeps running in the background."}
            </p>

            <ol className="mt-7 space-y-4">
              {PROGRESS_STEPS.map((step, index) => {
                const done = currentRank > index;
                const failedHere = session.status === "failed" && currentRank === index;
                const active = isProvisioning && currentRank === index;
                return (
                  <li key={step.key} className="flex items-start gap-3.5 text-[14px]">
                    <span
                      className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full font-mono text-[11px]"
                      style={{
                        backgroundColor: done
                          ? "var(--signal-tint)"
                          : failedHere
                            ? "color-mix(in oklch, var(--danger) 16%, transparent)"
                            : "transparent",
                        color: done
                          ? "var(--signal)"
                          : failedHere
                            ? "var(--danger)"
                            : "var(--ink-muted)",
                        boxShadow:
                          done || active || failedHere
                            ? "none"
                            : "inset 0 0 0 1px var(--border-strong)",
                      }}
                    >
                      {done ? (
                        "✓"
                      ) : active ? (
                        <span className="spinner-ring" aria-hidden="true" />
                      ) : failedHere ? (
                        "!"
                      ) : (
                        index + 1
                      )}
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
                        <p className="mt-0.5 text-[13px] text-[var(--ink-muted)]">{step.detail}</p>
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
                    className="overflow-x-auto rounded-[8px] bg-[var(--surface-recessed)] p-3.5 font-mono text-[12px] leading-[1.5]"
                    style={{ color: "var(--danger)" }}
                  >
                    {session.errorDetail}
                  </pre>
                )}
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void runAction("retry")}
                  className="btn-primary cursor-pointer rounded-[10px] px-4 py-2.5 text-[14px] disabled:opacity-60"
                >
                  {busyAction === "retry" ? "Retrying…" : "Retry setup"}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {session && session.status === "ready" && (
        <div className="mt-8 space-y-6">
          <div className="surface-card rounded-[16px] p-[6px]">
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
              <div className="flex items-center gap-2.5">
                <span
                  className="h-2 w-2 rounded-full"
                  style={{ backgroundColor: "var(--signal)" }}
                />
                <span className="font-mono text-[13px] font-medium text-[var(--ink-primary)]">
                  {session.publicUrl}
                </span>
                <button
                  type="button"
                  onClick={() => copyValue(session.publicUrl, "url")}
                  className="btn-ghost cursor-pointer rounded-[6px] px-2 py-1 font-mono text-[12px]"
                >
                  {copiedKey === "url" ? (
                    <span style={{ color: "var(--signal)" }}>Copied</span>
                  ) : (
                    "Copy"
                  )}
                </button>
              </div>

              <span className="font-mono text-[12px] text-[var(--ink-muted)]">
                {session.t3Version ?? "official t3"}
              </span>
            </div>

            <div className="grid gap-[6px] rounded-[10px] bg-[var(--surface-recessed)] p-[6px] md:grid-cols-[auto_1fr]">
              <div className="flex flex-col items-center justify-center rounded-[6px] bg-[var(--surface-elevated)] p-6">
                {session.pairing ? (
                  <QrCode value={session.pairing.pairUrl} size={196} />
                ) : (
                  <p className="text-[13px] text-[var(--ink-muted)]">No pairing token yet.</p>
                )}
              </div>

              <div className="flex flex-col justify-between rounded-[6px] bg-[var(--surface-elevated)] p-6">
                <div>
                  <h1 className="text-[24px] leading-[1.2] font-semibold tracking-[-0.02em] text-[var(--ink-primary)]">
                    Your server is live.
                  </h1>
                  <p className="mt-2 max-w-[48ch] text-[15px] leading-[1.55] text-[var(--ink-secondary)]">
                    Scan this QR code with your phone camera or inside the official T3 Code app,
                    then sign in with your own Claude, Codex, or Gemini account.
                  </p>

                  <div className="mt-5 flex flex-wrap gap-2.5">
                    {session.pairing && (
                      <>
                        <a
                          href={session.pairing.mobileAppLink}
                          className="btn-primary inline-flex items-center rounded-[10px] px-4 py-2.5 text-[14px] no-underline"
                        >
                          Open mobile app
                        </a>
                        <a
                          href={session.pairing.pairUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="btn-secondary inline-flex items-center rounded-[10px] px-4 py-2.5 text-[14px] no-underline"
                        >
                          Open web app
                        </a>
                        <button
                          type="button"
                          onClick={() => copyValue(session.pairing!.pairUrl, "pair")}
                          className="btn-secondary cursor-pointer rounded-[10px] px-4 py-2.5 text-[14px]"
                        >
                          {copiedKey === "pair" ? "Copied pair link" : "Copy pair link"}
                        </button>
                      </>
                    )}
                  </div>
                </div>

                <div className="hairline-t mt-6 flex flex-wrap items-center justify-between gap-3 pt-4 text-[13px] text-[var(--ink-muted)]">
                  <div className="flex items-center gap-3.5">
                    <span>Get official app:</span>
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
                    className="btn-ghost cursor-pointer rounded-[6px] px-2.5 py-1 text-[13px]"
                  >
                    {busyAction === "pair" ? "Minting…" : "New QR code"}
                  </button>
                </div>
              </div>
            </div>
          </div>

          <div className="surface-card rounded-[14px] p-6">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <h2 className="text-[16px] font-semibold text-[var(--ink-primary)]">
                  Server controls
                </h2>
                <p className="mt-1 text-[14px] text-[var(--ink-secondary)]">
                  Manage servers, teams, metrics, and billing anytime from your{" "}
                  <button
                    type="button"
                    onClick={onOpenDashboard}
                    className="cursor-pointer text-[var(--ink-primary)] underline decoration-[var(--border-strong)] underline-offset-4"
                  >
                    turbostart dashboard
                  </button>
                  .
                </p>
              </div>
              {session.baselineCheckpointId && (
                <span className="font-mono text-[12px] text-[var(--ink-muted)]">
                  baseline: {session.baselineCheckpointId}
                </span>
              )}
            </div>

            <div className="mt-4 flex flex-wrap gap-2.5">
              {(
                [
                  { id: "health", label: "Check health" },
                  { id: "restart", label: "Restart T3" },
                  { id: "update", label: "Update T3" },
                  { id: "rollback", label: "Rewind to baseline" },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void runAction(item.id)}
                  className="btn-secondary cursor-pointer rounded-[8px] px-3.5 py-2 text-[13px] disabled:opacity-60"
                >
                  {busyAction === item.id ? "Working…" : item.label}
                </button>
              ))}
            </div>

            {actionNotice && (
              <p
                role="status"
                className="mt-4 font-mono text-[13px] tabular-nums"
                style={{ color: actionNotice.ok ? "var(--signal)" : "var(--danger)" }}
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
