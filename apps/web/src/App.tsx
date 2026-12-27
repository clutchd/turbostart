import {
  OFFICIAL_MOBILE_APPS,
  dashboardReturnPath,
  MACHINE_TIERS,
  MACHINE_TIER_SPECS,
  type MachineTier,
  monthlyPriceUsd,
  validateHandle,
} from "@turbostart/core";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  Component,
  type ReactNode,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  type AccountInfo,
  type DashboardPayload,
  STATUS_URL,
  STUDIO_DEMO_URL,
  fetchCurrentAccount,
  countSignupStep,
  getApiBaseUrl,
  isCanaryHost,
  prefetchDashboard,
  readCachedAccount,
} from "./api.ts";
import {
  type EdgeStatus,
  shouldFetchAccountOnEffect,
  shouldFetchHealthOnEffect,
} from "./bootstrap.ts";
import { requestedApproval } from "./components/AgentApproval.tsx";
import { Canopy } from "./components/Canopy.tsx";
import {
  ActivityIcon,
  ArrowRightIcon,
  ArrowUpRightIcon,
  GlobeIcon,
  QrIcon,
  PhoneIcon,
  CodeIcon,
  BoltIcon,
  ShieldIcon,
  UsersIcon,
} from "./components/Icons.tsx";
import { LoginPage } from "./components/LoginPage.tsx";
import { BrandMark } from "./components/Mark.tsx";
import { OnboardingModal } from "./components/OnboardingModal.tsx";
import { OnboardingPage } from "./components/OnboardingPage.tsx";
import { ProviderMark } from "./components/ProviderMark.tsx";
import { ServerPreview } from "./components/ServerPreview.tsx";
import "./home.css";
import { flashPressed, isEditableTarget } from "./keyboard.ts";

const GITHUB_URL = "https://github.com/clutchd/turbostart";

const preloadDashboardPage = () => import("./components/DashboardPage.tsx");

const DashboardPage = lazy(() =>
  preloadDashboardPage().then((m) => ({ default: m.DashboardPage })),
);

class DashboardLoadBoundary extends Component<
  { readonly children: ReactNode },
  { readonly failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    if (this.state.failed) {
      return (
        <section className="mx-auto flex min-h-[40vh] max-w-md flex-col items-center justify-center gap-3 py-16 text-center">
          <p className="text-sm text-[var(--ink-secondary)]">Could not load the dashboard.</p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="btn-secondary h-9 cursor-pointer px-4"
          >
            Reload page
          </button>
        </section>
      );
    }
    return this.props.children;
  }
}

const HealthResponseSchema = Schema.Struct({
  checkoutEnabled: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
});

type AppRoute =
  | { readonly kind: "home" }
  | { readonly kind: "login"; readonly initialEmail?: string; readonly nextPath?: string }
  | { readonly kind: "dashboard" }
  | {
      readonly kind: "onboarding";
      readonly id: string;
      readonly token: string;
    };

function readAppRoute(): AppRoute {
  const path = window.location.pathname;
  const params = new URLSearchParams(window.location.search);
  if (path === "/login") {
    return {
      kind: "login",
      initialEmail: params.get("email") ?? undefined,
      nextPath: dashboardReturnPath(params.get("next")),
    };
  }
  if (path === "/dashboard") return { kind: "dashboard" };
  if (path === "/onboarding") {
    return { kind: "onboarding", id: params.get("id") ?? "", token: params.get("token") ?? "" };
  }
  return { kind: "home" };
}

