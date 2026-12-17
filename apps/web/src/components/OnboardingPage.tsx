import { T3_RELEASE } from "@turbostart/core";
import * as Match from "effect/Match";
import { useEffect, useState } from "react";
import {
  InvalidSetupLinkError,
  PendingCheckoutError,
  type OnboardingStatus,
  type OnboardingView,
  type RecoveryAction,
  fetchOnboardingStatus,
  isCanaryHost,
  triggerOnboardingAction,
} from "../api.ts";
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  HeartPulseIcon,
  RefreshIcon,
  RewindIcon,
} from "./Icons.tsx";
import { AppDownload, PairingPanel } from "./PairingPanel.tsx";

interface OnboardingPageProps {
  readonly id: string;
  readonly token: string;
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
    label: "Start T3 Code",
    detail: "Checking server health and saving a recovery point",
  },
  {
    key: "ready",
    label: "Ready to connect",
    detail: "Preparing your private link",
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

export function OnboardingPage({ id, token, onBackHome, onOpenDashboard }: OnboardingPageProps) {
  const [session, setSession] = useState<OnboardingView | null>(null);
  const [loadError, setLoadError] = useState<Error | null>(null);
  const [pollTrigger, setPollTrigger] = useState(0);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [copied, setCopied] = useState(false);
  const [busyAction, setBusyAction] = useState<RecoveryAction | null>(null);
  const [actionNotice, setActionNotice] = useState<{
    readonly ok: boolean;
    readonly text: string;
  } | null>(null);

  useEffect(() => {
    let active = true;
    let waiting = false;
    let timer: number | undefined;
    let failures = 0;

    async function checkStatus() {
      if (!active || waiting || document.hidden) return;
      window.clearTimeout(timer);
      waiting = true;
      try {
        const next = await fetchOnboardingStatus({ id, token });
        if (!active) return;
        setSession(next);
        setLoadError(null);
        if (next.status === "ready" || next.status === "failed") {
          active = false;
          return;
        }
        failures = 0;
      } catch (error) {
        if (!active) return;
        if (error instanceof InvalidSetupLinkError) {
          setLoadError(error);
          setSession(null);
          active = false;
          return;
        }
        failures++;
        setLoadError(error instanceof Error ? error : new Error("Could not reach turbostart."));
      } finally {
        waiting = false;
      }
      timer = window.setTimeout(
        checkStatus,
        failures ? Math.min(15000, 1500 * 2 ** failures) : 1000,
      );
    }

    void checkStatus();
    document.addEventListener("visibilitychange", checkStatus);
    window.addEventListener("online", checkStatus);
    return () => {
      active = false;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", checkStatus);
      window.removeEventListener("online", checkStatus);
    };
  }, [id, token, pollTrigger]);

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
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function copyAddress(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      setActionNotice({ ok: false, text: "Select the server address to copy it manually." });
    }
  }

  async function runAction(action: RecoveryAction) {
    if (busyAction) return;
    if (
      action === "update" &&
      !window.confirm(
        "Check for T3 Code " +
          T3_RELEASE +
          "? An update saves a snapshot and briefly restarts the server.",
      )
    )
      return;
    setBusyAction(action);
    setActionNotice(null);
    try {
      const result = await triggerOnboardingAction({ id, token, action });
      setSession(result.session);
      if (!result.ok || action !== "retry") {
        setActionNotice({ ok: result.ok, text: result.message });
      }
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
  const progressFraction = Match.value(session?.status).pipe(
    Match.when("ready", () => 1),
    Match.when("failed", () => Math.max(0.25, currentRank / PROGRESS_STEPS.length)),
    Match.orElse(() => Math.max(0, Math.min(0.92, (currentRank + 0.5) / PROGRESS_STEPS.length))),
  );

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

      {loadError && (
        <div className="mx-auto mt-8 max-w-[620px]" role="status">
          {loadError instanceof InvalidSetupLinkError ? (
            <>
              <h1 className="font-display text-xl">Could not open this setup link</h1>
              <p className="mt-2 text-sm text-[var(--ink-secondary)]">{loadError.message}</p>
              <button
                type="button"
                onClick={onOpenDashboard}
                className="btn-primary mt-5 min-h-11 cursor-pointer px-4"
              >
                Open dashboard
              </button>
            </>
          ) : (
            <>
              <p className="text-sm text-[var(--ink-secondary)]">
                {loadError instanceof PendingCheckoutError
                  ? "Waiting for checkout confirmation. We’ll check again automatically."
                  : "Can’t reach your workspace right now. We’ll keep trying."}
              </p>
              <button
                type="button"
                onClick={() => setPollTrigger((n) => n + 1)}
                className="text-link min-h-11 cursor-pointer text-sm"
              >
                Check now
              </button>
            </>
          )}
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
                  {Match.value(session.status).pipe(
                    Match.when("failed", () => "Server setup ran into an error"),
                    Match.when("awaiting_payment", () => "Confirming checkout"),
                    Match.orElse(() => "Setting up your server"),
                  )}
                </h1>
                {session.status === "failed" ? (
                  <span className="badge badge-error">Failed</span>
                ) : (
                  <span className="badge badge-warning">In progress</span>
                )}
              </div>

              <div className="flex items-center gap-3 font-mono text-xs text-[var(--ink-muted)]">
                {isProvisioning && (
                  <span className="tabular-nums">{formatElapsed(elapsedSec)}</span>
                )}
              </div>
            </div>

            <p className="mt-2.5 max-w-[56ch] text-sm text-[var(--ink-secondary)]">
              {session.status === "failed"
                ? "Retry setup to continue from where it stopped."
                : "Setup continues in the background. You can return to this page anytime."}
            </p>
            {isProvisioning && !isCanaryHost() && (
              <p className="mt-3 text-sm leading-relaxed text-[var(--ink-secondary)]">
                While you wait, install T3 Code from <AppDownload />. Come back here to connect.
              </p>
            )}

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
                  className="btn-primary min-h-11 cursor-pointer px-4 text-sm disabled:opacity-60"
                >
                  {busyAction === "retry" ? "Retrying…" : "Retry setup"}
                </button>
                {actionNotice && !actionNotice.ok && (
                  <p role="alert" className="text-sm text-[var(--danger-fg)]">
                    {actionNotice.text}
                  </p>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {session && session.status === "ready" && (
        <div className="ready mt-5 space-y-7">
          <div>
            <div className="flex min-w-0 items-center gap-2.5">
              <i className="size-1.5 shrink-0 rounded-full bg-[var(--signal)]" />
              <span className="font-mono text-[13px] font-medium wrap-anywhere text-[var(--ink-primary)]">
                {session.publicUrl.replace(/^https?:\/\//, "")}
              </span>
            </div>

            <PairingPanel
              key={session.pairing?.expiresAt}
              setup
              pairing={session.pairing}
              refreshing={busyAction === "pair"}
              onRefresh={() => void runAction("pair")}
              onCopied={() => setActionNotice((notice) => (notice?.ok ? null : notice))}
            />
            {actionNotice && (
              <p
                role="status"
                className="mt-4 text-sm"
                style={{ color: actionNotice.ok ? "var(--signal-fg)" : "var(--danger-fg)" }}
              >
                {actionNotice.text}
              </p>
            )}
          </div>

          <div className="hairline-t pt-5">
            <h2 className="text-base font-semibold">Connect your AI account</h2>
            <p className="mt-2 max-w-[62ch] text-sm leading-relaxed text-[var(--ink-secondary)]">
              Open T3 Code, choose Claude, Codex or Gemini and sign in. Start a conversation to
              check that your account works.
            </p>
            <details className="mt-2 max-w-[62ch] text-sm leading-relaxed">
              <summary className="cursor-pointer py-2 font-medium">
                How do I connect another app?
              </summary>
              <p className="text-[var(--ink-secondary)]">
                Copy the MCP URL from the app you want to connect. In T3 Code, open{" "}
                <strong>MCP servers</strong>, choose <strong>Add server</strong> and paste the URL.
                Review the permissions before you approve access.
              </p>
              <p className="mt-2 text-[var(--ink-secondary)]">
                If T3 Code asks for a return address, copy the final address from your browser after
                approval, even if that page fails to load. Paste it only into the same T3 Code
                window and choose <strong>Finish sign-in</strong>.
              </p>
            </details>
            <button
              type="button"
              onClick={onOpenDashboard}
              className="text-link mt-2 min-h-11 cursor-pointer text-sm"
            >
              Manage workspace and billing
            </button>
          </div>

          <details className="hairline-t pt-3">
            <summary className="cursor-pointer py-3 text-sm font-medium">Server controls</summary>
            <div className="flex flex-wrap gap-3 font-mono text-xs text-[var(--ink-muted)]">
              <span>{session.t3Version ?? "Official T3 Code"}</span>
              {session.baselineCheckpointId && (
                <span className="max-w-full truncate">Snapshot {session.baselineCheckpointId}</span>
              )}
            </div>

            <button
              type="button"
              onClick={() => void copyAddress(session.publicUrl)}
              className="btn-ghost mt-2 min-h-11 cursor-pointer gap-2 text-[13px]"
            >
              {copied ? <CheckIcon /> : <CopyIcon />}
              {copied ? "Copied address" : "Copy server address"}
            </button>
            <div className="mt-3 grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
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
          </details>
        </div>
      )}
    </section>
  );
}
