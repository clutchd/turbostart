import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flashPressed, isEditableTarget } from "../keyboard.ts";
import { CopyIcon, CheckIcon } from "./Icons.tsx";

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
    pendingText: "Restarting T3 Code…",
    doneText: "Back online in 1.8 s.",
    durationMs: 420,
  },
  update: {
    label: "Update T3",
    keyHint: "U",
    shortcut: "u",
    command: "update",
    pendingText: "Updating T3 Code…",
    doneText: "T3 Code updated.",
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
    <div className="surface-sharp overflow-hidden" aria-label="Server preview" role="region">
      <div className="hairline-b flex flex-col gap-3 px-4 py-4 sm:px-6 md:flex-row md:items-center md:justify-between">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="inline-flex shrink-0 items-center gap-2 text-xs text-[var(--ink-muted)]">
            <span className="h-1.5 w-1.5 bg-[var(--signal)]" />
            Preview
          </span>
          <span className="truncate font-mono text-[13px] font-medium text-[var(--ink-primary)]">
            {host}
          </span>
          <button
            ref={copyButtonRef}
            type="button"
            onClick={handleCopyUrl}
            aria-label={copied ? "Copied server address" : "Copy server address (C)"}
            title="Copy address (C)"
            className="btn-ghost size-8 shrink-0 cursor-pointer justify-center"
          >
            {copied ? <CheckIcon className="size-4 text-[var(--signal)]" /> : <CopyIcon />}
          </button>
        </div>

        <div
          role="tablist"
          aria-label="Server views"
          onKeyDown={handleTabListKeyDown}
          className="segmented grid shrink-0 grid-cols-3 items-center gap-0.5"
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
                className={`h-7 cursor-pointer whitespace-nowrap px-2.5 text-xs font-medium ${
                  selected
                    ? "tab-active"
                    : "rounded-[3px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                }`}
              >
                {tab.label}
                <span className="hidden font-mono text-[11px] text-[var(--ink-muted)] lg:pointer-fine:inline">
                  {tab.keyHint}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_minmax(15rem,32%)]">
        <div
          role="tabpanel"
          className="flex min-h-[260px] min-w-0 flex-col justify-center p-5 sm:p-7"
        >
          {activeTab === "connect" && (
            <div className="flex flex-col items-center gap-5 text-center sm:flex-row sm:text-left lg:gap-8">
              <div
                className="pointer-events-none grid w-fit shrink-0 select-none gap-[2px] p-1"
                style={{ gridTemplateColumns: `repeat(${QR_SIZE}, 5px)` }}
                aria-hidden="true"
              >
                {qrCells.map((filled, idx) => (
                  <span
                    key={idx}
                    className="h-[5px] w-[5px]"
                    style={{
                      backgroundColor: filled ? "var(--ink-primary)" : "transparent",
                    }}
                  />
                ))}
              </div>

              <div className="min-w-0 space-y-2">
                <p className="font-display text-lg text-[var(--ink-primary)]">
                  One scan to connect
                </p>
                <p className="text-sm leading-relaxed text-[var(--ink-secondary)]">
                  Once your server is ready, scan its QR code in the T3 Code app to pair your phone.
                </p>
                <div className="inline-flex max-w-full items-center pt-1 font-mono text-xs text-[var(--ink-muted)]">
                  <span>Sample QR code · {host}</span>
                </div>
              </div>
            </div>
          )}

          {activeTab === "recover" && (
            <div className="flex flex-col justify-between gap-5">
              <div className="space-y-1.5">
                <p className="font-display text-lg text-[var(--ink-primary)]">Get back online</p>
                <p className="text-sm leading-relaxed text-[var(--ink-secondary)]">
                  Restart T3 Code, install an update, or restore your disk from a snapshot.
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
                      className={`h-8 cursor-pointer px-3 text-xs ${
                        isCurrent ? "btn-primary" : "btn-secondary"
                      }`}
                    >
                      {action.label}
                    </button>
                  );
                })}
              </div>

              <div
                aria-live="polite"
                className="surface-well flex flex-col gap-2 px-3 py-2 font-mono text-xs sm:flex-row sm:items-center sm:justify-between"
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
                <p className="font-display text-lg text-[var(--ink-primary)]">
                  Use your existing AI accounts
                </p>
                <p className="mt-1 text-sm leading-relaxed text-[var(--ink-secondary)]">
                  Sign in directly on your private server. Your credentials stay there.
                </p>
              </div>

              <ul className="divide-y divide-[var(--border-subtle)]">
                {PROVIDERS.map((provider) => (
                  <li
                    key={provider.name}
                    className="flex items-baseline justify-between gap-3 py-2 text-xs"
                  >
                    <span className="font-medium text-[var(--ink-primary)]">{provider.name}</span>
                    <span className="font-mono text-[var(--ink-muted)]">{provider.plan}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        <dl className="flex min-w-0 flex-col justify-center bg-[var(--surface-recessed)]/65 p-5 sm:p-7">
          <div className="space-y-3">
            <div className="flex items-baseline justify-between gap-3">
              <dt className="tui-label">Server</dt>
              <dd className="truncate font-mono text-xs text-[var(--ink-primary)]">{spriteName}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="tui-label">App</dt>
              <dd className="text-xs font-medium text-[var(--ink-primary)]">Official T3 Code</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="tui-label">Wake</dt>
              <dd className="font-mono text-xs tabular-nums text-[var(--ink-primary)]">~300 ms</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="tui-label">Rollback</dt>
              <dd className="font-mono text-xs tabular-nums text-[var(--ink-primary)]">300 ms</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="tui-label">Storage</dt>
              <dd className="text-xs font-medium text-[var(--ink-primary)]">Private disk</dd>
            </div>
          </div>

          <div className="mt-3 flex items-center justify-between">
            <span className="tui-label">Updates</span>
            <span className="font-mono text-xs text-[var(--ink-primary)]">Self-managed</span>
          </div>
        </dl>
      </div>
    </div>
  );
}
