import { validateHandle } from "@turbostart/core";
import { useCallback, useEffect, useState } from "react";
import {
  type DashboardPayload,
  type DashboardServerAction,
  type ServerMetrics,
  type ServerUsagePoint,
  createTeam,
  createTeamServer,
  fetchDashboard,
  logoutAccount,
  openBillingPortal,
  runServerAction,
  spinDownServer,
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

interface InvitePanelState {
  readonly recipientEmail: string;
  readonly emailed: boolean;
  readonly shareText: string;
}

interface ProvisionedInviteBanner {
  readonly handle: string;
  readonly assigneeEmail: string;
  readonly onboardingId: string;
  readonly accessToken: string;
  readonly emailed: boolean;
  readonly shareText: string;
  readonly prorationDetail?: string;
}

function UsageChart24h({ series }: { readonly series: ReadonlyArray<ServerUsagePoint> }) {
  if (series.length === 0) return null;
  const maxCpu = Math.max(1, ...series.map((p) => p.cpuSeconds));
  const totalCpu24h = series.reduce((acc, p) => acc + p.cpuSeconds, 0);
  const totalUsd24h = series.reduce((acc, p) => acc + p.estUsd, 0);
  const width = 480;
  const height = 56;
  const gap = 3;
  const barWidth = Math.max(4, (width - gap * (series.length - 1)) / series.length);

  return (
    <div className="hairline-t col-span-2 pt-3 sm:col-span-4">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] tabular-nums text-[var(--ink-muted)]">
        <span>Last 24h hourly CPU activity</span>
        <span>
          {totalCpu24h.toFixed(1)} CPU-s · ${totalUsd24h.toFixed(3)} est.
        </span>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-[56px] w-full overflow-visible"
        role="img"
        aria-label="24-hour hourly CPU usage chart"
      >
        {series.map((point, idx) => {
          const ratio = point.cpuSeconds / maxCpu;
          const barHeight = point.cpuSeconds > 0 ? Math.max(4, ratio * (height - 4)) : 2;
          const x = idx * (barWidth + gap);
          const y = height - barHeight;
          const labelTime = point.start
            ? new Date(point.start).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
            : `Hour ${idx + 1}`;
          return (
            <rect
              key={point.start || idx}
              x={x}
              y={y}
              width={barWidth}
              height={barHeight}
              rx={2}
              fill={point.cpuSeconds > 0 ? "var(--signal)" : "var(--border-subtle)"}
              fillOpacity={point.cpuSeconds > 0 ? 0.85 : 0.65}
            >
              <title>
                {`${labelTime}: ${point.cpuSeconds} CPU-s, ${point.ramGbHours} GB-hr RAM ($${point.estUsd.toFixed(4)})`}
              </title>
            </rect>
          );
        })}
      </svg>
    </div>
  );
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
  const [newAssigneeEmail, setNewAssigneeEmail] = useState("");
  const [newPromo, setNewPromo] = useState("");
  const [serverCreateBusy, setServerCreateBusy] = useState(false);
  const [serverCreateError, setServerCreateError] = useState<string | null>(null);
  const [provisionedInvite, setProvisionedInvite] = useState<ProvisionedInviteBanner | null>(null);

  // Per-server interactive state
  const [busyMap, setBusyMap] = useState<
    Record<string, DashboardServerAction | "delete" | undefined>
  >({});
  const [noticeMap, setNoticeMap] = useState<
    Record<string, { readonly ok: boolean; readonly text: string } | undefined>
  >({});
  const [pairingMap, setPairingMap] = useState<Record<string, PairingPanelState | undefined>>({});
  const [inviteMap, setInviteMap] = useState<Record<string, InvitePanelState | undefined>>({});
  const [inviteDraftMap, setInviteDraftMap] = useState<Record<string, string | undefined>>({});
  const [inviteFormOpen, setInviteFormOpen] = useState<Record<string, boolean | undefined>>({});
  const [confirmDeleteHandle, setConfirmDeleteHandle] = useState<string | null>(null);
  const [metricsMap, setMetricsMap] = useState<Record<string, ServerMetrics | undefined>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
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
    if (!copiedKey) return;
    const t = window.setTimeout(() => setCopiedKey(null), 1500);
    return () => window.clearTimeout(t);
  }, [copiedKey]);

  function copyText(key: string, text: string) {
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text);
    }
    setCopiedKey(key);
  }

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
        assigneeEmail: newAssigneeEmail.trim() || undefined,
        promoCode: newPromo.trim() || undefined,
      });
      if (res.mode === "checkout") {
        window.location.assign(res.checkoutUrl);
        return;
      }
      setNewHandle("");
      setNewAssigneeEmail("");
      setNewPromo("");
      setShowNewServer(false);

      if (res.assigneeEmail && data && res.assigneeEmail !== data.account.email && res.shareText) {
        setProvisionedInvite({
          handle: check.handle,
          assigneeEmail: res.assigneeEmail,
          onboardingId: res.onboardingId,
          accessToken: res.accessToken,
          emailed: Boolean(res.inviteEmailQueued),
          shareText: res.shareText,
          prorationDetail: res.proration?.detail,
        });
        await reload();
        return;
      }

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
    options?: { readonly openWebAfterPair?: boolean; readonly recipientEmail?: string },
  ) {
    if (busyMap[handle]) return;
    setBusyMap((prev) => ({ ...prev, [handle]: action }));
    setNoticeMap((prev) => ({ ...prev, [handle]: undefined }));
    try {
      const result = await runServerAction(handle, action, {
        recipientEmail: options?.recipientEmail,
      });
      setNoticeMap((prev) => ({ ...prev, [handle]: { ok: result.ok, text: result.message } }));
      if (result.pairing) {
        setPairingMap((prev) => ({ ...prev, [handle]: result.pairing }));
        if (options?.openWebAfterPair) {
          window.open(result.pairing.pairUrl, "_blank", "noopener,noreferrer");
        }
      }
      if (result.invite) {
        setInviteMap((prev) => ({ ...prev, [handle]: result.invite }));
      }
      if (result.metrics) {
        setMetricsMap((prev) => ({ ...prev, [handle]: result.metrics }));
      }
      if (result.t3Version || result.status) {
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

  async function handleSpinDown(handle: string) {
    if (busyMap[handle]) return;
    setBusyMap((prev) => ({ ...prev, [handle]: "delete" }));
    setNoticeMap((prev) => ({ ...prev, [handle]: undefined }));
    try {
      const result = await spinDownServer(handle);
      setConfirmDeleteHandle(null);
      setBillingNotice(`Spun down ${result.handle}.turbostart.dev. ${result.proration.detail}`);
      await reload();
    } catch (err) {
      setNoticeMap((prev) => ({
        ...prev,
        [handle]: { ok: false, text: err instanceof Error ? err.message : "Spin down failed." },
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
              <div className="grid gap-3 sm:grid-cols-2">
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
                    htmlFor="dash-new-assignee"
                    className="block text-[13px] font-medium text-[var(--ink-primary)]"
                  >
                    Assign to teammate (optional)
                  </label>
                  <input
                    id="dash-new-assignee"
                    type="email"
                    value={newAssigneeEmail}
                    onChange={(e) => setNewAssigneeEmail(e.target.value)}
                    autoComplete="off"
                    placeholder="teammate@company.com"
                    className="field-input mt-1.5 w-full rounded-[10px] bg-[var(--surface-recessed)] px-3 py-2 text-base text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 pointer-fine:text-[14px]"
                  />
                </div>
              </div>

              <div className="mt-3 flex flex-wrap items-end gap-3">
                <div className="min-w-[200px] flex-1">
                  <label
                    htmlFor="dash-new-promo"
                    className="block text-[13px] font-medium text-[var(--ink-primary)]"
                  >
                    {data.checkoutEnabled || activeTeam.hasStripeSubscription
                      ? "Invite code (optional)"
                      : "Invite code"}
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

              <p className="mt-2.5 text-[12px] text-[var(--ink-muted)]">
                {activeTeam.hasStripeSubscription
                  ? "Adds a prorated $9/mo server to this team's Stripe subscription. Spin it down anytime for an automatic prorated credit."
                  : "Leave teammate blank to assign this server to yourself. Teammates receive setup instructions and a direct pairing link."}
              </p>

              {serverCreateError && (
                <p className="mt-2.5 text-[13px]" style={{ color: "var(--danger)" }}>
                  ! {serverCreateError}
                </p>
              )}
            </form>
          )}

          {provisionedInvite && (
            <div className="surface-card mt-5 rounded-[14px] p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="text-[14px] font-medium text-[var(--ink-primary)]">
                    Provisioning {provisionedInvite.handle}.turbostart.dev for{" "}
                    <span className="font-mono">{provisionedInvite.assigneeEmail}</span>
                  </p>
                  <p className="mt-1 text-[13px] text-[var(--ink-secondary)]">
                    {provisionedInvite.emailed
                      ? "We will email them setup instructions as soon as the server boots. You can also copy the handoff message below."
                      : "Copy the onboarding message below and send it to your teammate so they can pair their phone or browser."}
                  </p>
                  {provisionedInvite.prorationDetail && (
                    <p className="mt-1 font-mono text-[12px] text-[var(--ink-muted)]">
                      {provisionedInvite.prorationDetail}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setProvisionedInvite(null)}
                  className="btn-ghost cursor-pointer rounded-[6px] px-2 py-1 text-[12px]"
                >
                  Dismiss
                </button>
              </div>
              <pre className="mt-3 overflow-x-auto whitespace-pre-wrap rounded-[10px] bg-[var(--surface-recessed)] p-3 font-mono text-[12px] text-[var(--ink-secondary)]">
                {provisionedInvite.shareText}
              </pre>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => copyText("provisioned-invite", provisionedInvite.shareText)}
                  className="btn-primary cursor-pointer rounded-[8px] px-3 py-1.5 text-[13px]"
                >
                  {copiedKey === "provisioned-invite" ? "Copied invite" : "Copy invite message"}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    onOpenOnboarding({
                      id: provisionedInvite.onboardingId,
                      token: provisionedInvite.accessToken,
                    })
                  }
                  className="btn-secondary cursor-pointer rounded-[8px] px-3 py-1.5 text-[13px]"
                >
                  View setup status
                </button>
              </div>
            </div>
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
                const inviteResult = inviteMap[server.handle];
                const isInviteOpen = Boolean(inviteFormOpen[server.handle]);
                const metrics = metricsMap[server.handle];
                const isSleeping = server.status === "sleeping";
                const isLive = server.status === "running" || isSleeping;
                const isAssignedTeammate =
                  Boolean(server.ownerEmail) && server.ownerEmail !== data.account.email;
                const isConfirmingDelete = confirmDeleteHandle === server.handle;

                return (
                  <div key={server.id} className="surface-card rounded-[16px] p-[6px]">
                    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <span
                          className="h-2 w-2 rounded-full"
                          style={{
                            backgroundColor:
                              server.status === "running"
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
                          onClick={() => copyText(`url-${server.handle}`, server.publicUrl)}
                          className="btn-ghost cursor-pointer rounded-[6px] px-2 py-0.5 font-mono text-[12px]"
                        >
                          {copiedKey === `url-${server.handle}` ? (
                            <span style={{ color: "var(--signal)" }}>Copied</span>
                          ) : (
                            "Copy"
                          )}
                        </button>
                        {isSleeping && (
                          <span className="rounded-[6px] bg-[var(--surface-recessed)] px-2 py-0.5 font-mono text-[11px] text-[var(--ink-muted)]">
                            suspended
                          </span>
                        )}
                        {isAssignedTeammate && (
                          <span className="rounded-[6px] bg-[var(--surface-recessed)] px-2 py-0.5 font-mono text-[11px] text-[var(--ink-secondary)]">
                            {server.ownerEmail}
                          </span>
                        )}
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

                            <button
                              type="button"
                              disabled={Boolean(busy)}
                              onClick={() =>
                                void handleServerAction(
                                  server.handle,
                                  isSleeping ? "start" : "suspend",
                                )
                              }
                              className="btn-secondary cursor-pointer rounded-[9px] px-3.5 py-2 text-[13px] disabled:opacity-60"
                            >
                              {busy === "start"
                                ? "Starting…"
                                : busy === "suspend"
                                  ? "Suspending…"
                                  : isSleeping
                                    ? "Start"
                                    : "Suspend"}
                            </button>

                            <button
                              type="button"
                              disabled={Boolean(busy)}
                              onClick={() => {
                                setInviteFormOpen((prev) => ({
                                  ...prev,
                                  [server.handle]: !prev[server.handle],
                                }));
                                setInviteDraftMap((prev) =>
                                  prev[server.handle] !== undefined
                                    ? prev
                                    : {
                                        ...prev,
                                        [server.handle]: server.ownerEmail ?? data.account.email,
                                      },
                                );
                              }}
                              className="btn-secondary cursor-pointer rounded-[9px] px-3.5 py-2 text-[13px] disabled:opacity-60"
                            >
                              Invite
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

                            <button
                              type="button"
                              disabled={Boolean(busy)}
                              onClick={() =>
                                setConfirmDeleteHandle(isConfirmingDelete ? null : server.handle)
                              }
                              className="btn-ghost ml-auto cursor-pointer rounded-[8px] px-2.5 py-1.5 text-[13px] disabled:opacity-60"
                              style={{ color: "var(--danger)" }}
                            >
                              Spin down
                            </button>
                          </div>

                          {isConfirmingDelete && (
                            <div className="mt-3.5 flex flex-wrap items-center justify-between gap-3 rounded-[10px] bg-[var(--surface-recessed)] p-3.5">
                              <p className="text-[13px] text-[var(--ink-secondary)]">
                                Permanently delete{" "}
                                <span className="font-mono text-[var(--ink-primary)]">
                                  {server.handle}.turbostart.dev
                                </span>{" "}
                                and its disk? Remaining monthly Stripe time is automatically
                                prorated back as account credit.
                              </p>
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  disabled={Boolean(busy)}
                                  onClick={() => void handleSpinDown(server.handle)}
                                  className="cursor-pointer rounded-[8px] px-3 py-1.5 text-[13px] font-medium text-white disabled:opacity-60"
                                  style={{ backgroundColor: "var(--danger)" }}
                                >
                                  {busy === "delete" ? "Spinning down…" : "Confirm spin down"}
                                </button>
                                <button
                                  type="button"
                                  disabled={Boolean(busy)}
                                  onClick={() => setConfirmDeleteHandle(null)}
                                  className="btn-ghost cursor-pointer rounded-[8px] px-2.5 py-1.5 text-[13px]"
                                >
                                  Cancel
                                </button>
                              </div>
                            </div>
                          )}

                          {isInviteOpen && (
                            <div className="mt-3.5 rounded-[10px] bg-[var(--surface-recessed)] p-4">
                              <form
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  void handleServerAction(server.handle, "invite", {
                                    recipientEmail:
                                      inviteDraftMap[server.handle]?.trim() || server.ownerEmail,
                                  });
                                }}
                                className="flex flex-wrap items-end gap-2.5"
                              >
                                <div className="min-w-[220px] flex-1">
                                  <label
                                    htmlFor={`invite-email-${server.handle}`}
                                    className="block text-[12px] font-medium text-[var(--ink-primary)]"
                                  >
                                    Send teammate onboarding link
                                  </label>
                                  <input
                                    id={`invite-email-${server.handle}`}
                                    type="email"
                                    value={inviteDraftMap[server.handle] ?? ""}
                                    onChange={(e) =>
                                      setInviteDraftMap((prev) => ({
                                        ...prev,
                                        [server.handle]: e.target.value,
                                      }))
                                    }
                                    placeholder="teammate@company.com"
                                    className="field-input mt-1 w-full rounded-[8px] bg-[var(--surface-elevated)] px-3 py-1.5 text-base text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 pointer-fine:text-[13px]"
                                  />
                                </div>
                                <button
                                  type="submit"
                                  disabled={Boolean(busy)}
                                  className="btn-primary h-[36px] cursor-pointer rounded-[8px] px-3.5 text-[13px] disabled:opacity-60"
                                >
                                  {busy === "invite"
                                    ? "Generating…"
                                    : data.emailDeliveryConfigured
                                      ? "Email & copy invite"
                                      : "Generate invite"}
                                </button>
                              </form>

                              {inviteResult && (
                                <div className="mt-3">
                                  <pre className="overflow-x-auto whitespace-pre-wrap rounded-[8px] bg-[var(--surface-elevated)] p-3 font-mono text-[11px] text-[var(--ink-secondary)]">
                                    {inviteResult.shareText}
                                  </pre>
                                  <div className="mt-2 flex items-center gap-2">
                                    <button
                                      type="button"
                                      onClick={() =>
                                        copyText(`invite-${server.handle}`, inviteResult.shareText)
                                      }
                                      className="btn-secondary cursor-pointer rounded-[7px] px-2.5 py-1 text-[12px]"
                                    >
                                      {copiedKey === `invite-${server.handle}`
                                        ? "Copied invite"
                                        : "Copy invite message"}
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>
                          )}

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
                                <>
                                  <div className="hairline-t col-span-2 flex flex-wrap items-center justify-between gap-2 pt-2.5 font-mono text-[11px] tabular-nums text-[var(--ink-secondary)] sm:col-span-4">
                                    <span>
                                      MTD Fly usage: {metrics.usage.cpuSeconds} CPU-s ·{" "}
                                      {metrics.usage.ramGbHours} GB-hr RAM ·{" "}
                                      {metrics.usage.storageGbAvg} GB disk
                                    </span>
                                    <span className="flex items-center gap-2.5 font-medium text-[var(--ink-primary)]">
                                      <span>
                                        COGS ${metrics.usage.estimatedMonthlyUsd.toFixed(2)}
                                      </span>
                                      {typeof metrics.usage.marginPercentAtNineUsd === "number" && (
                                        <span
                                          style={{
                                            color:
                                              metrics.usage.marginPercentAtNineUsd >= 50
                                                ? "var(--signal)"
                                                : "var(--danger)",
                                          }}
                                        >
                                          {metrics.usage.marginPercentAtNineUsd}% margin at $9/mo
                                        </span>
                                      )}
                                    </span>
                                  </div>
                                  {metrics.usage.series24h &&
                                    metrics.usage.series24h.length > 0 && (
                                      <UsageChart24h series={metrics.usage.series24h} />
                                    )}
                                </>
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
