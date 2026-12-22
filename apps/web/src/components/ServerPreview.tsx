import * as Schema from "effect/Schema";
import { useCallback, useEffect, useRef, useState } from "react";
import { countSignupStep, STUDIO_DEMO_ORIGIN, STUDIO_DEMO_URL } from "../api.ts";
import { flashPressed, isEditableTarget } from "../keyboard.ts";
import {
  ArrowRightIcon,
  ArrowUpRightIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  PhoneIcon,
  RefreshIcon,
  RewindIcon,
  WindowIcon,
} from "./Icons.tsx";
import { type Provider, ProviderMark } from "./ProviderMark.tsx";
import { QrCode } from "./QrCode.tsx";

interface ServerPreviewProps {
  readonly handle: string;
  readonly theme: "light" | "dark";
  readonly shortcutsEnabled: boolean;
}

const views = [
  { label: "Live workspace", short: "Workspace", icon: WindowIcon },
  { label: "Pair on phone", short: "Pair", icon: PhoneIcon },
  { label: "One-click recovery", short: "Recover", icon: RewindIcon },
] as const;

const actions = [
  { label: "Restore snapshot", hint: "B", message: "Disk restored in 300 ms", icon: RewindIcon },
  { label: "Restart T3 Code", hint: "R", message: "T3 Code is back online", icon: RefreshIcon },
  { label: "Update T3 Code", hint: "U", message: "T3 Code is up to date", icon: DownloadIcon },
] as const;

const reports = [
  {
    title: "Revenue report",
    prompt: "Chart our revenue for the last 7 days.",
    metric: "Total revenue",
    daily: [3900, 5550, 6600, 7600, 6250, 8250, 10100],
    change: "+24.6%",
    data: [
      28, 32, 28, 34, 43, 41, 35, 39, 37, 42, 52, 50, 58, 62, 54, 51, 46, 50, 47, 57, 65, 63, 67,
      76, 72, 74, 84, 90,
    ],
  },
  {
    title: "Product signups",
    prompt: "How many people signed up this week?",
    metric: "New signups",
    daily: [76, 130, 184, 201, 183, 240, 270],
    change: "+18.2%",
    data: [
      20, 31, 30, 32, 37, 35, 37, 27, 48, 53, 55, 61, 58, 52, 46, 54, 57, 58, 64, 79, 76, 72, 68,
      62, 71, 83, 88, 86,
    ],
  },
  {
    title: "Website traffic",
    prompt: "Show me this week’s website traffic.",
    metric: "Unique visitors",
    daily: [1570, 3100, 2550, 4500, 3650, 5000, 5738],
    change: "+12.8%",
    data: [
      24, 27, 22, 33, 29, 46, 57, 52, 42, 38, 46, 50, 64, 74, 65, 53, 54, 61, 59, 62, 57, 62, 64,
      73, 83, 80, 90, 84,
    ],
  },
] as const;
type Report = (typeof reports)[number];
const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

interface ChartProps {
  readonly report: Report;
  readonly mobile?: boolean;
  readonly day: number | null;
  readonly onDay: (day: number | null) => void;
}

function Chart({ report, mobile, day, onDay }: ChartProps) {
  const total = report.daily.reduce<number>((sum, value) => sum + value, 0);
  const value = day === null ? total : (report.daily[day] ?? total);
  const label = (report === reports[0] ? "$" : "") + value.toLocaleString("en-US");
  const points = report.data.map((value, index) => `${index * 16} ${100 - value}`).join(" ");
  const id = mobile ? "mobile-fill" : "web-fill";
  return (
    <div className="report">
      <span>{report.metric}</span>
      <div className="report-total">
        {label} <small>{day === null ? report.change : days[day]}</small>
      </div>
      <div className="plot" onPointerLeave={() => onDay(null)}>
        <svg
          viewBox="0 0 432 100"
          preserveAspectRatio="none"
          role="img"
          aria-label={`${report.metric} rose ${report.change} this week`}
          key={report.title}
        >
          <defs>
            <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
              <stop stopColor="var(--accent)" stopOpacity=".38" />
              <stop offset="1" stopColor="var(--accent)" stopOpacity=".015" />
            </linearGradient>
          </defs>
          <path
            d="M0 10h432M0 40h432M0 70h432M0 100h432"
            stroke="var(--border-subtle)"
            strokeDasharray="3 4"
            fill="none"
          />
          <polygon points={`0 100 ${points} 432 100`} fill={`url(#${id})`} />
          <polyline
            points={points}
            stroke="var(--accent)"
            strokeWidth={mobile ? 1.6 : 2.5}
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
            fill="none"
          />
        </svg>
        {day !== null && <div className="plot-guide" style={{ left: `${(day / 6) * 100}%` }} />}
        <input
          type="range"
          aria-label={mobile ? "Phone chart day" : "Chart day"}
          aria-valuetext={day === null ? "Full week" : `${days[day]}: ${label}`}
          min="0"
          max="6"
          value={day ?? 3}
          onPointerMove={(e) => {
            const { left, width } = e.currentTarget.getBoundingClientRect();
            onDay(Math.min(6, Math.max(0, Math.round(((e.clientX - left) / width) * 6))));
          }}
          onChange={(e) => onDay(e.target.valueAsNumber)}
          onFocus={(e) => onDay(e.target.valueAsNumber)}
          onBlur={() => onDay(null)}
        />
      </div>
      <div className="week">
        {days.map((name, i) => (
          <span key={name} className={day === i ? "text-[var(--accent)]" : undefined}>
            {name}
          </span>
        ))}
      </div>
    </div>
  );
}

