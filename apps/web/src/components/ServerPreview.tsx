import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flashPressed, isEditableTarget } from "../keyboard.ts";

interface ServerPreviewProps {
  readonly handle: string;
  readonly shortcutsEnabled: boolean;
}

type PreviewTab = "connect" | "recover" | "logins";
type RecoveryKey = "restart" | "update" | "rollback";

const TABS: ReadonlyArray<{
  readonly id: PreviewTab;
  readonly label: string;
  readonly keyHint: string;
}> = [
  { id: "connect", label: "Connect", keyHint: "1" },
  { id: "recover", label: "Recover", keyHint: "2" },
  { id: "logins", label: "Logins", keyHint: "3" },
];

const RECOVERY_ACTIONS: Record<
  RecoveryKey,
  {
    readonly label: string;
    readonly keyHint: string;
    readonly shortcut: string;
    readonly command: string;
    readonly pendingText: string;
    readonly doneText: string;
    readonly durationMs: number;
  }
> = {
  restart: {
    label: "Restart T3",
    keyHint: "R",
    shortcut: "r",
    command: "restart",
    pendingText: "Restarting t3…",
    doneText: "Back online in 1.8 s.",
    durationMs: 420,
  },
  update: {
    label: "Update T3",
    keyHint: "U",
    shortcut: "u",
    command: "update",
    pendingText: "Updating t3…",
    doneText: "Updated to latest t3.",
    durationMs: 520,
  },
  rollback: {
    label: "Rewind disk",
    keyHint: "B",
    shortcut: "b",
    command: "rollback",
    pendingText: "Restoring snapshot…",
    doneText: "Rewound in 300 ms.",
    durationMs: 360,
  },
};

const PROVIDERS = [
  { name: "Claude", plan: "Pro or Max" },
  { name: "OpenAI", plan: "Plus or Pro (Codex)" },
  { name: "Google", plan: "Gemini" },
] as const;

const QR_SIZE = 15;

function isFinderCell(row: number, col: number): boolean | null {
  const corners: ReadonlyArray<readonly [number, number]> = [
    [0, 0],
    [0, QR_SIZE - 5],
    [QR_SIZE - 5, 0],
  ];
  for (const [r0, c0] of corners) {
    const dr = row - r0;
    const dc = col - c0;
    if (dr >= 0 && dr < 5 && dc >= 0 && dc < 5) {
      if (dr === 0 || dr === 4 || dc === 0 || dc === 4) return true;
      if (dr === 2 && dc === 2) return true;
      return false;
    }
    if (dr >= -1 && dr <= 5 && dc >= -1 && dc <= 5) {
      return false;
    }
  }
  return null;
}

