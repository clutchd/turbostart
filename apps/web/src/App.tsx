import { validateHandle } from "@turbostart/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { type AccountInfo, fetchCurrentAccount, getApiBaseUrl, isCanaryHost } from "./api.ts";
import { DashboardPage } from "./components/DashboardPage.tsx";
import { LoginPage } from "./components/LoginPage.tsx";
import { TurbostartMark } from "./components/Mark.tsx";
import { OnboardingModal } from "./components/OnboardingModal.tsx";
import { OnboardingPage } from "./components/OnboardingPage.tsx";
import { ServerPreview } from "./components/ServerPreview.tsx";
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
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [emailDeliveryConfigured, setEmailDeliveryConfigured] = useState(false);
  const [checkoutCanceled, setCheckoutCanceled] = useState<boolean>(
    () => new URLSearchParams(window.location.search).get("canceled") === "1",
  );
  const [rawHandle, setRawHandle] = useState("");
  const [handleTouched, setHandleTouched] = useState(false);
  const [edgeStatus, setEdgeStatus] = useState<"checking" | "online" | "offline">("checking");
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
      root.classList.add("theme-switching");
      root.dataset.theme = next;
      localStorage.setItem("turbostart-theme", next);
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          root.classList.remove("theme-switching");
        });
      });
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
    if (modalState.open || route.kind !== "home") return;

    function onKeyDown(e: KeyboardEvent) {
      if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;

      if (e.key === "Escape" && document.activeElement === heroInputRef.current) {
        heroInputRef.current?.blur();
        return;
      }

      if (isEditableTarget(e.target)) return;

      const key = e.key.toLowerCase();
      if (e.key === "/") {
        e.preventDefault();
        heroInputRef.current?.focus();
        heroInputRef.current?.select();
        return;
      }
      if (key === "t") {
        toggleTheme();
        flashPressed(themeButtonRef.current);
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
        className="hairline-b sticky top-0 bg-[var(--surface-canvas)]/92 backdrop-blur-md"
        style={{ zIndex: "var(--z-sticky)" }}
      >
        <div className="mx-auto flex h-14 max-w-[940px] items-center justify-between px-5 sm:px-8">
          <div className="flex items-center gap-2.5">
            <a
              href="/"
              onClick={(e) => {
                if (route.kind !== "home") {
                  e.preventDefault();
                  goHome();
                }
              }}
              className="flex items-center gap-2.5 text-[var(--ink-primary)] no-underline"
            >
              <TurbostartMark className="h-[18px] w-[18px]" />
              <span className="font-mono text-[14px] font-medium tracking-[-0.02em]">
                turbostart
              </span>
            </a>
            {canary && <span className="badge-micro uppercase tracking-[0.04em]">canary</span>}
          </div>

          <div className="flex items-center gap-3 sm:gap-4">
            {route.kind === "home" && (
              <nav aria-label="Primary" className="hidden items-center gap-5 text-[13.5px] sm:flex">
                <a
                  href="#pricing"
                  className="text-[var(--ink-secondary)] transition-[color] duration-150 hover:text-[var(--ink-primary)]"
                >
                  Pricing
                </a>
                <a
                  href={GITHUB_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="text-[var(--ink-secondary)] transition-[color] duration-150 hover:text-[var(--ink-primary)]"
                >
                  GitHub
                </a>
              </nav>
            )}

            {route.kind !== "dashboard" && (
              <a
                href={account ? "/dashboard" : "/login"}
                onClick={(e) => {
                  e.preventDefault();
                  if (account) goDashboard();
                  else goLogin();
                }}
                className="btn-secondary inline-flex h-8 items-center px-3 text-[13px] no-underline"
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
                  className="h-[16px] w-[16px]"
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
                  className="h-[16px] w-[16px]"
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

      <main id="main-content" className="mx-auto w-full max-w-[940px] flex-1 px-5 sm:px-8">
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

            <section className="pt-14 pb-10 sm:pt-20 sm:pb-14">
              <div className="max-w-[580px]">
                <h1 className="text-[36px] leading-[1.08] font-semibold tracking-[-0.03em] text-[var(--ink-primary)] sm:text-[48px]">
                  T3 Code, hosted for you.
                </h1>

                <p className="mt-4 max-w-[50ch] text-[16px] leading-[1.55] text-[var(--ink-secondary)] sm:text-[17px]">
                  We run your private T3 Code server in the cloud. Scan one QR code in the official
                  app, sign in with your own AI accounts, and go.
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
                  className="mt-8"
                  noValidate
                >
                  <div className="mt-2 flex flex-col gap-2.5 sm:flex-row sm:items-end">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <label
                          htmlFor="hero-handle"
                          className="block text-[13px] font-medium text-[var(--ink-secondary)]"
                        >
                          Your address
                        </label>
                        <span className="hidden items-center gap-1.5 text-[12px] text-[var(--ink-muted)] sm:pointer-fine:inline-flex">
                          <kbd className="kbd">/</kbd>
                          <span>to edit</span>
                        </span>
                      </div>

                      <label
                        htmlFor="hero-handle"
                        data-invalid={showHandleError ? "true" : undefined}
                        className="input-shell mt-1.5 flex h-11 cursor-text items-center bg-[var(--surface-elevated)] px-3.5"
                      >
                        <span className="select-none font-mono text-[14px] text-[var(--ink-muted)]">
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
                          className="min-w-0 flex-1 bg-transparent font-mono text-base font-medium text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 pointer-fine:text-[14px]"
                        />
                        <span className="select-none font-mono text-[14px] text-[var(--ink-muted)]">
                          .turbostart.dev
                        </span>
                      </label>
                    </div>

                    <button
                      ref={heroSubmitRef}
                      type="submit"
                      title="Start hosting (G)"
                      className="btn-primary h-11 cursor-pointer whitespace-nowrap px-5 text-[14px]"
                    >
                      Start hosting
                    </button>
                  </div>

                  <div className="mt-2.5 flex min-h-[22px] flex-wrap items-center justify-between gap-3 text-[13px]">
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
                          $9/month. Cancel anytime.
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-3.5 text-[var(--ink-muted)]">
                      <span>Official app:</span>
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
                  </div>
                </form>
              </div>

              <div className="mt-10 sm:mt-12">
                <ServerPreview handle={previewHandle} shortcutsEnabled={!modalState.open} />
              </div>
            </section>

            <section className="hairline-t py-12 sm:py-16">
              <div className="grid gap-8 sm:grid-cols-2 sm:gap-12">
                <div>
                  <h2 className="text-[16px] font-semibold tracking-[-0.01em] text-[var(--ink-primary)]">
                    The real T3 Code.
                  </h2>
                  <p className="mt-2 max-w-[44ch] text-[15px] leading-[1.55] text-[var(--ink-secondary)]">
                    We host the official open-source server and connect to the real mobile and
                    desktop apps. Run updates whenever you want.
                  </p>
                </div>

                <div>
                  <h2 className="text-[16px] font-semibold tracking-[-0.01em] text-[var(--ink-primary)]">
                    Private and open source.
                  </h2>
                  <p className="mt-2 max-w-[44ch] text-[15px] leading-[1.55] text-[var(--ink-secondary)]">
                    Your server runs on its own isolated disk. We monitor uptime only, never your
                    prompts, code, or logins. Audit the whole stack on{" "}
                    <a href={GITHUB_URL} target="_blank" rel="noreferrer" className="text-link">
                      GitHub
                    </a>
                    .
                  </p>
                </div>
              </div>
            </section>

            <section id="pricing" className="hairline-t py-12 sm:py-16">
              <div className="max-w-[540px]">
                <h2 className="text-[28px] leading-[1.18] font-semibold tracking-[-0.025em] text-[var(--ink-primary)] sm:text-[32px]">
                  Simple pricing.
                </h2>
                <p className="mt-2 text-[15px] leading-[1.55] text-[var(--ink-secondary)]">
                  One price per server, no token markup. Start solo or spin up teams with isolated
                  servers per team whenever you need them.
                </p>
              </div>

              <div className="surface-card mt-8 grid overflow-hidden md:grid-cols-[0.95fr_1.05fr]">
                <div className="p-6 sm:p-8">
                  <div className="flex items-baseline gap-1.5">
                    <span className="text-[40px] leading-none font-semibold tracking-[-0.03em] tabular-nums text-[var(--ink-primary)]">
                      $9
                    </span>
                    <span className="text-[14px] text-[var(--ink-muted)]">/mo per server</span>
                  </div>

                  <p className="mt-3 max-w-[34ch] text-[14px] leading-[1.55] text-[var(--ink-secondary)]">
                    Cancel anytime. Add extra servers or create separate teams under the same
                    account with no plan upgrade.
                  </p>

                  <button
                    type="button"
                    onClick={() => setModalState({ open: true, instant: false })}
                    className="btn-primary mt-6 h-10 w-full cursor-pointer px-4 text-[14px] sm:w-auto sm:px-5"
                  >
                    Reserve {previewHandle}.turbostart.dev
                  </button>
                </div>

                <ul className="hairline-t flex flex-col justify-center space-y-2.5 bg-[var(--surface-recessed)]/35 p-6 text-[14px] text-[var(--ink-secondary)] sm:p-8 md:border-t-0 md:border-l md:border-[var(--border-subtle)]">
                  <li>
                    Your own{" "}
                    <span className="font-mono text-[13px] text-[var(--ink-primary)]">
                      {previewHandle}.turbostart.dev
                    </span>{" "}
                    address
                  </li>
                  <li>Official T3&nbsp;Code iOS, Android, and desktop apps</li>
                  <li>Spin up teams anytime with isolated VMs per team</li>
                  <li>Persistent disk with 300 ms rollback</li>
                  <li>One-click restart and self-managed updates</li>
                </ul>
              </div>

              <p className="mt-6 text-[13px] text-[var(--ink-muted)]">
                Hosted T3&nbsp;Code today. OpenCode and more headless agent tools next.
              </p>
            </section>
          </>
        )}
      </main>

      <footer
        className="hairline-t mt-6"
        style={{ paddingBottom: "max(2rem, env(safe-area-inset-bottom))" }}
      >
        <div className="mx-auto max-w-[940px] px-5 pt-8 sm:px-8">
          <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
            <div className="flex flex-wrap items-center gap-2.5 text-[13px] text-[var(--ink-secondary)]">
              <TurbostartMark className="h-4 w-4" />
              <span className="font-mono font-medium text-[var(--ink-primary)]">turbostart</span>
              <span className="text-[var(--ink-muted)]">by Clutchd, LLC</span>
              <span aria-hidden="true" className="text-[var(--border-strong)]">
                ·
              </span>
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
                  ? "All systems online"
                  : edgeStatus === "offline"
                    ? "Status unavailable"
                    : "Checking status…"}
              </span>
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

          <p className="mt-5 max-w-[65ch] text-[12px] leading-[1.55] text-[var(--ink-muted)]">
            Unofficial hosting notice: turbostart is an independent managed hosting service by
            Clutchd, LLC for the MIT-licensed T3 Code project. It is not affiliated with, endorsed
            by, or maintained by T3 Tools, Inc.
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
