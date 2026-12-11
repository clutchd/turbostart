import { validateHandle } from "@turbostart/core";
import { useCallback, useEffect, useState } from "react";
import {
  type DashboardPayload,
  type DashboardServerAction,
  type ServerMetrics,
  createTeam,
  createTeamServer,
  fetchDashboard,
  logoutAccount,
  openBillingPortal,
  runServerAction,
} from "../api.ts";
import { QrCode } from "./QrCode.tsx";

interface DashboardPageProps {
  readonly onRequireLogin: () => void;
  readonly onSignedOut: () => void;
  readonly onOpenOnboarding: (input: { readonly id: string; readonly token: string }) => void;
}

interface PairingPanelState {
  readonly pairUrl: string;
  readonly mobileAppLink: string;
  readonly expiresAt: string;
}

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

export function DashboardPage({
  onRequireLogin,
  onSignedOut,
  onOpenOnboarding,
}: DashboardPageProps) {
  const [data, setData] = useState<DashboardPayload | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedTeamSlug, setSelectedTeamSlug] = useState<string>("");

  // New team inline form
  const [showNewTeam, setShowNewTeam] = useState(false);
  const [newTeamName, setNewTeamName] = useState("");
  const [teamBusy, setTeamBusy] = useState(false);
  const [teamError, setTeamError] = useState<string | null>(null);

  // New server inline form inside selected team
  const [showNewServer, setShowNewServer] = useState(false);
  const [newHandle, setNewHandle] = useState("");
  const [newPromo, setNewPromo] = useState("");
  const [serverCreateBusy, setServerCreateBusy] = useState(false);
  const [serverCreateError, setServerCreateError] = useState<string | null>(null);

  // Per-server interactive state
  const [busyMap, setBusyMap] = useState<Record<string, DashboardServerAction | undefined>>({});
  const [noticeMap, setNoticeMap] = useState<
    Record<string, { readonly ok: boolean; readonly text: string } | undefined>
  >({});
  const [pairingMap, setPairingMap] = useState<Record<string, PairingPanelState | undefined>>({});
  const [metricsMap, setMetricsMap] = useState<Record<string, ServerMetrics | undefined>>({});
  const [copiedHandle, setCopiedHandle] = useState<string | null>(null);
  const [billingNotice, setBillingNotice] = useState<string | null>(null);
  const [billingBusy, setBillingBusy] = useState(false);

  const reload = useCallback(async () => {
    try {
      const next = await fetchDashboard();
      setData(next);
      setLoadError(null);
      setSelectedTeamSlug((prev) =>
        prev && next.teams.some((t) => t.slug === prev) ? prev : (next.teams[0]?.slug ?? ""),
      );
    } catch (error) {
      if (error instanceof Error && error.message === "UNAUTHENTICATED") {
        onRequireLogin();
        return;
      }
      setLoadError(error instanceof Error ? error.message : "Could not load dashboard.");
    }
  }, [onRequireLogin]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (!copiedHandle) return;
    const t = window.setTimeout(() => setCopiedHandle(null), 1500);
    return () => window.clearTimeout(t);
  }, [copiedHandle]);

  async function handleCreateTeam(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (teamBusy) return;
    const trimmed = newTeamName.trim();
    if (trimmed.length < 2) {
      setTeamError("Enter a team name (at least 2 characters).");
      return;
    }
    setTeamBusy(true);
    setTeamError(null);
    try {
      const created = await createTeam(trimmed);
      setNewTeamName("");
      setShowNewTeam(false);
      await reload();
      setSelectedTeamSlug(created.slug);
    } catch (err) {
      setTeamError(err instanceof Error ? err.message : "Could not create team.");
    } finally {
      setTeamBusy(false);
    }
  }

  async function handleCreateServer(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (serverCreateBusy || !selectedTeamSlug) return;
    const check = validateHandle(newHandle);
    if (!check.ok) {
      setServerCreateError(
        newHandle.trim().length === 0
          ? "Choose a server address."
          : "Use 3 to 32 lowercase letters, numbers, or hyphens.",
      );
      return;
    }
    setServerCreateBusy(true);
    setServerCreateError(null);
    try {
      const res = await createTeamServer(selectedTeamSlug, {
        handle: check.handle,
        promoCode: newPromo.trim() || undefined,
      });
      if (res.mode === "checkout") {
        window.location.assign(res.checkoutUrl);
        return;
      }
      setNewHandle("");
      setNewPromo("");
      setShowNewServer(false);
      onOpenOnboarding({ id: res.onboardingId, token: res.accessToken });
    } catch (err) {
      setServerCreateError(err instanceof Error ? err.message : "Could not start server.");
    } finally {
      setServerCreateBusy(false);
    }
  }

  async function handleServerAction(
    handle: string,
    action: DashboardServerAction,
    options?: { readonly openWebAfterPair?: boolean },
  ) {
    if (busyMap[handle]) return;
    setBusyMap((prev) => ({ ...prev, [handle]: action }));
    setNoticeMap((prev) => ({ ...prev, [handle]: undefined }));
    try {
      const result = await runServerAction(handle, action);
      setNoticeMap((prev) => ({ ...prev, [handle]: { ok: result.ok, text: result.message } }));
      if (result.pairing) {
        setPairingMap((prev) => ({ ...prev, [handle]: result.pairing }));
        if (options?.openWebAfterPair) {
          window.open(result.pairing.pairUrl, "_blank", "noopener,noreferrer");
        }
      }
      if (result.metrics) {
        setMetricsMap((prev) => ({ ...prev, [handle]: result.metrics }));
      }
      if (result.t3Version) {
        await reload();
      }
    } catch (err) {
      setNoticeMap((prev) => ({
        ...prev,
        [handle]: { ok: false, text: err instanceof Error ? err.message : "Action failed." },
      }));
    } finally {
      setBusyMap((prev) => ({ ...prev, [handle]: undefined }));
    }
  }

  async function handleBillingPortal() {
    if (billingBusy || !selectedTeamSlug) return;
    setBillingBusy(true);
    setBillingNotice(null);
    try {
      const url = await openBillingPortal(selectedTeamSlug);
      window.location.assign(url);
    } catch (err) {
      setBillingNotice(err instanceof Error ? err.message : "Could not open billing.");
    } finally {
      setBillingBusy(false);
    }
  }

  async function handleSignOut() {
    await logoutAccount();
    onSignedOut();
  }

  if (!data && !loadError) {
    return (
      <section className="pt-12 pb-16">
        <div className="surface-card flex items-center gap-3 rounded-[14px] p-6">
          <span className="spinner-ring shrink-0" aria-hidden="true" />
          <span className="text-[14px] text-[var(--ink-secondary)]">Loading your dashboard…</span>
        </div>
      </section>
    );
  }

  if (loadError || !data) {
    return (
      <section className="pt-12 pb-16">
        <div className="surface-card rounded-[14px] p-6">
          <h1 className="text-[20px] font-semibold text-[var(--ink-primary)]">
            Could not load dashboard.
          </h1>
          <p className="mt-2 text-[14px] text-[var(--ink-secondary)]">{loadError}</p>
        </div>
      </section>
    );
  }

  const activeTeam = data.teams.find((t) => t.slug === selectedTeamSlug) ?? data.teams[0] ?? null;

  return (
    <section className="pt-10 pb-16 sm:pt-12">
      {/* Top account + team switcher bar */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label="Teams"
            className="inline-flex flex-wrap items-center gap-1 rounded-[10px] bg-[var(--surface-recessed)] p-[3px]"
          >
            {data.teams.map((team) => {
              const selected = activeTeam?.slug === team.slug;
              return (
                <button
                  key={team.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => {
                    setSelectedTeamSlug(team.slug);
                    setBillingNotice(null);
                  }}
                  className={`cursor-pointer rounded-[7px] px-3 py-1.5 text-[13px] font-medium ${
                    selected
                      ? "tab-active"
                      : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  {team.name}
                  <span className="ml-1.5 font-mono text-[11px] tabular-nums opacity-65">
                    {team.servers.length}
                  </span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => {
              setShowNewTeam((v) => !v);
              setTeamError(null);
            }}
            className="btn-secondary cursor-pointer rounded-[8px] px-3 py-1.5 text-[13px]"
          >
            + New team
          </button>
        </div>

        <div className="flex items-center gap-2.5">
          <span className="hidden font-mono text-[12px] text-[var(--ink-muted)] sm:inline">
            {data.account.email}
          </span>
          <button
            type="button"
            disabled={billingBusy}
            onClick={() => void handleBillingPortal()}
            className="btn-secondary cursor-pointer rounded-[8px] px-3 py-1.5 text-[13px] disabled:opacity-60"
          >
            {billingBusy ? "Opening…" : "Billing"}
          </button>
          <button
            type="button"
            onClick={() => void handleSignOut()}
            className="btn-ghost cursor-pointer rounded-[8px] px-2.5 py-1.5 text-[13px]"
          >
            Sign out
          </button>
        </div>
      </div>

      {billingNotice && (
        <p
          role="status"
          className="mt-4 rounded-[10px] bg-[var(--surface-recessed)] px-4 py-2.5 text-[13px] text-[var(--ink-secondary)]"
        >
          {billingNotice}
        </p>
      )}

      {showNewTeam && (
        <form
          onSubmit={(e) => void handleCreateTeam(e)}
          className="surface-card mt-5 rounded-[14px] p-5"
          noValidate
        >
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-[220px] flex-1">
              <label
                htmlFor="new-team-name"
                className="block text-[13px] font-medium text-[var(--ink-primary)]"
              >
                New team name
              </label>
              <input
                id="new-team-name"
                type="text"
                value={newTeamName}
                onChange={(e) => {
                  setNewTeamName(e.target.value);
                  if (teamError) setTeamError(null);
                }}
                placeholder="City Mechanical"
                className="field-input mt-1.5 w-full rounded-[10px] bg-[var(--surface-recessed)] px-3 py-2 text-base text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 pointer-fine:text-[14px]"
              />
            </div>
            <button
              type="submit"
              disabled={teamBusy}
              className="btn-primary h-[40px] cursor-pointer rounded-[10px] px-4 text-[14px] disabled:opacity-60"
            >
              {teamBusy ? "Creating…" : "Create team"}
            </button>
            <button
              type="button"
              onClick={() => setShowNewTeam(false)}
              className="btn-ghost h-[40px] cursor-pointer rounded-[8px] px-3 text-[13px]"
            >
              Cancel
            </button>
          </div>
          <p className="mt-2 text-[12px] text-[var(--ink-muted)]">
            Every team isolates its own servers, members, and billing.
          </p>
          {teamError && (
            <p className="mt-2 text-[13px]" style={{ color: "var(--danger)" }}>
              ! {teamError}
            </p>
          )}
        </form>
      )}

      {/* Selected team header + New server button */}
      {activeTeam && (
        <div className="mt-8">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h1 className="text-[24px] leading-[1.2] font-semibold tracking-[-0.02em] text-[var(--ink-primary)]">
                {activeTeam.name}
              </h1>
              <p className="mt-1 text-[14px] text-[var(--ink-secondary)]">
                {activeTeam.servers.length === 0
                  ? "No servers in this team yet."
                  : `${activeTeam.servers.length} isolated T3\u00A0Code ${activeTeam.servers.length === 1 ? "server" : "servers"} · $9/mo per server`}
              </p>
            </div>

            <button
              type="button"
              onClick={() => {
                setShowNewServer((v) => !v);
                setServerCreateError(null);
              }}
              className="btn-primary cursor-pointer rounded-[10px] px-4 py-2 text-[14px]"
            >
              + New server
            </button>
          </div>

          {showNewServer && (
            <form
              onSubmit={(e) => void handleCreateServer(e)}
              className="surface-card mt-5 rounded-[14px] p-5"
              noValidate
            >
              <div className="grid gap-3 sm:grid-cols-[1.4fr_1fr_auto] sm:items-end">
                <div>
                  <label
                    htmlFor="dash-new-handle"
                    className="block text-[13px] font-medium text-[var(--ink-primary)]"
                  >
                    Server address
                  </label>
                  <label
                    htmlFor="dash-new-handle"
                    className="input-shell mt-1.5 flex cursor-text items-center rounded-[10px] bg-[var(--surface-recessed)] px-3"
                  >
                    <span className="select-none font-mono text-[13px] text-[var(--ink-muted)]">
                      https://
                    </span>
                    <input
                      id="dash-new-handle"
                      type="text"
                      value={newHandle}
                      onChange={(e) => {
                        setNewHandle(e.target.value);
                        if (serverCreateError) setServerCreateError(null);
                      }}
                      spellCheck={false}
                      autoComplete="off"
                      placeholder="ops-box"
                      className="min-w-0 flex-1 bg-transparent py-2 font-mono text-base font-medium text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 pointer-fine:text-[14px]"
                    />
                    <span className="select-none font-mono text-[13px] text-[var(--ink-muted)]">
                      .turbostart.dev
                    </span>
                  </label>
                </div>

                <div>
                  <label
                    htmlFor="dash-new-promo"
                    className="block text-[13px] font-medium text-[var(--ink-primary)]"
                  >
                    {data.checkoutEnabled ? "Invite code (optional)" : "Invite code"}
                  </label>
                  <input
                    id="dash-new-promo"
                    type="text"
                    value={newPromo}
                    onChange={(e) => setNewPromo(e.target.value.toUpperCase())}
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="CLUTCHD-FOUNDER"
                    className="field-input mt-1.5 w-full rounded-[10px] bg-[var(--surface-recessed)] px-3 py-2 font-mono text-base text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 pointer-fine:text-[14px]"
                  />
                </div>

                <button
                  type="submit"
                  disabled={serverCreateBusy}
                  className="btn-primary h-[42px] cursor-pointer rounded-[10px] px-4 text-[14px] disabled:opacity-60"
                >
                  {serverCreateBusy ? "Starting…" : "Spin up"}
                </button>
              </div>
              {serverCreateError && (
                <p className="mt-2.5 text-[13px]" style={{ color: "var(--danger)" }}>
                  ! {serverCreateError}
                </p>
              )}
            </form>
          )}

          {/* Servers list */}
          <div className="mt-6 space-y-4">
            {activeTeam.servers.length === 0 ? (
              <div className="surface-card rounded-[14px] p-8 text-center">
                <p className="text-[15px] font-medium text-[var(--ink-primary)]">
                  Ready for your first server in {activeTeam.name}.
                </p>
                <p className="mt-1.5 text-[14px] text-[var(--ink-secondary)]">
                  Click + New server above to spin up an isolated T3&nbsp;Code box in seconds.
                </p>
              </div>
            ) : (
              activeTeam.servers.map((server) => {
                const busy = busyMap[server.handle];
                const notice = noticeMap[server.handle];
                const pairing = pairingMap[server.handle];
                const metrics = metricsMap[server.handle];
                const isLive = server.status === "running" || server.status === "sleeping";

                return (
                  <div key={server.id} className="surface-card rounded-[16px] p-[6px]">
                    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <span
                          className="h-2 w-2 rounded-full"
                          style={{
                            backgroundColor: isLive
                              ? "var(--signal)"
                              : server.status === "error"
                                ? "var(--danger)"
                                : "var(--ink-muted)",
                          }}
                        />
                        <span className="font-mono text-[13px] font-medium text-[var(--ink-primary)]">
                          {server.publicUrl}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            if (navigator.clipboard?.writeText) {
                              void navigator.clipboard.writeText(server.publicUrl);
                            }
                            setCopiedHandle(server.handle);
                          }}
                          className="btn-ghost cursor-pointer rounded-[6px] px-2 py-0.5 font-mono text-[12px]"
                        >
                          {copiedHandle === server.handle ? (
                            <span style={{ color: "var(--signal)" }}>Copied</span>
                          ) : (
                            "Copy"
                          )}
                        </button>
                      </div>

                      <div className="flex items-center gap-3 font-mono text-[12px] text-[var(--ink-muted)]">
                        {server.t3Version && <span>{server.t3Version}</span>}
                        {server.baselineCheckpointId && (
                          <span>baseline: {server.baselineCheckpointId}</span>
                        )}
                      </div>
                    </div>

                    <div className="rounded-[10px] bg-[var(--surface-elevated)] p-5">
                      {!isLive && server.onboardingId && server.onboardingToken ? (
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <span className="text-[14px] text-[var(--ink-secondary)]">
                            {server.status === "error"
                              ? "Setup ran into an error."
                              : "Server is still provisioning."}
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              onOpenOnboarding({
                                id: server.onboardingId!,
                                token: server.onboardingToken!,
                              })
                            }
                            className="btn-primary cursor-pointer rounded-[8px] px-3.5 py-2 text-[13px]"
                          >
                            View setup status
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="flex flex-wrap items-center gap-2.5">
                            <button
                              type="button"
                              disabled={Boolean(busy)}
                              onClick={() =>
                                void handleServerAction(server.handle, "pair", {
                                  openWebAfterPair: true,
                                })
                              }
                              className="btn-primary cursor-pointer rounded-[9px] px-3.5 py-2 text-[13px] disabled:opacity-60"
                            >
                              {busy === "pair" ? "Opening…" : "Open web app"}
                            </button>

                            <button
                              type="button"
                              disabled={Boolean(busy)}
                              onClick={() => {
                                if (pairing) {
                                  setPairingMap((prev) => ({
                                    ...prev,
                                    [server.handle]: undefined,
                                  }));
                                } else {
                                  void handleServerAction(server.handle, "pair");
                                }
                              }}
                              className="btn-secondary cursor-pointer rounded-[9px] px-3.5 py-2 text-[13px] disabled:opacity-60"
                            >
                              {pairing ? "Hide QR" : "Phone QR"}
                            </button>

                            <button
                              type="button"
                              disabled={Boolean(busy)}
                              onClick={() => void handleServerAction(server.handle, "metrics")}
                              className="btn-secondary cursor-pointer rounded-[9px] px-3.5 py-2 text-[13px] disabled:opacity-60"
                            >
                              {busy === "metrics" ? "Checking…" : "Metrics"}
                            </button>

                            <span
                              aria-hidden="true"
                              className="mx-0.5 hidden h-4 w-[1px] bg-[var(--border-subtle)] sm:inline-block"
                            />

                            {(
                              [
                                { id: "health", label: "Health" },
                                { id: "restart", label: "Restart T3" },
                                { id: "update", label: "Update T3" },
                                { id: "rollback", label: "Rewind" },
                              ] as const
                            ).map((btn) => (
                              <button
                                key={btn.id}
                                type="button"
                                disabled={Boolean(busy)}
                                onClick={() => void handleServerAction(server.handle, btn.id)}
                                className="btn-ghost cursor-pointer rounded-[8px] px-2.5 py-1.5 text-[13px] disabled:opacity-60"
                              >
                                {busy === btn.id ? "Working…" : btn.label}
                              </button>
                            ))}
                          </div>

                          {notice && (
                            <p
                              role="status"
                              className="mt-3.5 font-mono text-[12px] tabular-nums"
                              style={{ color: notice.ok ? "var(--signal)" : "var(--danger)" }}
                            >
                              {notice.text}
                            </p>
                          )}

                          {metrics && (
                            <div className="mt-4 grid grid-cols-2 gap-2.5 rounded-[10px] bg-[var(--surface-recessed)] p-3.5 text-[12px] sm:grid-cols-4">
                              <div>
                                <div className="text-[var(--ink-muted)]">CPU / Load</div>
                                <div className="mt-0.5 font-mono font-medium tabular-nums text-[var(--ink-primary)]">
                                  {metrics.cpus} vCPU · {metrics.loadAvg.split(" ")[0] ?? "0"}
                                </div>
                              </div>
                              <div>
                                <div className="text-[var(--ink-muted)]">Memory (T3 RSS)</div>
                                <div className="mt-0.5 font-mono font-medium tabular-nums text-[var(--ink-primary)]">
                                  {metrics.memUsedMb}/{metrics.memTotalMb} MB ({metrics.t3RssMb} MB)
                                </div>
                              </div>
                              <div>
                                <div className="text-[var(--ink-muted)]">Disk</div>
                                <div className="mt-0.5 font-mono font-medium tabular-nums text-[var(--ink-primary)]">
                                  {metrics.diskUsed} / {metrics.diskTotal} (
                                  {metrics.diskUsedPercent})
                                </div>
                              </div>
                              <div>
                                <div className="text-[var(--ink-muted)]">Uptime / State</div>
                                <div className="mt-0.5 font-mono font-medium tabular-nums text-[var(--ink-primary)]">
                                  {formatUptime(metrics.uptimeSeconds)}
                                  {metrics.spriteStatus ? ` · ${metrics.spriteStatus}` : ""}
                                </div>
                              </div>
                              {metrics.usage && (
                                <div className="hairline-t col-span-2 flex flex-wrap items-center justify-between gap-2 pt-2.5 font-mono text-[11px] tabular-nums text-[var(--ink-secondary)] sm:col-span-4">
                                  <span>
                                    Month-to-date Fly usage: {metrics.usage.cpuSeconds} CPU-s ·{" "}
                                    {metrics.usage.ramGbHours} GB-hr RAM ·{" "}
                                    {metrics.usage.storageGbAvg} GB disk
                                  </span>
                                  <span className="font-medium text-[var(--ink-primary)]">
                                    Est. ${metrics.usage.estimatedMonthlyUsd.toFixed(2)}
                                  </span>
                                </div>
                              )}
                            </div>
                          )}

                          {pairing && (
                            <div className="mt-4 flex flex-col gap-5 rounded-[10px] bg-[var(--surface-recessed)] p-4 sm:flex-row sm:items-center">
                              <QrCode value={pairing.pairUrl} size={148} />
                              <div className="min-w-0 flex-1 space-y-2.5">
                                <p className="text-[14px] font-medium text-[var(--ink-primary)]">
                                  Scan with the official T3&nbsp;Code app
                                </p>
                                <p className="text-[13px] text-[var(--ink-secondary)]">
                                  One-time link valid for 30 minutes. Pairs this device directly
                                  with your server.
                                </p>
                                <div className="flex flex-wrap gap-2">
                                  <a
                                    href={pairing.mobileAppLink}
                                    className="btn-primary inline-flex items-center rounded-[8px] px-3 py-1.5 text-[13px] no-underline"
                                  >
                                    Open mobile app
                                  </a>
                                  <a
                                    href={pairing.pairUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="btn-secondary inline-flex items-center rounded-[8px] px-3 py-1.5 text-[13px] no-underline"
                                  >
                                    Open web app
                                  </a>
                                </div>
                              </div>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </section>
  );
}
