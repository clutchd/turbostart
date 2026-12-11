import { validateHandle } from "@turbostart/core";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type AccountInfo,
  fetchCurrentAccount,
  getApiBaseUrl,
  isCanaryHost,
  prefetchDashboard,
  readCachedAccount,
} from "./api.ts";
import { DashboardPage } from "./components/DashboardPage.tsx";
import {
  ArrowRightIcon,
  ArrowUpRightIcon,
  CheckIcon,
  QrIcon,
  ServerIcon,
  UsersIcon,
} from "./components/Icons.tsx";
import { LoginPage } from "./components/LoginPage.tsx";
import { TurbostartMark } from "./components/Mark.tsx";
import { OnboardingModal } from "./components/OnboardingModal.tsx";
import { OnboardingPage } from "./components/OnboardingPage.tsx";
import { ServerPreview } from "./components/ServerPreview.tsx";
import { ServerStack } from "./components/ServerStack.tsx";
import { flashPressed, isEditableTarget } from "./keyboard.ts";

const GITHUB_URL = "https://github.com/clutchd/turbostart";
const IOS_APP_URL = "https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824";
const ANDROID_APP_URL = "https://play.google.com/store/apps/details?id=com.t3tools.t3code";

type AppRoute =
  | { readonly kind: "home" }
  | { readonly kind: "login"; readonly initialEmail?: string; readonly nextPath?: string }
  | { readonly kind: "dashboard" }
  | {
      readonly kind: "onboarding";
      readonly id: string;
      readonly token: string;
      readonly stripeSessionId?: string;
    };

function readAppRoute(): AppRoute {
  const path = window.location.pathname;
  const params = new URLSearchParams(window.location.search);
  if (path === "/login") {
    const rawNext = params.get("next") ?? undefined;
    const safeNext =
      rawNext && rawNext.startsWith("/") && !rawNext.startsWith("//") ? rawNext : undefined;
    return {
      kind: "login",
      initialEmail: params.get("email") ?? undefined,
      nextPath: safeNext,
    };
  }
  if (path === "/dashboard") return { kind: "dashboard" };
  if (path === "/onboarding") {
    const id = params.get("id");
    const token = params.get("token");
    if (id && token) {
      return {
        kind: "onboarding",
        id,
        token,
        stripeSessionId: params.get("session_id") ?? undefined,
      };
    }
  }
  return { kind: "home" };
}

