import { validateHandle } from "@turbostart/core";
import { useEffect, useState } from "react";
import { ArchitecturePreview } from "./components/ArchitecturePreview.tsx";
import { TurbostartMark } from "./components/Mark.tsx";
import { OnboardingModal } from "./components/OnboardingModal.tsx";

const GITHUB_URL = "https://github.com/clutchd/turbostart";
const IOS_APP_URL = "https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824";
const ANDROID_APP_URL = "https://play.google.com/store/apps/details?id=com.t3tools.t3code";

type RecoveryActionKey = "restart" | "update" | "rollback";

const RECOVERY_ACTIONS: Record<
  RecoveryActionKey,
  {
    readonly label: string;
    readonly plainTitle: string;
    readonly plainDescription: string;
    readonly command: string;
    readonly duration: string;
  }
> = {
  restart: {
    label: "Restart T3 Code",
    plainTitle: "Cleanly restarts your T3 Code process without wiping anything.",
    plainDescription:
      "If a session hangs or stops responding, one click restarts the background service on port 3773 and checks that your server answers healthy again.",
    command: "turbostart restart --handle",
    duration: "~2 seconds",
  },
  update: {
    label: "Update T3 Code",
    plainTitle: "Installs the latest official T3 Code release on your own schedule.",
    plainDescription:
      "Because your server runs official unmodified t3, you never wait on us to ship a fork. Trigger updates whenever you want — or run them right inside T3 Code.",
    command: "turbostart update --handle",
    duration: "~10 seconds",
  },
  rollback: {
    label: "Rewind to snapshot",
    plainTitle: "Undo a broken install or bad config in under a second.",
    plainDescription:
      "Every server starts with a clean baseline snapshot, and you can take new ones anytime. If something ever goes sideways, rewind the whole disk in ~300ms.",
    command: "turbostart rollback --checkpoint v1 --handle",
    duration: "~300ms",
  },
};

const HOW_IT_WORKS = [
  {
    index: "01",
    title: "Pick your link and subscribe",
    body: "Choose yourname.turbostart.dev. We automatically spin up a dedicated, isolated cloud server preloaded with the official T3 Code server — no terminal, no SSH keys, no DNS records.",
  },
  {
    index: "02",
    title: "Download the official app and scan once",
    body: "Install the official T3 Code app on your iPhone, Android, or desktop and scan your pairing QR code. Your phone talks straight to your private cloud link over HTTPS and WebSockets.",
  },
  {
    index: "03",
    title: "Sign in with your own AI subscriptions",
    body: "Log in with the Claude, ChatGPT / Codex, or Gemini subscriptions you already pay for. Zero API markup, zero shared accounts — your credentials stay strictly on your box.",
  },
] as const;

const CAPABILITIES = [
  {
    title: "Official T3 Code, never a knockoff",
    body: "We host the real open-source T3 Code server and pair with the official mobile and desktop apps. You stay on the real product and manage your own updates.",
  },
  {
    title: "Built-in recovery when things break",
    body: "Need to restart T3 Code, reboot your server, or rewind after a bad experiment? Self-service recovery tools are wired in from day one so you can unstick yourself in seconds.",
  },
  {
    title: "Private, isolated, and open to audit",
    body: "Every subscriber gets their own isolated disk. We track lightweight uptime and wake health so your server stays fast — never your prompts, code, or credentials. Every line of turbostart is open source.",
  },
  {
    title: "Sleeps when idle, wakes when you open the app",
    body: "Your workspace and files stay right where you left them on persistent storage while idle compute sleeps — keeping hosting simple and affordable at $15/mo.",
  },
] as const;