function buildQrGrid(seedText: string): readonly boolean[] {
  let hash = 2166136261;
  for (let i = 0; i < seedText.length; i++) {
    hash ^= seedText.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const cells: boolean[] = [];
  for (let r = 0; r < QR_SIZE; r++) {
    for (let c = 0; c < QR_SIZE; c++) {
      const finder = isFinderCell(r, c);
      if (finder !== null) {
        cells.push(finder);
        continue;
      }
      hash ^= (r * 31 + c * 17) & 0xff;
      hash = Math.imul(hash, 16777619);
      cells.push(((hash >>> 16) & 1) === 1);
    }
  }
  return cells;
}

export function ServerPreview({ handle, shortcutsEnabled }: ServerPreviewProps) {
  const [activeTab, setActiveTab] = useState<PreviewTab>("connect");
  const [copied, setCopied] = useState(false);
  const [recoveryState, setRecoveryState] = useState<{
    readonly activeKey: RecoveryKey;
    readonly phase: "idle" | "running" | "done";
  }>({ activeKey: "restart", phase: "idle" });

  const copyButtonRef = useRef<HTMLButtonElement>(null);
  const tabRefs = useRef<Partial<Record<PreviewTab, HTMLButtonElement | null>>>({});
  const recoveryButtonRefs = useRef<Partial<Record<RecoveryKey, HTMLButtonElement | null>>>({});

  const host = `${handle}.turbostart.dev`;
  const url = `https://${host}`;
  const spriteName = `ts-${handle}`;
  const qrCells = useMemo(() => buildQrGrid(host), [host]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (recoveryState.phase !== "running") return;
    const action = RECOVERY_ACTIONS[recoveryState.activeKey];
    const timer = window.setTimeout(() => {
      setRecoveryState((prev) =>
        prev.activeKey === recoveryState.activeKey ? { ...prev, phase: "done" } : prev,
      );
    }, action.durationMs);
    return () => window.clearTimeout(timer);
  }, [recoveryState]);

  const handleCopyUrl = useCallback(() => {
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(url);
    }
    setCopied(true);
  }, [url]);

  const runRecoveryDemo = useCallback((key: RecoveryKey) => {
    setRecoveryState({ activeKey: key, phase: "running" });
  }, []);

  useEffect(() => {
    if (!shortcutsEnabled) return;

    function onKeyDown(e: KeyboardEvent) {
      if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      if (isEditableTarget(e.target)) return;

      const key = e.key.toLowerCase();
      if (key === "1") {
        setActiveTab("connect");
        return;
      }
      if (key === "2") {
        setActiveTab("recover");
        return;
      }
      if (key === "3") {
        setActiveTab("logins");
        return;
      }
      if (key === "c") {
        handleCopyUrl();
        flashPressed(copyButtonRef.current);
        return;
      }
      if (activeTab === "recover") {
        if (key === "r") {
          runRecoveryDemo("restart");
          flashPressed(recoveryButtonRefs.current.restart ?? null);
        } else if (key === "u") {
          runRecoveryDemo("update");
          flashPressed(recoveryButtonRefs.current.update ?? null);
        } else if (key === "b") {
          runRecoveryDemo("rollback");
          flashPressed(recoveryButtonRefs.current.rollback ?? null);
        }
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [shortcutsEnabled, activeTab, handleCopyUrl, runRecoveryDemo]);

  function handleTabListKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const idx = TABS.findIndex((t) => t.id === activeTab);
    let nextIdx = idx;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % TABS.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + TABS.length) % TABS.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = TABS.length - 1;
    else return;

    e.preventDefault();
    const nextTab = TABS[nextIdx];
    if (!nextTab) return;
    setActiveTab(nextTab.id);
    tabRefs.current[nextTab.id]?.focus();
  }

  const activeRecovery = RECOVERY_ACTIONS[recoveryState.activeKey];

  return (
    <div className="surface-card rounded-[16px] p-[6px]">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className="h-2 w-2 shrink-0 rounded-full"
            style={{ backgroundColor: "var(--signal)" }}
            aria-hidden="true"
          />
          <span className="truncate font-mono text-[13px] font-medium text-[var(--ink-primary)]">
            {url}
          </span>
          <button
            ref={copyButtonRef}
            type="button"
            onClick={handleCopyUrl}
            aria-label={copied ? "Copied server address" : "Copy server address (C)"}
            title="Copy address (C)"
            className="btn-ghost relative shrink-0 cursor-pointer rounded-[6px] px-2 py-1 font-mono text-[12px] before:absolute before:-inset-2"
          >
            {copied ? <span style={{ color: "var(--signal)" }}>Copied</span> : <span>Copy</span>}
          </button>
        </div>

        <div
          role="tablist"
          aria-label="Server views"
          onKeyDown={handleTabListKeyDown}
          className="flex items-center gap-1 rounded-[8px] bg-[var(--surface-recessed)] p-[3px]"
        >
          {TABS.map((tab) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  tabRefs.current[tab.id] = el;
                }}
                type="button"
                role="tab"
                tabIndex={selected ? 0 : -1}
                aria-selected={selected}
                title={`${tab.label} (${tab.keyHint})`}
                onClick={() => setActiveTab(tab.id)}
                className={`cursor-pointer whitespace-nowrap rounded-[5px] px-2.5 py-1 text-[13px] font-medium ${
                  selected
                    ? "tab-active"
                    : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Concentric nested body: outer 16px - padding 6px = 10px */}
      <div className="grid gap-[6px] rounded-[10px] bg-[var(--surface-recessed)] p-[6px] md:grid-cols-[1.35fr_0.65fr]">
        <div
          role="tabpanel"
          className="flex min-h-[208px] flex-col justify-between rounded-[6px] bg-[var(--surface-elevated)] p-5"
        >
          {activeTab === "connect" && (
            <div className="flex flex-col gap-5 sm:flex-row sm:items-center">
              <div
                className="pointer-events-none grid w-fit shrink-0 select-none gap-[2px] rounded-[8px] bg-[var(--surface-recessed)] p-3"
                style={{ gridTemplateColumns: `repeat(${QR_SIZE}, 5px)` }}
                aria-hidden="true"
              >
                {qrCells.map((filled, idx) => (
                  <span
                    key={idx}
                    className="h-[5px] w-[5px] rounded-[1px]"
                    style={{
                      backgroundColor: filled ? "var(--ink-primary)" : "transparent",
                    }}
                  />
                ))}
              </div>

              <div className="min-w-0 space-y-2">
                <p className="text-[15px] font-medium text-[var(--ink-primary)]">
                  Open the app and scan once.
                </p>
                <p className="text-[14px] leading-[1.55] text-[var(--ink-secondary)]">
                  Point the official T3 Code app at your server’s QR code. Nothing to configure.
                </p>
                <div className="inline-flex max-w-full items-center rounded-[6px] bg-[var(--surface-recessed)] px-2.5 py-1.5 font-mono text-[12px] text-[var(--ink-secondary)]">
                  <span className="truncate">t3code://pair?host={host}</span>
                </div>
              </div>
            </div>
          )}

          {activeTab === "recover" && (
            <div className="flex h-full flex-col justify-between gap-4">
              <div className="space-y-1.5">
                <p className="text-[15px] font-medium text-[var(--ink-primary)]">
                  Fix it yourself in one click.
                </p>
                <p className="text-[14px] leading-[1.55] text-[var(--ink-secondary)]">
                  If something hangs or breaks, restart T3 Code, pull an update, or rewind your
                  disk.
                </p>
              </div>

              <div className="flex flex-wrap gap-2">
                {(Object.keys(RECOVERY_ACTIONS) as RecoveryKey[]).map((key) => {
                  const action = RECOVERY_ACTIONS[key];
                  const isCurrent = recoveryState.activeKey === key;
                  return (
                    <button
                      key={key}
                      ref={(el) => {
                        recoveryButtonRefs.current[key] = el;
                      }}
                      type="button"
                      title={`${action.label} (${action.keyHint})`}
                      onClick={() => runRecoveryDemo(key)}
                      className={`btn-secondary cursor-pointer rounded-[8px] px-3 py-2 text-[13px] ${
                        isCurrent ? "text-[var(--ink-primary)]" : "text-[var(--ink-secondary)]"
                      }`}
                    >
                      {action.label}
                    </button>
                  );
                })}
              </div>

              <div
                aria-live="polite"
                className="flex items-center justify-between gap-3 rounded-[6px] bg-[var(--surface-recessed)] px-3 py-2.5 font-mono text-[12px]"
              >
                <span className="truncate text-[var(--ink-secondary)]">
                  $ turbostart {activeRecovery.command} --handle {handle}
                </span>
                <span
                  className="shrink-0 tabular-nums"
                  style={{
                    color: recoveryState.phase === "done" ? "var(--signal)" : "var(--ink-muted)",
                  }}
                >
                  {recoveryState.phase === "running"
                    ? activeRecovery.pendingText
                    : recoveryState.phase === "done"
                      ? activeRecovery.doneText
                      : "Ready"}
                </span>
              </div>
            </div>
          )}

          {activeTab === "logins" && (
            <div className="space-y-3.5">
              <div>
                <p className="text-[15px] font-medium text-[var(--ink-primary)]">
                  Bring your own AI accounts.
                </p>
                <p className="mt-1 text-[14px] leading-[1.55] text-[var(--ink-secondary)]">
                  Sign in directly on your server. No API markup, and your credentials stay on your
                  box.
                </p>
              </div>

              <ul className="divide-y divide-[var(--border-subtle)] rounded-[6px] bg-[var(--surface-recessed)] px-3.5">
                {PROVIDERS.map((provider) => (
                  <li
                    key={provider.name}
                    className="flex items-baseline justify-between gap-3 py-2.5 text-[13px]"
                  >
                    <span className="font-medium text-[var(--ink-primary)]">{provider.name}</span>
                    <span className="text-[var(--ink-muted)]">{provider.plan}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        <dl className="flex flex-col justify-between rounded-[6px] bg-[var(--surface-elevated)] p-5 text-[13px]">
          <div className="space-y-3">
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[var(--ink-muted)]">Server</dt>
              <dd className="truncate font-mono text-[12px] text-[var(--ink-primary)]">
                {spriteName}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[var(--ink-muted)]">App</dt>
              <dd className="text-[var(--ink-primary)]">Official T3 Code</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[var(--ink-muted)]">Wake</dt>
              <dd className="font-mono text-[12px] tabular-nums text-[var(--ink-primary)]">
                ~300 ms
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[var(--ink-muted)]">Rollback</dt>
              <dd className="font-mono text-[12px] tabular-nums text-[var(--ink-primary)]">
                300 ms
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[var(--ink-muted)]">Storage</dt>
              <dd className="text-[var(--ink-primary)]">Private disk</dd>
            </div>
          </div>

          <div className="hairline-t mt-4 flex items-center justify-between pt-3 text-[12px] text-[var(--ink-muted)]">
            <span>Updates</span>
            <span className="text-[var(--ink-primary)]">Self-managed</span>
          </div>
        </dl>
      </div>
    </div>
  );
}