interface ThreadProps extends ChartProps {
  readonly provider: Provider;
  readonly onSelect: (name: Provider) => void;
}

function Thread({ provider, onSelect, ...chart }: ThreadProps) {
  const { mobile, report } = chart;
  return (
    <div className="thread">
      <div className="question">{report.prompt}</div>
      <div className="answer-head">
        <ProviderMark name={provider} />
        {provider}
      </div>
      <Chart {...chart} />
      <div className="providers">
        {(["Claude", "Codex", "Gemini"] as const).map((name) => (
          <button
            key={name}
            type="button"
            aria-label={mobile ? `Use ${name} on phone` : `Preview with ${name}`}
            aria-pressed={name === provider}
            onClick={() => onSelect(name)}
          >
            <ProviderMark name={name} />
            {!mobile && name}
          </button>
        ))}
      </div>
    </div>
  );
}

function T3CodeWordmark({ compact }: { readonly compact?: boolean }) {
  return (
    <span className="t3-wordmark" role="img" aria-label="T3 Code">
      <svg
        viewBox="15.5309 37 94.3941 56.96"
        fill="none"
        aria-hidden="true"
        className={compact ? "h-[9px] w-auto shrink-0" : "h-[11px] w-auto shrink-0"}
      >
        <path
          d="M33.4509 93V47.56H15.5309V37H64.3309V47.56H46.4109V93H33.4509ZM86.7253 93.96C82.832 93.96 78.9653 93.4533 75.1253 92.44C71.2853 91.3733 68.032 89.88 65.3653 87.96L70.4053 78.04C72.5386 79.5867 75.0186 80.8133 77.8453 81.72C80.672 82.6267 83.5253 83.08 86.4053 83.08C89.6586 83.08 92.2186 82.44 94.0853 81.16C95.952 79.88 96.8853 78.12 96.8853 75.88C96.8853 73.7467 96.0586 72.0667 94.4053 70.84C92.752 69.6133 90.0853 69 86.4053 69H80.4853V60.44L96.0853 42.76L97.5253 47.4H68.1653V37H107.365V45.4L91.8453 63.08L85.2853 59.32H89.0453C95.9253 59.32 101.125 60.8667 104.645 63.96C108.165 67.0533 109.925 71.0267 109.925 75.88C109.925 79.0267 109.099 81.9867 107.445 84.76C105.792 87.48 103.259 89.6933 99.8453 91.4C96.432 93.1067 92.0586 93.96 86.7253 93.96Z"
          fill="currentColor"
        />
      </svg>
      <span>Code</span>
    </span>
  );
}

function Phone({ host, ...thread }: ThreadProps & { readonly host: string }) {
  return (
    <div className="phone" aria-label="Paired phone preview" role="group">
      <div className="phone-screen">
        <div className="phone-status">
          9:41
          <i />
          <svg viewBox="0 0 38 10" width="34" fill="currentColor">
            <path d="M0 8V6h2v2zm3 0V4h2v4zm3 0V2h2v6zm3 0V0h2v8zM13 3Q18-1 23 3l-5 5z" />
            <rect x="25" y="1" width="11" height="7" rx="2" />
            <path d="M37 3h1v3h-1z" />
          </svg>
        </div>
        <div className="phone-header">
          <span className="phone-chrome">☰</span>
          <T3CodeWordmark compact />
          <span className="phone-chrome">•••</span>
        </div>
        <span className="phone-host truncate">{host}</span>
        <Thread mobile {...thread} />
        <div className="phone-home" />
      </div>
    </div>
  );
}

const AWAY_UNMOUNT_MS = 20_000;
const IDLE_UNMOUNT_MS = 180_000;
const isDemoActivityMessage = Schema.is(
  Schema.Struct({ type: Schema.Literal("turbostart:activity") }),
);