export function App() {
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    document.documentElement.dataset.theme === "dark" ? "dark" : "light",
  );
  const [route, setRoute] = useState<AppRoute>(() => readAppRoute());
  const [account, setAccount] = useState<AccountInfo | null>(() => readCachedAccount());
  const [checkoutCanceled, setCheckoutCanceled] = useState<boolean>(
    () => new URLSearchParams(window.location.search).get("canceled") === "1",
  );
  const [rawHandle, setRawHandle] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    const start = params.get("start");
    return checkoutCanceled || start === "1" || start === "invite"
      ? (params.get("handle") ?? "").toLowerCase()
      : "";
  });
  const [handleTouched, setHandleTouched] = useState(false);
  const [edgeStatus, setEdgeStatus] = useState<EdgeStatus>("unknown");
  const [checkoutEnabled, setCheckoutEnabled] = useState<boolean | null>(null);
  const [tier, setTier] = useState<MachineTier>(() => {
    const value = new URLSearchParams(window.location.search).get("tier");
    return MACHINE_TIERS.find((size) => size === value) ?? "starter";
  });
  const [modalState, setModalState] = useState<{
    readonly open: boolean;
    readonly instant: boolean;
  }>(() => {
    const start = new URLSearchParams(window.location.search).get("start");
    return {
      open: route.kind === "home" && (start === "1" || start === "invite"),
      instant: false,
    };
  });

  const heroInputRef = useRef<HTMLInputElement>(null);
  const heroSubmitRef = useRef<HTMLButtonElement>(null);
  const themeButtonRef = useRef<HTMLButtonElement>(null);
  const accountCheckedRef = useRef(false);
  const onDashboard = route.kind === "dashboard";

  useEffect(() => {
    function onPopState() {
      setRoute(readAppRoute());
    }
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    if (!shouldFetchAccountOnEffect({ onDashboard, accountChecked: accountCheckedRef.current })) {
      return;
    }
    let active = true;
    fetchCurrentAccount()
      .then((res) => {
        if (active) {
          accountCheckedRef.current = true;
          setAccount(res.account);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [onDashboard]);

  const needsHealth = shouldFetchHealthOnEffect({
    edgeStatus,
    onDashboard,
    modalOpen: modalState.open,
  });

  useEffect(() => {
    if (edgeStatus === "offline") {
      const retry = () => setEdgeStatus("unknown");
      window.addEventListener("online", retry);
      return () => window.removeEventListener("online", retry);
    }
    if (!needsHealth) {
      return;
    }
    let active = true;
    fetch(`${getApiBaseUrl()}/api/health`, { signal: AbortSignal.timeout(8000) })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error("unhealthy"))))
      .then(Schema.decodeUnknownOption(HealthResponseSchema))
      .then((parsed) => {
        if (active) {
          setEdgeStatus("online");
          setCheckoutEnabled(Option.isSome(parsed) && Boolean(parsed.value.checkoutEnabled));
        }
      })
      .catch(() => {
        if (active) setEdgeStatus("offline");
      });
    return () => {
      active = false;
    };
  }, [edgeStatus, needsHealth]);

  useEffect(() => {
    if (route.kind === "home" && !checkoutCanceled) countSignupStep("visit");
    if (modalState.open) countSignupStep("signup");
  }, [route.kind, modalState.open, checkoutCanceled]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === "dark" ? "light" : "dark";
      const root = document.documentElement;
      root.dataset.theme = next;
      localStorage.setItem("turbostart-theme", next);
      return next;
    });
  }, []);

  const closeModal = useCallback(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.has("start")) {
      url.searchParams.delete("start");
      window.history.replaceState({}, "", url);
    }
    setModalState((prev) => ({ ...prev, open: false }));
  }, []);

  const navigateTo = useCallback((nextPath: string, nextRoute: AppRoute) => {
    if (nextRoute.kind === "dashboard") {
      void preloadDashboardPage().catch(() => undefined);
    }
    window.history.pushState({}, "", nextPath);
    setRoute(nextRoute);
    window.scrollTo(0, 0);
  }, []);

  const handleSignedIn = useCallback((signedIn: AccountInfo) => {
    accountCheckedRef.current = true;
    setAccount(signedIn);
  }, []);

  const handleDashboardLoaded = useCallback(
    (payload: Pick<DashboardPayload, "account" | "checkoutEnabled">) => {
      accountCheckedRef.current = true;
      setAccount(payload.account);
      setCheckoutEnabled(Boolean(payload.checkoutEnabled));
      setEdgeStatus("online");
    },
    [],
  );

  const openOnboarding = useCallback(
    (input: { readonly id: string; readonly token: string }) => {
      const nextUrl = `/onboarding?id=${encodeURIComponent(input.id)}&token=${encodeURIComponent(input.token)}`;
      setModalState((prev) => ({ ...prev, open: false }));
      setCheckoutCanceled(false);
      navigateTo(nextUrl, { kind: "onboarding", id: input.id, token: input.token });
      void fetchCurrentAccount()
        .then((res) => {
          accountCheckedRef.current = true;
          setAccount(res.account);
        })
        .catch(() => undefined);
    },
    [navigateTo],
  );

  const goHome = useCallback(() => {
    navigateTo("/", { kind: "home" });
  }, [navigateTo]);

  const goDashboard = useCallback(() => {
    navigateTo("/dashboard", { kind: "dashboard" });
  }, [navigateTo]);

  const goLogin = useCallback(
    (options?: { readonly email?: string; readonly nextPath?: string }) => {
      const params = new URLSearchParams();
      if (options?.email) params.set("email", options.email);
      if (options?.nextPath && options.nextPath.startsWith("/")) {
        params.set("next", options.nextPath);
      }
      const query = params.toString();
      navigateTo(query ? `/login?${query}` : "/login", {
        kind: "login",
        initialEmail: options?.email,
        nextPath: options?.nextPath,
      });
    },
    [navigateTo],
  );

  const requireDashboardLogin = useCallback(() => {
    accountCheckedRef.current = true;
    setAccount(null);
    const params = new URLSearchParams(window.location.search);
    const approvalId = requestedApproval(params);
    const target = params.get("connect");
    const sessionId = params.get("session_id");
    const inspect = params.get("inspect");
    const nextPath =
      params.get("checkout") === "success" && sessionId
        ? `/dashboard?checkout=success&session_id=${encodeURIComponent(sessionId)}`
        : approvalId
          ? `/dashboard?approval=${approvalId}`
          : target
            ? `/dashboard?connect=${encodeURIComponent(target)}`
            : inspect
              ? dashboardReturnPath("/dashboard?inspect=" + inspect)
              : undefined;
    goLogin({ email: params.get("email") ?? undefined, nextPath });
  }, [goLogin]);

  useEffect(() => {
    if (modalState.open) return;

    function onKeyDown(e: KeyboardEvent) {
      if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;

      if (e.key === "Escape" && document.activeElement === heroInputRef.current) {
        heroInputRef.current?.blur();
        return;
      }

      if (isEditableTarget(e.target)) return;

      const key = e.key.toLowerCase();
      if (key === "t" && !document.querySelector('dialog[open], [role="dialog"]')) {
        toggleTheme();
        flashPressed(themeButtonRef.current);
        return;
      }
      if (route.kind !== "home") return;
      if (e.key === "/") {
        e.preventDefault();
        heroInputRef.current?.focus();
        heroInputRef.current?.select();
        return;
      }
      if (key === "g") {
        e.preventDefault();
        flashPressed(heroSubmitRef.current);
        setModalState({ open: true, instant: true });
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modalState.open, route.kind, toggleTheme]);

  const handleCheck = validateHandle(rawHandle, account);
  const showHandleError =
    handleTouched &&
    rawHandle.trim().length > 0 &&
    !handleCheck.ok &&
    !handleCheck.requiresVerification;
  const previewHandle = /^[a-z0-9]{1,32}$/.test(rawHandle) ? rawHandle : "studio";
  const typedHandle = handleCheck.ok || handleCheck.requiresVerification ? rawHandle : "";
  const canary = isCanaryHost();
  const collectingEmails = checkoutEnabled === false;

  return (
    <div className="flex min-h-dvh flex-col bg-[var(--surface-canvas)] text-[var(--ink-primary)]">
      <a href="#main-content" className="skip-link">
        Skip to content
      </a>

      <header className="site-header hairline-b sticky top-0 bg-[var(--surface-header)]">
        <div
          className={`page-width relative flex h-16 items-center justify-between sm:h-[72px] ${route.kind === "home" ? "home-width" : ""}`}
        >
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            <a
              href="/"
              onClick={(e) => {
                if (route.kind !== "home") {
                  e.preventDefault();
                  goHome();
                }
              }}
              className="flex items-center gap-2 text-[var(--ink-primary)] no-underline"
            >
              <BrandMark className="size-7 text-[var(--ink-primary)]" />
              <span className="text-[21px] font-[650] tracking-[-.055em] leading-none whitespace-nowrap max-[360px]:text-base">
                turbostart
              </span>
            </a>
            {canary && (
              <span className="badge badge-warning max-[390px]:px-1 max-[390px]:text-[10px]">
                Canary
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2 sm:gap-4">
            {route.kind === "home" && (
              <nav
                aria-label="Primary"
                className="absolute left-1/2 hidden -translate-x-1/2 items-center gap-8 whitespace-nowrap text-sm text-[var(--ink-secondary)] min-[860px]:flex"
              >
                <a href="#how-it-works" className="hover:text-[var(--ink-primary)]">
                  How it works
                </a>
                <a href="#features" className="hover:text-[var(--ink-primary)]">
                  Use cases
                </a>
                <a
                  href="#pricing"
                  className="inline-flex items-center gap-0.5 hover:text-[var(--ink-primary)]"
                >
                  Pricing
                </a>
                <a
                  href={GITHUB_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-0.5 hover:text-[var(--ink-primary)]"
                >
                  GitHub <ArrowUpRightIcon />
                </a>
              </nav>
            )}

            {route.kind !== "dashboard" && route.kind !== "login" && (
              <a
                href={account ? "/dashboard" : "/login"}
                onMouseEnter={() => {
                  if (account) {
                    prefetchDashboard();
                    void preloadDashboardPage().catch(() => undefined);
                  }
                }}
                onFocus={() => {
                  if (account) {
                    prefetchDashboard();
                    void preloadDashboardPage().catch(() => undefined);
                  }
                }}
                onClick={(e) => {
                  e.preventDefault();
                  if (account) goDashboard();
                  else goLogin();
                }}
                className="btn-secondary order-last h-9 px-4 no-underline"
              >
                {account ? "Dashboard" : "Sign in"}
              </a>
            )}

            <button
              ref={themeButtonRef}
              type="button"
              onClick={toggleTheme}
              aria-label={
                theme === "dark" ? "Switch to light theme (T)" : "Switch to dark theme (T)"
              }
              title="Toggle theme (T)"
              className="btn-ghost size-9 cursor-pointer"
            >
              {theme === "dark" ? (
                <svg
                  viewBox="0 0 18 18"
                  fill="none"
                  aria-hidden="true"
                  className="block h-4 w-4 shrink-0"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                >
                  <circle cx="9" cy="9" r="3.25" />
                  <path d="M9 1.75v1.5M9 14.75v1.5M1.75 9h1.5M14.75 9h1.5M3.87 3.87l1.06 1.06M13.07 13.07l1.06 1.06M14.13 3.87l-1.06 1.06M4.93 13.07l-1.06 1.06" />
                </svg>
              ) : (
                <svg
                  viewBox="0 0 18 18"
                  fill="none"
                  aria-hidden="true"
                  className="block h-4 w-4 shrink-0"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M14.75 10.6a5.75 5.75 0 0 1-7.35-7.35A6 6 0 1 0 14.75 10.6Z" />
                </svg>
              )}
            </button>
          </div>
        </div>
      </header>

      <main
        id="main-content"
        className={`page-width flex-1 ${route.kind === "home" ? "home-width" : ""}`}
      >
        {Match.value(route).pipe(
          Match.discriminatorsExhaustive("kind")({
            onboarding: (current) => (
              <OnboardingPage
                key={current.id}
                id={current.id}
                token={current.token}
                onBackHome={goHome}
                onOpenDashboard={goDashboard}
              />
            ),
            login: (current) => (
              <LoginPage
                initialEmail={current.initialEmail}
                onAuthenticated={(signedIn) => {
                  handleSignedIn(signedIn);
                  if (current.nextPath) {
                    navigateTo(current.nextPath, { kind: "dashboard" });
                  } else {
                    goDashboard();
                  }
                }}
                onBackHome={goHome}
              />
            ),
            dashboard: () => (
              <DashboardLoadBoundary>
                <Suspense
                  fallback={
                    <section className="flex min-h-[40vh] items-center justify-center py-16">
                      <p aria-live="polite" className="tui-label inline-flex items-center">
                        Loading dashboard…
                      </p>
                    </section>
                  }
                >
                  <DashboardPage
                    onSignedIn={handleSignedIn}
                    onDashboardLoaded={handleDashboardLoaded}
                    onRequireLogin={requireDashboardLogin}
                    onSignedOut={() => {
                      accountCheckedRef.current = true;
                      setAccount(null);
                      goHome();
                    }}
                    onOpenOnboarding={openOnboarding}
                  />
                </Suspense>
              </DashboardLoadBoundary>
            ),
            home: () => (
              <>
                {checkoutCanceled && (
                  <div className="surface-well mx-auto mt-6 flex max-w-2xl items-center justify-between gap-4 px-4 py-2.5 text-[13.5px] text-[var(--ink-secondary)]">
                    <span>Checkout canceled. You can pick up where you left off.</span>
                    <button
                      type="button"
                      className="text-link cursor-pointer"
                      onClick={() => setModalState({ open: true, instant: false })}
                    >
                      Resume
                    </button>
                    <button
                      type="button"
                      onClick={() => setCheckoutCanceled(false)}
                      className="btn-ghost h-7 cursor-pointer px-2 text-[12.5px]"
                    >
                      Dismiss
                    </button>
                  </div>
                )}

                <section className="hero">
                  <Canopy />
                  <h1>
                    Your AI agent, <em>anywhere.</em>
                  </h1>
                  <p className="hero-copy">
                    Check sales or draft a reply from your phone, even with your laptop closed.
                    Connect your tools to T3 Code through MCP.
                  </p>
                  <form
                    className="claim"
                    aria-busy={edgeStatus === "unknown"}
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!collectingEmails && rawHandle.trim()) {
                        setHandleTouched(true);
                        if (!handleCheck.ok && !handleCheck.requiresVerification) return;
                      }
                      setModalState({ open: true, instant: false });
                    }}
                    noValidate
                  >
                    <div
                      className={
                        collectingEmails
                          ? "flex items-center justify-center gap-5 py-1.5"
                          : "claim-row"
                      }
                    >
                      {!collectingEmails && (
                        <label className="input-shell" data-invalid={showHandleError || undefined}>
                          <GlobeIcon className="size-[18px]" />
                          <input
                            ref={heroInputRef}
                            id="hero-handle"
                            type="text"
                            aria-label="Server address"
                            aria-describedby="address-hint"
                            value={rawHandle}
                            onChange={(e) => setRawHandle(e.target.value.toLowerCase())}
                            maxLength={32}
                            onBlur={() => {
                              if (rawHandle.trim()) setHandleTouched(true);
                            }}
                            spellCheck={false}
                            autoCorrect="off"
                            autoComplete="off"
                            data-lpignore="true"
                            data-1p-ignore=""
                            autoCapitalize="none"
                            placeholder="mystudio"
                            aria-invalid={showHandleError}
                          />
                          <span>.turbostart.dev</span>
                        </label>
                      )}
                      <button
                        ref={heroSubmitRef}
                        type="submit"
                        title={collectingEmails ? "Get notified (G)" : "Get started (G)"}
                        className="btn-primary"
                      >
                        {collectingEmails ? "Get notified" : "Get started"} <ArrowRightIcon />
                      </button>
                      {collectingEmails && (
                        <a
                          className="text-link inline-flex items-center gap-1 text-sm"
                          href={STUDIO_DEMO_URL}
                          target="_blank"
                          rel="noreferrer"
                          onClick={() => countSignupStep("demo")}
                        >
                          Try the demo <ArrowUpRightIcon />
                        </a>
                      )}
                    </div>
                    <div id="address-hint">
                      {showHandleError ? (
                        <span role="alert" className="text-[var(--danger)]">
                          {handleCheck.reason}
                        </span>
                      ) : (
                        <>
                          {collectingEmails
                            ? `Coming soon · From $${monthlyPriceUsd("starter")}/month`
                            : `From $${monthlyPriceUsd("starter")}/month per server · Cancel anytime`}
                          <span aria-hidden="true">·</span>AI usage separate
                        </>
                      )}
                    </div>
                  </form>
                  <ServerPreview
                    handle={previewHandle}
                    theme={theme}
                    shortcutsEnabled={!modalState.open}
                  />
                </section>

                <section id="how-it-works" className="home-section">
                  <h2>
                    From signup to <em>first task.</em>
                  </h2>
                  <ol className="steps">
                    <li>
                      <div className="step-art">
                        <span className="step-host">
                          <GlobeIcon />
                          <span className="truncate">{previewHandle}</span>
                          <span>.turbostart.dev</span>
                        </span>
                      </div>
                      <h3>Pick your address</h3>
                      <p>
                        Choose an address and confirm your email. When you subscribe, we install
                        official T3 Code on your private server.
                      </p>
                    </li>
                    <li>
                      <div className="step-art">
                        <div className="scan-icon">
                          <QrIcon className="size-[66px]" />
                        </div>
                      </div>
                      <h3>Open T3 Code</h3>
                      <p>
                        Use your browser or paste the pairing link into T3 Code on{" "}
                        <a
                          href={OFFICIAL_MOBILE_APPS.ios}
                          target="_blank"
                          rel="noreferrer"
                          className="text-link"
                        >
                          iPhone
                        </a>{" "}
                        or{" "}
                        <a
                          href={OFFICIAL_MOBILE_APPS.android}
                          target="_blank"
                          rel="noreferrer"
                          className="text-link"
                        >
                          Android
                        </a>
                        .
                      </p>
                    </li>
                    <li>
                      <div className="step-art">
                        {(["Claude", "Codex", "Gemini"] as const).map((name) => (
                          <span className="step-provider" key={name}>
                            <ProviderMark name={name} />
                          </span>
                        ))}
                      </div>
                      <h3>Connect your tools</h3>
                      <p>
                        Sign in with your own Claude, Codex, or Gemini account. Use MCP to give your
                        agent access to the apps you choose.
                      </p>
                    </li>
                  </ol>
                </section>

                <section id="features" className="home-section">
                  <h2>
                    Your agent <em>at work.</em>
                  </h2>
                  <div className="features">
                    {[
                      {
                        icon: ActivityIcon,
                        title: "How did sales change?",
                        text: "Ask for a chart of last week’s revenue, then find out which orders drove Sunday’s jump.",
                      },
                      {
                        icon: UsersIcon,
                        title: "Who’s waiting on us?",
                        text: "Find support tickets that need a reply and have your agent draft a response for each one.",
                      },
                      {
                        icon: PhoneIcon,
                        title: "What’s my next meeting?",
                        text: "Check your calendar and pull up the notes from your last call before you walk in.",
                      },
                      {
                        icon: CodeIcon,
                        title: "Where your tools run",
                        text: "Connect a remote MCP server or run one in your workspace. Tools that run only on your laptop need it to stay online.",
                      },
                      {
                        icon: ShieldIcon,
                        title: "Your private workspace",
                        text: "Your files and tool settings stay on your private disk between sessions. Restore a snapshot from your dashboard.",
                      },
                      {
                        icon: BoltIcon,
                        title: "Away from your desk",
                        text: "Active tasks can keep running when you close your laptop. Your server sleeps when idle and wakes when you reconnect.",
                      },
                    ].map(({ icon: Icon, title, text }) => (
                      <div key={title}>
                        <Icon className="size-[22px]" />
                        <h3>{title}</h3>
                        <p>{text}</p>
                      </div>
                    ))}
                  </div>
                </section>

                <section id="pricing" className="pricing" aria-labelledby="pricing-title">
                  <h2 id="pricing-title">
                    Choose your <em>server.</em>
                  </h2>
                  <p>
                    Every size includes private T3 Code hosting, mobile access, snapshots, and MCP
                    support.
                  </p>
                  <div className="machine-grid">
                    {MACHINE_TIERS.map((size) => {
                      const spec = MACHINE_TIER_SPECS[size];
                      return (
                        <article key={size}>
                          <h3>{spec.label}</h3>
                          <div className="price">
                            <span>${monthlyPriceUsd(size)}</span> / month
                          </div>
                          <p>{spec.description}</p>
                          <div className="machine-specs">
                            Up to {spec.maxCpus} vCPUs · {spec.maxRamGb} GB RAM
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setTier(size);
                              setModalState({ open: true, instant: false });
                            }}
                            className="btn-primary h-11 w-full cursor-pointer px-4 text-sm"
                          >
                            <span>
                              {collectingEmails ? "Notify me about " : "Choose "}
                              {spec.label}
                            </span>
                            <ArrowRightIcon />
                          </button>
                        </article>
                      );
                    })}
                  </div>
                  <p className="pricing-note">
                    Prices are per server. Servers sleep when idle and wake on demand. Bring your
                    own AI account. Cancel anytime in Billing.
                  </p>
                </section>
              </>
            ),
          }),
        )}
      </main>

      <footer
        className="hairline-t mt-auto"
        style={{ paddingBottom: "max(2rem, env(safe-area-inset-bottom))" }}
      >
        <div className={`page-width pt-6 ${route.kind === "home" ? "home-width" : ""}`}>
          <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
            <div className="flex flex-wrap items-center gap-2.5 text-xs text-[var(--ink-secondary)]">
              <BrandMark className="h-4 w-4" />
              <span className="font-display text-sm text-[var(--ink-primary)]">turbostart</span>
              <span className="text-[var(--ink-muted)]">by Clutchd, LLC</span>
            </div>

            <div className="flex items-center gap-5 text-[13px]">
              <a href={GITHUB_URL} target="_blank" rel="noreferrer" className="text-link">
                GitHub
              </a>
              <a href={STATUS_URL} target="_blank" rel="noreferrer" className="text-link">
                Status
              </a>
              <a href="mailto:william@clutchd.com" className="text-link">
                Contact
              </a>
            </div>
          </div>

          {route.kind === "home" && (
            <div className="mt-4 hidden flex-wrap items-center gap-x-4 gap-y-2 text-[12px] text-[var(--ink-muted)] pointer-fine:flex">
              {!collectingEmails && (
                <span className="inline-flex items-center gap-1.5">
                  <kbd className="kbd">/</kbd> Edit address
                </span>
              )}
              <span className="inline-flex items-center gap-1.5">
                <kbd className="kbd">1–3</kbd> Views
              </span>
              <span className="inline-flex items-center gap-1.5">
                <kbd className="kbd">C</kbd> Copy
              </span>
              <span className="inline-flex items-center gap-1.5">
                <kbd className="kbd">G</kbd> {collectingEmails ? "Get notified" : "Get started"}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <kbd className="kbd">T</kbd> Theme
              </span>
            </div>
          )}

          <p className="mt-4 max-w-[92ch] text-xs leading-[1.55] text-[var(--ink-muted)]">
            turbostart is an independent hosting service for the MIT-licensed T3 Code project. It is
            not affiliated with, endorsed by, or maintained by T3 Tools, Inc.
          </p>
        </div>
      </footer>

      <OnboardingModal
        key={String(modalState.open)}
        account={account}
        onSignedIn={handleSignedIn}
        offline={edgeStatus === "offline"}
        onRetry={() => setEdgeStatus("unknown")}
        open={modalState.open}
        instant={modalState.instant}
        tier={tier}
        onTierChange={setTier}
        checkoutEnabled={checkoutEnabled}
        initialHandle={typedHandle}
        onClose={closeModal}
      />
    </div>
  );
}