export function App() {
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    document.documentElement.dataset.theme === "dark" ? "dark" : "light",
  );
  const [route, setRoute] = useState<AppRoute>(() => readAppRoute());
  const [account, setAccount] = useState<AccountInfo | null>(() => readCachedAccount());
  const [emailDeliveryConfigured, setEmailDeliveryConfigured] = useState(false);
  const [checkoutCanceled, setCheckoutCanceled] = useState<boolean>(
    () => new URLSearchParams(window.location.search).get("canceled") === "1",
  );
  const [rawHandle, setRawHandle] = useState("");
  const [handleTouched, setHandleTouched] = useState(false);
  const [edgeStatus, setEdgeStatus] = useState<"unknown" | "online" | "offline">("unknown");
  const [checkoutEnabled, setCheckoutEnabled] = useState(false);
  const [modalState, setModalState] = useState<{
    readonly open: boolean;
    readonly instant: boolean;
  }>({ open: false, instant: false });

  const heroInputRef = useRef<HTMLInputElement>(null);
  const heroSubmitRef = useRef<HTMLButtonElement>(null);
  const themeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    function onPopState() {
      setRoute(readAppRoute());
    }
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    let active = true;
    fetchCurrentAccount()
      .then((res) => {
        if (active) {
          setAccount(res.account);
          setEmailDeliveryConfigured(res.emailDeliveryConfigured);
          if (res.account) {
            prefetchDashboard();
          }
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    fetch(`${getApiBaseUrl()}/api/health`)
      .then((res) =>
        res.ok
          ? (res.json() as Promise<{ readonly checkoutEnabled?: boolean }>)
          : Promise.reject(new Error("unhealthy")),
      )
      .then((data) => {
        if (active) {
          setEdgeStatus("online");
          setCheckoutEnabled(Boolean(data.checkoutEnabled));
        }
      })
      .catch(() => {
        if (active) setEdgeStatus("offline");
      });
    return () => {
      active = false;
    };
  }, []);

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
    setModalState((prev) => ({ ...prev, open: false }));
  }, []);

  const navigateTo = useCallback((nextPath: string, nextRoute: AppRoute) => {
    window.history.pushState({}, "", nextPath);
    setRoute(nextRoute);
  }, []);

  const openOnboarding = useCallback(
    (input: { readonly id: string; readonly token: string }) => {
      const nextUrl = `/onboarding?id=${encodeURIComponent(input.id)}&token=${encodeURIComponent(input.token)}`;
      setModalState((prev) => ({ ...prev, open: false }));
      setCheckoutCanceled(false);
      navigateTo(nextUrl, { kind: "onboarding", id: input.id, token: input.token });
      void fetchCurrentAccount()
        .then((res) => setAccount(res.account))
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

  const handleCheck = validateHandle(rawHandle);
  const showHandleError = handleTouched && rawHandle.trim().length > 0 && !handleCheck.ok;
  const previewHandle =
    rawHandle.trim().length > 0 && handleCheck.ok ? handleCheck.handle : "clutchd";
  const typedHandle = rawHandle.trim().length > 0 && handleCheck.ok ? handleCheck.handle : "";
  const canary = isCanaryHost();

  return (
    <div className="flex min-h-dvh flex-col bg-[var(--surface-canvas)] text-[var(--ink-primary)]">
      <a href="#main-content" className="skip-link">
        Skip to content
      </a>

      <header
        className="hairline-b sticky top-0 bg-[var(--surface-header)]"
        style={{ zIndex: "var(--z-sticky)" }}
      >
        <div className="page-width flex h-16 items-center justify-between">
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
              <TurbostartMark className="h-6 w-6" />
              <span className="font-display text-[18px] leading-none whitespace-nowrap max-[360px]:text-base">
                turbostart
              </span>
            </a>
            {canary && (
              <span className="badge badge-warning max-[390px]:px-1 max-[390px]:text-[10px]">
                Canary
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-4">
            {route.kind === "home" && (
              <nav
                aria-label="Primary"
                className="mr-2 hidden items-center gap-6 text-[13px] font-medium sm:flex"
              >
                <a
                  href="#pricing"
                  className="text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                >
                  Pricing
                </a>
                <a
                  href={GITHUB_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                >
                  GitHub
                </a>
              </nav>
            )}

            {route.kind !== "dashboard" && (
              <a
                href={account ? "/dashboard" : "/login"}
                onMouseEnter={() => {
                  if (account) prefetchDashboard();
                }}
                onFocus={() => {
                  if (account) prefetchDashboard();
                }}
                onClick={(e) => {
                  e.preventDefault();
                  if (account) goDashboard();
                  else goLogin();
                }}
                className="btn-secondary h-9 px-3 no-underline"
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
              className="btn-ghost relative flex h-8 w-8 cursor-pointer items-center justify-center before:absolute before:-inset-1"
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

      <main id="main-content" className="page-width flex-1">
        {route.kind === "onboarding" ? (
          <OnboardingPage
            id={route.id}
            token={route.token}
            stripeSessionId={route.stripeSessionId}
            onBackHome={goHome}
            onOpenDashboard={goDashboard}
          />
        ) : route.kind === "login" ? (
          <LoginPage
            emailDeliveryConfigured={emailDeliveryConfigured}
            initialEmail={route.initialEmail}
            onAuthenticated={(signedIn) => {
              setAccount(signedIn);
              if (route.nextPath) {
                navigateTo(route.nextPath, { kind: "dashboard" });
              } else {
                goDashboard();
              }
            }}
            onBackHome={goHome}
          />
        ) : route.kind === "dashboard" ? (
          <DashboardPage
            onRequireLogin={() => {
              const params = new URLSearchParams(window.location.search);
              const emailHint = params.get("email") ?? undefined;
              const connectTarget = params.get("connect");
              const nextPath = connectTarget
                ? `/dashboard?connect=${encodeURIComponent(connectTarget)}`
                : undefined;
              goLogin({ email: emailHint, nextPath });
            }}
            onSignedOut={() => {
              setAccount(null);
              goHome();
            }}
            onOpenOnboarding={openOnboarding}
          />
        ) : (
          <>
            {checkoutCanceled && (
              <div className="surface-well mt-6 flex items-center justify-between gap-4 px-4 py-2.5 text-[13.5px] text-[var(--ink-secondary)]">
                <span>Checkout canceled. Nothing was charged.</span>
                <button
                  type="button"
                  onClick={() => setCheckoutCanceled(false)}
                  className="btn-ghost h-7 cursor-pointer px-2 text-[12.5px]"
                >
                  Dismiss
                </button>
              </div>
            )}

            <section className="grid items-center gap-6 pt-12 pb-10 md:grid-cols-[minmax(0,1.28fr)_minmax(0,1fr)] md:gap-2 md:py-16 lg:py-20">
              <div className="min-w-0">
                <h1 className="font-display text-[clamp(2.6rem,6vw,4.25rem)] leading-[1.04] tracking-[-.055em]">
                  T3 Code,
                  <br />
                  hosted for you<span className="text-[var(--signal)]">.</span>
                </h1>
                <p className="mt-5 max-w-[45ch] text-[16px] leading-[1.6] text-[var(--ink-secondary)] sm:text-[17px]">
                  Get a private server for the official T3 Code app. Scan one QR code and sign in
                  with your Claude, Codex, or Gemini account.
                </p>

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (rawHandle.trim().length > 0) {
                      setHandleTouched(true);
                      if (!handleCheck.ok) return;
                    }
                    setModalState({ open: true, instant: false });
                  }}
                  className="mt-8 max-w-[536px]"
                  noValidate
                >
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-end md:flex-col md:items-stretch lg:flex-row lg:items-end">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <label htmlFor="hero-handle" className="field-label block">
                          Server address
                        </label>
                        <span className="hidden items-center gap-1.5 text-xs text-[var(--ink-muted)] sm:pointer-fine:inline-flex">
                          <kbd className="kbd">/</kbd>
                          <span>to edit</span>
                        </span>
                      </div>

                      <label
                        htmlFor="hero-handle"
                        data-invalid={showHandleError ? "true" : undefined}
                        className="input-shell mt-2 flex h-11 cursor-text items-center px-3.5"
                      >
                        <span className="hidden select-none font-mono text-sm text-[var(--ink-muted)] min-[390px]:inline">
                          https://
                        </span>
                        <input
                          ref={heroInputRef}
                          id="hero-handle"
                          type="text"
                          value={rawHandle}
                          onChange={(e) => setRawHandle(e.target.value)}
                          onBlur={() => {
                            if (rawHandle.trim().length > 0) setHandleTouched(true);
                          }}
                          spellCheck={false}
                          autoComplete="off"
                          data-lpignore="true"
                          data-1p-ignore=""
                          placeholder="clutchd"
                          aria-invalid={showHandleError}
                          className="min-w-0 flex-1 bg-transparent font-mono text-sm font-medium text-[var(--ink-primary)] "
                        />
                        <span className="select-none font-mono text-sm text-[var(--ink-muted)]">
                          .turbostart.dev
                        </span>
                      </label>
                    </div>

                    <button
                      ref={heroSubmitRef}
                      type="submit"
                      title="Start hosting (G)"
                      className="btn-primary h-11 shrink-0 cursor-pointer gap-2.5 whitespace-nowrap px-4 text-sm"
                    >
                      Start hosting <ArrowRightIcon />
                    </button>
                  </div>

                  <div className="mt-3 flex min-h-[22px] flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[13px]">
                    <div>
                      {showHandleError ? (
                        <span
                          role="alert"
                          className="flex items-center gap-1.5"
                          style={{ color: "var(--danger)" }}
                        >
                          <span aria-hidden="true">!</span>
                          <span>{handleCheck.reason}</span>
                        </span>
                      ) : (
                        <span className="tabular-nums text-[var(--ink-muted)]">
                          $9/month per server. Cancel anytime.
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-3.5 text-[var(--ink-muted)]">
                      <a
                        href={IOS_APP_URL}
                        target="_blank"
                        rel="noreferrer"
                        className="text-link inline-flex items-center gap-0.5"
                      >
                        App Store <ArrowUpRightIcon />
                      </a>
                      <a
                        href={ANDROID_APP_URL}
                        target="_blank"
                        rel="noreferrer"
                        className="text-link inline-flex items-center gap-0.5"
                      >
                        Google Play <ArrowUpRightIcon />
                      </a>
                    </div>
                  </div>
                </form>
              </div>

              <div className="hidden md:block">
                <ServerStack />
              </div>
            </section>

            <ServerPreview handle={previewHandle} shortcutsEnabled={!modalState.open} />

            <section className="grid gap-8 py-14 sm:grid-cols-3 sm:gap-10 sm:py-20">
              <div>
                <QrIcon className="mb-4 h-5 w-5 text-[var(--ink-secondary)]" />
                <h2 className="text-[17px] font-semibold">The official app</h2>
                <p className="mt-2 text-sm leading-relaxed text-[var(--ink-secondary)]">
                  We run the unmodified T3 Code server. Connect from your phone or browser and
                  update on your schedule.
                </p>
              </div>
              <div>
                <ServerIcon className="mb-4 h-5 w-5 text-[var(--ink-secondary)]" />
                <h2 className="text-[17px] font-semibold">Private by default</h2>
                <p className="mt-2 text-sm leading-relaxed text-[var(--ink-secondary)]">
                  Each server has its own disk. We monitor uptime without reading your prompts or
                  code. See how it works on{" "}
                  <a href={GITHUB_URL} target="_blank" rel="noreferrer" className="text-link">
                    GitHub
                  </a>
                  .
                </p>
              </div>
              <div>
                <UsersIcon className="mb-4 h-5 w-5 text-[var(--ink-secondary)]" />
                <h2 className="text-[17px] font-semibold">Room for your team</h2>
                <p className="mt-2 text-sm leading-relaxed text-[var(--ink-secondary)]">
                  Invite teammates, assign servers, and manage billing in one place. Keep projects
                  separate with workspaces.
                </p>
              </div>
            </section>

            <section
              id="pricing"
              className="hairline-t grid items-center gap-8 py-14 sm:grid-cols-2 sm:gap-12 sm:py-20"
            >
              <div>
                <h2 className="tui-label">Pricing</h2>
                <p className="mt-3 flex items-baseline gap-3 text-[var(--ink-secondary)]">
                  <span className="font-display text-5xl leading-none text-[var(--ink-primary)]">
                    $9
                  </span>
                  per server, per month
                </p>
                <p className="mt-4 text-sm text-[var(--ink-secondary)]">
                  Use your own AI accounts. No token markup.
                </p>
                <button
                  type="button"
                  onClick={() => setModalState({ open: true, instant: false })}
                  className="btn-primary mt-6 min-h-11 max-w-full cursor-pointer px-4 py-2 text-sm"
                >
                  <span>Reserve {previewHandle}.turbostart.dev</span>
                  <ArrowRightIcon />
                </button>
              </div>
              <div>
                <ul className="space-y-3.5 text-sm text-[var(--ink-secondary)]">
                  {[
                    "Your own turbostart.dev address",
                    "T3 Code on iOS, Android, and the web",
                    "Persistent storage with snapshot recovery",
                    "One-click restarts and updates",
                    "Separate workspaces with no plan upgrade",
                  ].map((item) => (
                    <li key={item} className="flex items-center gap-3">
                      <CheckIcon className="h-4 w-4 text-[var(--signal)]" />
                      {item}
                    </li>
                  ))}
                </ul>
                <p className="mt-6 text-xs text-[var(--ink-muted)]">
                  OpenCode and more agent tools are coming next.
                </p>
              </div>
            </section>
          </>
        )}
      </main>

      <footer
        className="hairline-t mt-auto"
        style={{ paddingBottom: "max(2rem, env(safe-area-inset-bottom))" }}
      >
        <div className="page-width pt-6">
          <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
            <div className="flex flex-wrap items-center gap-2.5 text-xs text-[var(--ink-secondary)]">
              <TurbostartMark className="h-4 w-4" />
              <span className="font-display text-sm text-[var(--ink-primary)]">turbostart</span>
              <span className="text-[var(--ink-muted)]">by Clutchd, LLC</span>
              {edgeStatus !== "unknown" && (
                <span className="inline-flex items-center gap-1.5 text-[var(--ink-muted)]">
                  <span
                    className={`h-1.5 w-1.5 ${edgeStatus === "online" ? "bg-[var(--signal)]" : "bg-[var(--danger)]"}`}
                  />
                  {edgeStatus === "online" ? "Systems online" : "Status unavailable"}
                </span>
              )}
            </div>

            <div className="flex items-center gap-5 text-[13px]">
              <a href={GITHUB_URL} target="_blank" rel="noreferrer" className="text-link">
                GitHub
              </a>
              <a
                href={`${getApiBaseUrl()}/api/health`}
                target="_blank"
                rel="noreferrer"
                className="text-link"
              >
                Status
              </a>
              <a href="mailto:william@clutchd.com" className="text-link">
                Contact
              </a>
            </div>
          </div>

          {route.kind === "home" && (
            <div className="mt-4 hidden flex-wrap items-center gap-x-4 gap-y-2 text-[12px] text-[var(--ink-muted)] pointer-fine:flex">
              <span className="inline-flex items-center gap-1.5">
                <kbd className="kbd">/</kbd> Edit address
              </span>
              <span className="inline-flex items-center gap-1.5">
                <kbd className="kbd">1–3</kbd> Views
              </span>
              <span className="inline-flex items-center gap-1.5">
                <kbd className="kbd">C</kbd> Copy
              </span>
              <span className="inline-flex items-center gap-1.5">
                <kbd className="kbd">G</kbd> Reserve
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
        key={`${modalState.open}-${typedHandle}-${checkoutEnabled}`}
        open={modalState.open}
        instant={modalState.instant}
        checkoutEnabled={checkoutEnabled}
        initialHandle={typedHandle}
        onClose={closeModal}
        onCompProvisionStarted={openOnboarding}
      />
    </div>
  );
}