export function App() {
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    document.documentElement.dataset.theme === "dark" ? "dark" : "light",
  );
  const [rawHandle, setRawHandle] = useState("jake");
  const [selectedRecovery, setSelectedRecovery] = useState<RecoveryActionKey>("restart");
  const [edgeStatus, setEdgeStatus] = useState<"checking" | "online" | "offline">("checking");
  const [modalState, setModalState] = useState<{
    readonly open: boolean;
    readonly plan: "personal" | "business";
  }>({ open: false, plan: "personal" });

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("turbostart-theme", theme);
  }, [theme]);

  useEffect(() => {
    let active = true;
    fetch("https://api.turbostart.dev/api/health")
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error("unhealthy"))))
      .then(() => {
        if (active) setEdgeStatus("online");
      })
      .catch(() => {
        if (active) setEdgeStatus("offline");
      });
    return () => {
      active = false;
    };
  }, []);

  const handleCheck = validateHandle(rawHandle);
  const previewHandle = handleCheck.ok ? handleCheck.handle : "yourname";
  const activeRecovery = RECOVERY_ACTIONS[selectedRecovery];

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--ink)]">
      {/* Sticky Minimal Architectural Header */}
      <header className="sticky top-0 z-30 border-b border-[var(--border)] bg-[var(--surface)]/92 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-[1040px] items-center justify-between border-x border-[var(--border)] px-5 sm:px-8">
          <a href="#" className="flex items-center gap-2.5 text-[var(--ink)] no-underline">
            <TurbostartMark className="h-5 w-5" />
            <span className="font-mono text-[14px] font-semibold tracking-[-0.02em]">
              turbostart
            </span>
          </a>

          <nav className="hidden items-center gap-6 text-[13px] text-[var(--ink-secondary)] md:flex">
            <a href="#how-it-works" className="transition hover:text-[var(--ink)]">
              How it works
            </a>
            <a href="#pricing" className="transition hover:text-[var(--ink)]">
              Pricing
            </a>
            <a href="#teams" className="transition hover:text-[var(--ink)]">
              Teams
            </a>
            <a
              href={GITHUB_URL}
              target="_blank"
              rel="noreferrer"
              className="transition hover:text-[var(--ink)]"
            >
              Open source
            </a>
          </nav>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setTheme((prev) => (prev === "dark" ? "light" : "dark"))}
              aria-label="Toggle color theme"
              className="cursor-pointer rounded-[4px] border border-[var(--border)] bg-[var(--surface-subtle)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--ink-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--ink)]"
            >
              {theme === "dark" ? "light" : "dark"}
            </button>
            <button
              type="button"
              onClick={() => setModalState({ open: true, plan: "personal" })}
              className="cursor-pointer rounded-[4px] bg-[var(--btn-bg)] px-3.5 py-1.5 text-[13px] font-medium text-[var(--btn-fg)] transition hover:bg-[var(--btn-hover)]"
            >
              Get started
            </button>
          </div>
        </div>
      </header>

      {/* Main Centered Rail Container */}
      <main className="mx-auto max-w-[1040px] border-x border-[var(--border)] bg-[var(--surface)]">
        {/* HERO */}
        <section className="relative overflow-hidden px-5 pt-14 pb-12 sm:px-10 sm:pt-20 sm:pb-16">
          <div className="hero-wash pointer-events-none absolute inset-x-0 top-0 h-56" />

          <div className="relative max-w-[680px]">
            <div className="inline-flex items-center gap-2 rounded-[4px] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 font-mono text-[11px] text-[var(--ink-secondary)]">
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{
                  backgroundColor: edgeStatus === "offline" ? "var(--ink-muted)" : "var(--signal)",
                }}
              />
              <span>Hosted T3 Code · Official app · Zero setup</span>
            </div>

            <h1 className="mt-6 text-[36px] leading-[1.08] font-semibold tracking-[-0.035em] text-[var(--ink)] sm:text-[52px]">
              T3 Code in the cloud, ready on your phone in 60 seconds.
            </h1>

            <p className="mt-5 max-w-[580px] text-[16px] leading-[1.6] text-[var(--ink-secondary)] sm:text-[18px]">
              We host a private, always-ready T3 Code server on your own link. Download the official
              T3 Code app, scan one QR code, sign in with your own Claude, Codex, or Gemini
              subscriptions, and start building.
            </p>

            {/* Interactive Subdomain Reservation Bar */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setModalState({ open: true, plan: "personal" });
              }}
              className="mt-8 flex flex-col gap-2.5 sm:flex-row sm:items-stretch"
            >
              <label className="flex flex-1 items-center rounded-[4px] border border-[var(--border-strong)] bg-[var(--surface-subtle)] px-3.5 py-2.5 font-mono text-[14px] focus-within:border-[var(--ink)]">
                <span className="select-none text-[var(--ink-muted)]">https://</span>
                <input
                  type="text"
                  value={rawHandle}
                  onChange={(e) => setRawHandle(e.target.value)}
                  placeholder="yourname"
                  aria-label="Choose your turbostart subdomain"
                  className="min-w-0 flex-1 bg-transparent font-medium text-[var(--ink)] outline-none placeholder:text-[var(--ink-muted)]"
                />
                <span className="select-none text-[var(--ink-muted)]">.turbostart.dev</span>
              </label>

              <button
                type="submit"
                className="cursor-pointer whitespace-nowrap rounded-[4px] bg-[var(--btn-bg)] px-5 py-2.5 text-[14px] font-medium text-[var(--btn-fg)] transition hover:bg-[var(--btn-hover)]"
              >
                Start hosting — $15/mo →
              </button>
            </form>

            {/* Live validation & app links */}
            <div className="mt-3 flex flex-wrap items-center justify-between gap-3 font-mono text-[12px]">
              <div>
                {rawHandle.trim().length === 0 ? (
                  <span className="text-[var(--ink-muted)]">
                    Type a name above to preview your link.
                  </span>
                ) : handleCheck.ok ? (
                  <span className="text-[var(--ink-secondary)]">
                    <span className="text-[var(--signal)]">✓</span>{" "}
                    <span className="text-[var(--ink)]">{handleCheck.handle}.turbostart.dev</span>{" "}
                    looks good
                  </span>
                ) : (
                  <span className="text-[var(--danger)]">{handleCheck.reason}</span>
                )}
              </div>

              <div className="flex items-center gap-3 text-[var(--ink-muted)]">
                <span>Official apps:</span>
                <a
                  href={IOS_APP_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="underline decoration-[var(--border-strong)] underline-offset-4 transition hover:text-[var(--ink)]"
                >
                  App Store
                </a>
                <a
                  href={ANDROID_APP_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="underline decoration-[var(--border-strong)] underline-offset-4 transition hover:text-[var(--ink)]"
                >
                  Google Play
                </a>
              </div>
            </div>
          </div>
        </section>

        {/* Live 3-Column Architectural Flow */}
        <ArchitecturePreview handle={previewHandle} />

        {/* Stipple Structural Spacer */}
        <div className="stipple-band relative h-10 border-y border-[var(--border)]">
          <span className="rail-tick -top-[5px] -left-[5px]">+</span>
          <span className="rail-tick -top-[5px] -right-[5px]">+</span>
        </div>

        {/* SECTION 01: HOW IT WORKS */}
        <section id="how-it-works" className="px-5 py-14 sm:px-10 sm:py-16">
          <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
            <div>
              <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--ink-muted)]">
                01 · How it works
              </p>
              <h2 className="mt-2.5 text-[26px] font-semibold tracking-[-0.025em] text-[var(--ink)] sm:text-[32px]">
                No servers to configure. Just open the app.
              </h2>
            </div>
            <p className="max-w-[340px] text-[14px] leading-relaxed text-[var(--ink-secondary)]">
              Built so anyone — not just developers — can run their own private T3 Code server in
              the cloud.
            </p>
          </div>

          <div className="mt-10 divide-y divide-[var(--border)] border-y border-[var(--border)]">
            {HOW_IT_WORKS.map((step) => (
              <div
                key={step.index}
                className="grid gap-3 py-6 sm:grid-cols-[72px_260px_1fr] sm:items-baseline sm:gap-6"
              >
                <span className="font-mono text-[12px] text-[var(--ink-muted)]">{step.index}</span>
                <h3 className="text-[15px] font-semibold text-[var(--ink)]">{step.title}</h3>
                <p className="text-[14px] leading-relaxed text-[var(--ink-secondary)]">
                  {step.body}
                </p>
              </div>
            ))}
          </div>
        </section>

        {/* SECTION 02: WHY TURBOSTART + SELF-SERVICE RECOVERY */}
        <section className="border-t border-[var(--border)] px-5 py-14 sm:px-10 sm:py-16">
          <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--ink-muted)]">
            02 · Built to stay out of your way
          </p>
          <h2 className="mt-2.5 max-w-[540px] text-[26px] font-semibold tracking-[-0.025em] text-[var(--ink)] sm:text-[32px]">
            Your server, your updates, and a panic button if you ever need it.
          </h2>

          <div className="mt-10 grid divide-y divide-[var(--border)] border border-[var(--border)] sm:grid-cols-2 sm:divide-y-0">
            {CAPABILITIES.map((item, idx) => (
              <div
                key={item.title}
                className={`p-6 ${idx % 2 === 1 ? "sm:border-l sm:border-[var(--border)]" : ""} ${
                  idx >= 2 ? "sm:border-t sm:border-[var(--border)]" : ""
                }`}
              >
                <h3 className="text-[15px] font-semibold text-[var(--ink)]">{item.title}</h3>
                <p className="mt-2 text-[14px] leading-relaxed text-[var(--ink-secondary)]">
                  {item.body}
                </p>
              </div>
            ))}
          </div>

          {/* Interactive Recovery Control Preview */}
          <div className="mt-8 rounded-[4px] border border-[var(--border)] bg-[var(--surface-subtle)]">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] px-5 py-3">
              <div className="flex items-center gap-2 font-mono text-[12px] text-[var(--ink-secondary)]">
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--signal)]" />
                <span>Self-service controls · {previewHandle}.turbostart.dev</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {(Object.keys(RECOVERY_ACTIONS) as RecoveryActionKey[]).map((key) => {
                  const action = RECOVERY_ACTIONS[key];
                  const isActive = selectedRecovery === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setSelectedRecovery(key)}
                      className={`cursor-pointer rounded-[3px] border px-2.5 py-1 font-mono text-[11px] transition ${
                        isActive
                          ? "border-[var(--ink)] bg-[var(--btn-bg)] text-[var(--btn-fg)]"
                          : "border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--ink)]"
                      }`}
                    >
                      {action.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid gap-4 p-5 sm:grid-cols-[1fr_auto] sm:items-center">
              <div>
                <p className="text-[14px] font-medium text-[var(--ink)]">
                  {activeRecovery.plainTitle}
                </p>
                <p className="mt-1 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                  {activeRecovery.plainDescription}
                </p>
              </div>
              <div className="rounded-[4px] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 font-mono text-[11px] text-[var(--ink-muted)]">
                <div>
                  $ {activeRecovery.command}{" "}
                  <span className="text-[var(--ink)]">{previewHandle}</span>
                </div>
                <div className="mt-1 text-[var(--signal)]">
                  typical time: {activeRecovery.duration}
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Stipple Structural Spacer */}
        <div className="stipple-band relative h-10 border-y border-[var(--border)]">
          <span className="rail-tick -top-[5px] -left-[5px]">+</span>
          <span className="rail-tick -top-[5px] -right-[5px]">+</span>
        </div>

        {/* SECTION 03: PRICING & TEAMS */}
        <section id="pricing" className="px-5 py-14 sm:px-10 sm:py-16">
          <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--ink-muted)]">
            03 · Simple pricing
          </p>
          <h2 className="mt-2.5 text-[26px] font-semibold tracking-[-0.025em] text-[var(--ink)] sm:text-[32px]">
            You&apos;re subscribed or you&apos;re not.
          </h2>
          <p className="mt-2 max-w-[540px] text-[15px] leading-relaxed text-[var(--ink-secondary)]">
            Flat monthly hosting with zero markup on your AI subscriptions. Start with one personal
            server, or roll out hosted T3 Code across your entire company.
          </p>

          <div className="mt-10 grid divide-y divide-[var(--border)] border border-[var(--border)] md:grid-cols-2 md:divide-x md:divide-y-0">
            {/* Personal Tier */}
            <div className="flex flex-col justify-between p-7">
              <div>
                <div className="flex items-center justify-between">
                  <span className="font-mono text-[12px] uppercase tracking-[0.1em] text-[var(--ink-muted)]">
                    Personal
                  </span>
                  <span className="rounded-[3px] border border-[var(--border)] bg-[var(--surface-subtle)] px-2 py-0.5 font-mono text-[11px] text-[var(--ink-secondary)]">
                    1 server
                  </span>
                </div>

                <div className="mt-4 flex items-baseline gap-1.5">
                  <span className="font-mono text-[38px] font-semibold tracking-[-0.03em] text-[var(--ink)]">
                    $15
                  </span>
                  <span className="font-mono text-[13px] text-[var(--ink-muted)]">/ month</span>
                </div>

                <p className="mt-3 text-[14px] leading-relaxed text-[var(--ink-secondary)]">
                  Everything you need to run official T3 Code from your phone or laptop without
                  touching a server.
                </p>

                <ul className="mt-6 space-y-2.5 border-t border-[var(--border)] pt-6 text-[14px] text-[var(--ink-secondary)]">
                  <li className="flex gap-2.5">
                    <span className="font-mono text-[var(--signal)]">✓</span>
                    <span>
                      Private{" "}
                      <span className="font-mono text-[13px] text-[var(--ink)]">
                        {previewHandle}.turbostart.dev
                      </span>{" "}
                      link
                    </span>
                  </li>
                  <li className="flex gap-2.5">
                    <span className="font-mono text-[var(--signal)]">✓</span>
                    <span>Official iOS, Android, desktop &amp; web app pairing</span>
                  </li>
                  <li className="flex gap-2.5">
                    <span className="font-mono text-[var(--signal)]">✓</span>
                    <span>Persistent workspace disk + 300ms baseline rollback</span>
                  </li>
                  <li className="flex gap-2.5">
                    <span className="font-mono text-[var(--signal)]">✓</span>
                    <span>Self-service restart, reboot, and T3 Code updates</span>
                  </li>
                  <li className="flex gap-2.5">
                    <span className="font-mono text-[var(--signal)]">✓</span>
                    <span>Bring your own Claude, Codex, or Gemini subscriptions</span>
                  </li>
                </ul>
              </div>

              <button
                type="button"
                onClick={() => setModalState({ open: true, plan: "personal" })}
                className="mt-8 w-full cursor-pointer rounded-[4px] bg-[var(--btn-bg)] px-4 py-2.5 text-[14px] font-medium text-[var(--btn-fg)] transition hover:bg-[var(--btn-hover)]"
              >
                Start hosting — $15/mo →
              </button>
            </div>

            {/* Business & Teams Tier */}
            <div
              id="teams"
              className="flex flex-col justify-between bg-[var(--surface-subtle)] p-7"
            >
              <div>
                <div className="flex items-center justify-between">
                  <span className="font-mono text-[12px] uppercase tracking-[0.1em] text-[var(--ink-muted)]">
                    Business &amp; Teams
                  </span>
                  <span className="rounded-[3px] border border-[var(--border)] bg-[var(--surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--ink-secondary)]">
                    5 to 1,000+ servers
                  </span>
                </div>

                <div className="mt-4 flex items-baseline gap-1.5">
                  <span className="font-mono text-[32px] font-semibold tracking-[-0.03em] text-[var(--ink)]">
                    Per server
                  </span>
                </div>

                <p className="mt-3 text-[14px] leading-relaxed text-[var(--ink-secondary)]">
                  Roll out hosted T3 Code across your business without making every employee buy and
                  configure their own cloud setup.
                </p>

                <ul className="mt-6 space-y-2.5 border-t border-[var(--border)] pt-6 text-[14px] text-[var(--ink-secondary)]">
                  <li className="flex gap-2.5">
                    <span className="font-mono text-[var(--signal)]">✓</span>
                    <span>Spin up and manage as many isolated servers as you need</span>
                  </li>
                  <li className="flex gap-2.5">
                    <span className="font-mono text-[var(--signal)]">✓</span>
                    <span>Preload company skills &amp; AGENTS.md onto every seat</span>
                  </li>
                  <li className="flex gap-2.5">
                    <span className="font-mono text-[var(--signal)]">✓</span>
                    <span>Single company billing with per-employee isolation</span>
                  </li>
                  <li className="flex gap-2.5">
                    <span className="font-mono text-[var(--signal)]">✓</span>
                    <span>Larger machine specs &amp; team dashboard coming soon</span>
                  </li>
                </ul>
              </div>

              <button
                type="button"
                onClick={() => setModalState({ open: true, plan: "business" })}
                className="mt-8 w-full cursor-pointer rounded-[4px] border border-[var(--border-strong)] bg-[var(--surface)] px-4 py-2.5 text-[14px] font-medium text-[var(--ink)] transition hover:bg-[var(--surface-hover)]"
              >
                Set up your team →
              </button>
            </div>
          </div>
        </section>

        {/* SECTION 04: OPEN SOURCE & WHAT'S NEXT */}
        <section className="border-t border-[var(--border)] px-5 py-12 sm:px-10">
          <div className="grid gap-8 md:grid-cols-2">
            <div>
              <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--ink-muted)]">
                04 · Open source &amp; auditable
              </p>
              <h2 className="mt-2.5 text-[20px] font-semibold tracking-[-0.02em] text-[var(--ink)]">
                Nothing hidden between your phone and your server.
              </h2>
              <p className="mt-2 text-[14px] leading-relaxed text-[var(--ink-secondary)]">
                turbostart&apos;s edge proxy, setup blueprint, and provisioning stack are built to
                be publicly auditable so you can verify we never log or harvest your prompts, code,
                or provider tokens.
              </p>
              <a
                href={GITHUB_URL}
                target="_blank"
                rel="noreferrer"
                className="mt-4 inline-flex items-center gap-1.5 font-mono text-[12px] text-[var(--ink)] underline decoration-[var(--border-strong)] underline-offset-4 transition hover:decoration-[var(--ink)]"
              >
                github.com/clutchd/turbostart →
              </a>
            </div>

            <div className="rounded-[4px] border border-[var(--border)] bg-[var(--surface-subtle)] p-5">
              <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-[var(--ink-muted)]">
                What&apos;s next
              </p>
              <p className="mt-2 text-[14px] leading-relaxed text-[var(--ink-secondary)]">
                We&apos;re starting by making hosted T3 Code effortless. Over time, turbostart will
                bring the same one-click, normie-friendly cloud hosting to other great open-source
                AI tools — always running the real upstream software on isolated boxes you control.
              </p>
              <div className="mt-4 flex flex-wrap gap-2 font-mono text-[11px] text-[var(--ink-muted)]">
                <span className="rounded-[3px] border border-[var(--border)] bg-[var(--surface)] px-2 py-0.5 text-[var(--ink)]">
                  T3 Code · Live
                </span>
                <span className="rounded-[3px] border border-[var(--border)] bg-[var(--surface)] px-2 py-0.5">
                  Team dashboard · Next
                </span>
                <span className="rounded-[3px] border border-[var(--border)] bg-[var(--surface)] px-2 py-0.5">
                  More hosted tools · Planned
                </span>
              </div>
            </div>
          </div>
        </section>

        {/* FOOTER */}
        <footer className="border-t border-[var(--border)] px-5 py-8 sm:px-10">
          <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
            <div className="flex items-center gap-2.5 font-mono text-[12px] text-[var(--ink-secondary)]">
              <TurbostartMark className="h-4 w-4" />
              <span>turbostart by Clutchd, LLC</span>
              <span className="text-[var(--border-strong)]">·</span>
              <span className="inline-flex items-center gap-1.5 text-[var(--ink-muted)]">
                <span
                  className="h-1.5 w-1.5 rounded-full"
                  style={{
                    backgroundColor:
                      edgeStatus === "online"
                        ? "var(--signal)"
                        : edgeStatus === "offline"
                          ? "var(--danger)"
                          : "var(--ink-muted)",
                  }}
                />
                {edgeStatus === "online"
                  ? "api.turbostart.dev online"
                  : edgeStatus === "offline"
                    ? "status unavailable"
                    : "checking status"}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-5 font-mono text-[12px] text-[var(--ink-muted)]">
              <a
                href={GITHUB_URL}
                target="_blank"
                rel="noreferrer"
                className="transition hover:text-[var(--ink)]"
              >
                GitHub
              </a>
              <a
                href="https://api.turbostart.dev/api/health"
                target="_blank"
                rel="noreferrer"
                className="transition hover:text-[var(--ink)]"
              >
                Status
              </a>
              <a href="mailto:william@clutchd.com" className="transition hover:text-[var(--ink)]">
                Contact
              </a>
            </div>
          </div>

          <p className="mt-5 max-w-[780px] text-[12px] leading-relaxed text-[var(--ink-muted)]">
            Unofficial hosting notice: turbostart is an independent, unofficial managed hosting
            service operated by Clutchd, LLC for the MIT-licensed T3 Code project. turbostart is not
            affiliated with, endorsed by, or maintained by T3 Tools, Inc.
          </p>
        </footer>
      </main>

      <OnboardingModal
        key={`${modalState.open}-${modalState.plan}-${previewHandle}`}
        open={modalState.open}
        initialHandle={previewHandle}
        initialPlan={modalState.plan}
        onClose={() => setModalState((prev) => ({ ...prev, open: false }))}
      />
    </div>
  );
}