export function ServerPreview({ handle, theme, shortcutsEnabled }: ServerPreviewProps) {
  const [activeTab, setActiveTab] = useState(0);
  const [provider, setProvider] = useState<Provider>("Codex");
  const [report] = useState<Report>(reports[0]);
  const [day, setDay] = useState<number | null>(null);
  const [inView, setInView] = useState(() => typeof IntersectionObserver === "undefined");
  const [pageVisible, setPageVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState === "visible",
  );
  const [idleAway, setIdleAway] = useState(false);
  const [demoMounted, setDemoMounted] = useState(false);
  const [mountTheme, setMountTheme] = useState<"light" | "dark">(theme);
  const [iframeReady, setIframeReady] = useState(false);
  const showcaseRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const thread = { report, provider, onSelect: setProvider, day, onDay: setDay };
  const [copied, setCopied] = useState(false);
  const [action, setAction] = useState<(typeof actions)[number]>();
  const copyButtonRef = useRef<HTMLButtonElement>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const host = `${handle}.turbostart.dev`;
  const iframeSrc = `${STUDIO_DEMO_URL}?theme=${mountTheme}`;
  const wantsDemo = activeTab === 0 && inView && pageVisible && !idleAway;

  useEffect(() => {
    const node = showcaseRef.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        setInView(entries.some((entry) => entry.isIntersecting));
      },
      { rootMargin: "160px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const onVisibility = () => {
      const visible = document.visibilityState === "visible";
      setPageVisible(visible);
      if (visible) setIdleAway(false);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  useEffect(() => {
    if (!pageVisible || !inView || activeTab !== 0) return;
    let timer = window.setTimeout(() => setIdleAway(true), IDLE_UNMOUNT_MS);
    function bump() {
      setIdleAway(false);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setIdleAway(true), IDLE_UNMOUNT_MS);
    }
    function onMessage(ev: MessageEvent) {
      if (
        ev.origin === STUDIO_DEMO_ORIGIN &&
        ev.source === iframeRef.current?.contentWindow &&
        isDemoActivityMessage(ev.data)
      ) {
        bump();
      }
    }
    const events = ["pointerdown", "pointermove", "keydown", "scroll", "focus"] as const;
    for (const name of events) window.addEventListener(name, bump, { passive: true });
    window.addEventListener("message", onMessage);
    return () => {
      window.clearTimeout(timer);
      for (const name of events) window.removeEventListener(name, bump);
      window.removeEventListener("message", onMessage);
    };
  }, [activeTab, inView, pageVisible]);

  useEffect(() => {
    if (wantsDemo) {
      if (!demoMounted) {
        setMountTheme(themeRef.current);
        setIframeReady(false);
        setDemoMounted(true);
      }
      return;
    }
    if (!demoMounted) return;
    const delay = idleAway ? 0 : AWAY_UNMOUNT_MS;
    const timer = window.setTimeout(() => {
      setDemoMounted(false);
      setIframeReady(false);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [demoMounted, idleAway, wantsDemo]);

  useEffect(() => {
    if (!demoMounted) return;
    iframeRef.current?.contentWindow?.postMessage(
      { type: "turbostart:theme", theme },
      STUDIO_DEMO_ORIGIN,
    );
  }, [demoMounted, theme]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copy = useCallback(() => {
    void navigator.clipboard
      ?.writeText(`https://${host}`)
      .then(() => setCopied(true))
      .catch(() => undefined);
    flashPressed(copyButtonRef.current);
  }, [host]);

  useEffect(() => {
    if (!shortcutsEnabled) return;
    function onKeyDown(e: KeyboardEvent) {
      if (
        e.isComposing ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        e.repeat ||
        isEditableTarget(e.target)
      )
        return;
      const key = e.key.toUpperCase();
      if (key === "C") copy();
      if (/^[1-3]$/.test(key)) setActiveTab(Number(key) - 1);
      if (activeTab === 2) {
        const selected = actions.find((item) => item.hint === key);
        if (selected) setAction(selected);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeTab, copy, shortcutsEnabled]);

  function navigateTabs(e: React.KeyboardEvent<HTMLDivElement>) {
    let next = activeTab;
    if (e.key === "ArrowRight") next = (activeTab + 1) % views.length;
    else if (e.key === "ArrowLeft") next = (activeTab + views.length - 1) % views.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = views.length - 1;
    else return;
    e.preventDefault();
    setActiveTab(next);
    tabRefs.current[next]?.focus();
  }

  return (
    <div
      ref={showcaseRef}
      className="showcase"
      role="region"
      aria-label="Interactive T3 Code preview"
    >
      <div role="tablist" aria-label="Server views" className="view-tabs" onKeyDown={navigateTabs}>
        {views.map(({ label, short, icon: Icon }, i) => (
          <button
            type="button"
            key={label}
            role="tab"
            id={`view-${i}`}
            aria-controls="preview-panel"
            ref={(el) => {
              tabRefs.current[i] = el;
            }}
            aria-label={label}
            aria-selected={activeTab === i}
            tabIndex={activeTab === i ? 0 : -1}
            title={`${label} (${i + 1})`}
            onClick={() => setActiveTab(i)}
          >
            <Icon />
            <span className="hidden sm:inline">{label}</span>
            <span className="sm:hidden">{short}</span>
          </button>
        ))}
      </div>
      <div
        className={`devices ${activeTab === 0 ? "devices-live" : ""}`}
        role="tabpanel"
        id="preview-panel"
        aria-labelledby={`view-${activeTab}`}
      >
        <div className="browser">
          <div className="browser-bar">
            <span className="traffic" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <button
              type="button"
              className="url-copy"
              title="Copy address (C)"
              ref={copyButtonRef}
              onClick={copy}
              aria-label={copied ? "Copied server address" : "Copy server address (C)"}
            >
              <svg
                viewBox="0 0 16 16"
                width="13"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                aria-hidden="true"
              >
                <rect x="3" y="7" width="10" height="7" rx="2" />
                <path d="M5 7V5a3 3 0 0 1 6 0v2" />
              </svg>
              <span className="truncate">{host}</span>
              {copied ? <CheckIcon /> : <CopyIcon />}
            </button>
            <a
              href={STUDIO_DEMO_URL}
              onClick={() => countSignupStep("demo")}
              target="_blank"
              rel="noreferrer"
              className="demo-live-link"
              title="Open live read-only T3 Code server at studio.turbostart.dev"
            >
              <i aria-hidden="true" />
              <span>Live</span>
              <ArrowUpRightIcon className="size-3" />
            </a>
          </div>
          <div className={`preview-content ${activeTab === 0 ? "preview-content-live" : ""}`}>
            <div className="live-frame-shell" hidden={activeTab !== 0}>
              <div
                className={`live-frame-fallback ${iframeReady ? "is-hidden" : ""}`}
                aria-hidden={iframeReady}
              >
                <aside className="sidebar">
                  <div className="demo-brand">
                    <T3CodeWordmark />
                  </div>
                  <div className="project">studio</div>
                  <div className="sidebar-item">{report.title}</div>
                  <div className="online">
                    <i aria-hidden="true" />
                    <span>{demoMounted ? "Waking studio..." : "Studio asleep"}</span>
                  </div>
                </aside>
                <div className="workspace">
                  <Thread {...thread} />
                </div>
              </div>
              {demoMounted && (
                <iframe
                  ref={iframeRef}
                  src={iframeSrc}
                  title="Live T3 Code workspace at studio.turbostart.dev"
                  className={`live-frame ${iframeReady ? "is-ready" : ""}`}
                  onLoad={() => {
                    setIframeReady(true);
                    iframeRef.current?.contentWindow?.postMessage(
                      { type: "turbostart:theme", theme: themeRef.current },
                      STUDIO_DEMO_ORIGIN,
                    );
                  }}
                />
              )}
            </div>
            {activeTab === 1 && (
              <div className="pair-demo">
                <div aria-hidden="true">
                  <QrCode value={STUDIO_DEMO_URL} size={154} />
                </div>
                <div>
                  <h3>Pair your phone.</h3>
                  <p>
                    In T3 Code, choose Add environment. Paste your private link into Address or scan
                    the QR code from a second screen.
                  </p>
                  <small>This sample code opens the live studio workspace.</small>
                </div>
              </div>
            )}
            {activeTab === 2 && (
              <div className="recovery-demo">
                <h3>Back up and running.</h3>
                <p>Try a recovery action in this preview.</p>
                {actions.map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    title={`${item.label} (${item.hint})`}
                    onClick={() => setAction(item)}
                  >
                    <item.icon className="size-4" />
                    {item.label}
                    {item === action ? (
                      <CheckIcon className="ml-auto size-4 text-[var(--signal)]" />
                    ) : (
                      <ArrowRightIcon className="ml-auto size-4" />
                    )}
                  </button>
                ))}
                <small role="status">{action?.message ?? "Snapshot available"}</small>
              </div>
            )}
          </div>
        </div>
        {activeTab !== 0 && <Phone host={host} {...thread} />}
      </div>
    </div>
  );
}
