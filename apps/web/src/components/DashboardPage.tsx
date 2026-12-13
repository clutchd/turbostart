import {
  MACHINE_TIER_SPECS,
  type MachineTier,
  monthlyPriceUsd,
  slugFromLabel,
  validateHandle,
} from "@turbostart/core";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type DashboardMember,
  type DashboardPayload,
  type DashboardServer,
  type DashboardServerAction,
  type PairingLink,
  type ServerMetrics,
  type ServerUsagePoint,
  addTeamMember,
  completeCheckout,
  createTeam,
  createTeamServer,
  deleteTeam,
  fetchDashboard,
  logoutAccount,
  openBillingPortal,
  readCachedDashboard,
  removeTeamMember,
  runServerAction,
  spinDownServer,
  updateTeamMemberRole,
  updateTeamSettings,
  writeCachedDashboard,
} from "../api.ts";
import { isEditableTarget } from "../keyboard.ts";
import {
  ActivityIcon,
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  CopyIcon,
  CreditCardIcon,
  DotsIcon,
  DownloadIcon,
  HeartPulseIcon,
  GlobeIcon,
  LogOutIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  QrIcon,
  RefreshIcon,
  RewindIcon,
  SendIcon,
  ServerIcon,
  TrashIcon,
  UsersIcon,
} from "./Icons.tsx";
import { MachinePicker } from "./MachinePicker.tsx";
import { PairingPanel } from "./PairingPanel.tsx";

interface DashboardPageProps {
  readonly onRequireLogin: () => void;
  readonly onSignedOut: () => void;
  readonly onOpenOnboarding: (input: { readonly id: string; readonly token: string }) => void;
}

interface InvitePanelState {
  readonly recipientEmail: string;
  readonly emailed: boolean;
  readonly messageId?: string;
  readonly emailError?: string;
  readonly transferred?: boolean;
  readonly connectUrl?: string;
  readonly shareText: string;
}

interface ProvisionedHandoff {
  readonly count: number;
  readonly handle: string;
  readonly assigneeEmail: string;
  readonly onboardingId: string;
  readonly accessToken: string;
  readonly emailed: boolean;
  readonly shareText: string;
  readonly prorationDetail?: string;
}

interface ServerDraftRow {
  readonly id: string;
  readonly handle: string;
  readonly handleEdited: boolean;
  readonly assigneeEmail: string;
}

const NO_AUTOFILL = {
  autoComplete: "off",
  "data-lpignore": "true",
  "data-1p-ignore": "",
  "data-bwignore": "true",
} as const;

function makeDraftRow(email = ""): ServerDraftRow {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    handle: email ? suggestHandleFromEmail(email) : "",
    handleEdited: false,
    assigneeEmail: email,
  };
}

type ServerDrawerMode = "qr" | "send" | "metrics";

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

function suggestHandleFromEmail(email: string): string {
  const local = email.split("@")[0] ?? "";
  const cleaned = slugFromLabel(local).slice(0, 24);
  return validateHandle(cleaned).ok ? cleaned : "";
}

function serverStatusMeta(status: string): { readonly label: string; readonly color: string } {
  if (status === "running") return { label: "Running", color: "var(--signal)" };
  if (status === "sleeping") return { label: "Sleeping", color: "var(--ink-muted)" };
  if (status === "error") return { label: "Error", color: "var(--danger)" };
  return { label: "Provisioning", color: "var(--warning-fg)" };
}

function MemberRoleBadge({ role }: { readonly role: DashboardMember["role"] }) {
  const tone = role === "owner" ? "badge-success" : role === "admin" ? "badge-info" : "";
  return <span className={`badge capitalize ${tone}`}>{role}</span>;
}

function ActivityBars24h({ series }: { readonly series: ReadonlyArray<ServerUsagePoint> }) {
  if (series.length === 0) return null;
  const maxCpu = Math.max(1, ...series.map((p) => p.cpuSeconds));
  const totalCpu = series.reduce((acc, p) => acc + p.cpuSeconds, 0);
  const width = 480;
  const height = 40;
  const gap = 3;
  const barWidth = Math.max(4, (width - gap * (series.length - 1)) / series.length);

  return (
    <div className="col-span-2 pt-2 sm:col-span-4">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="tui-label">CPU activity · 24h</span>
        <span className="font-mono text-[11px] tabular-nums text-[var(--ink-muted)]">
          {totalCpu.toFixed(1)} CPU-s
        </span>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        className="mt-3 block h-16 w-full shrink-0 overflow-visible"
        role="img"
        aria-label="24-hour compute activity"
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
              rx={1.4}
              fill={point.cpuSeconds > 0 ? "var(--accent)" : "var(--border-subtle)"}
              fillOpacity={point.cpuSeconds > 0 ? 0.55 + ratio * 0.4 : 0.7}
            >
              <title>{`${labelTime}: ${point.cpuSeconds} CPU-s`}</title>
            </rect>
          );
        })}
      </svg>
      <div className="mt-2 flex justify-between font-mono text-[11px] text-[var(--ink-muted)]">
        <span>24h ago</span>
        <span>12h ago</span>
        <span>Now</span>
      </div>
    </div>
  );
}

function showDialog(dialog: HTMLDialogElement | null) {
  if (!dialog) return;
  dialog.showModal();
  dialog.querySelector("input")?.focus({ preventScroll: true });
  return () => dialog.close();
}

export function DashboardPage({
  onRequireLogin,
  onSignedOut,
  onOpenOnboarding,
}: DashboardPageProps) {
  // Confirm the current account before acting on an invite or checkout return.
  const [data, setData] = useState<DashboardPayload | null>(() =>
    window.location.search ? null : readCachedDashboard(),
  );
  const [showColdLoading, setShowColdLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedTeamSlug, setSelectedTeamSlug] = useState(data?.teams[0]?.slug ?? "");
  const [activeTab, setActiveTab] = useState<"servers" | "team">("servers");
  const [banner, setBanner] = useState<{ readonly ok: boolean; readonly text: string } | null>(
    null,
  );
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [billingBusy, setBillingBusy] = useState(false);

  // Modals
  const [newTeamOpen, setNewTeamOpen] = useState(false);
  const [newTeamName, setNewTeamName] = useState("");
  const [newTeamSelfServe, setNewTeamSelfServe] = useState(true);
  const [teamBusy, setTeamBusy] = useState(false);
  const [teamError, setTeamError] = useState<string | null>(null);

  const [newServerOpen, setNewServerOpen] = useState(false);
  const [newServerMode, setNewServerMode] = useState<"self" | "teammate">("self");
  const [serverDrafts, setServerDrafts] = useState<ReadonlyArray<ServerDraftRow>>(() => [
    makeDraftRow(),
  ]);
  const [newTier, setNewTier] = useState<MachineTier>("starter");
  const [newPromo, setNewPromo] = useState("");
  const [showNewPromo, setShowNewPromo] = useState(false);
  const [serverCreateBusy, setServerCreateBusy] = useState(false);
  const [serverCreateError, setServerCreateError] = useState<string | null>(null);
  const [handoff, setHandoff] = useState<ProvisionedHandoff | null>(null);

  const [spinDownTarget, setSpinDownTarget] = useState<DashboardServer | null>(null);
  const [deleteTeamOpen, setDeleteTeamOpen] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");

  // Per-server row state
  const [openMenuHandle, setOpenMenuHandle] = useState<string | null>(null);
  const [drawerByHandle, setDrawerByHandle] = useState<
    Record<string, ServerDrawerMode | undefined>
  >({});
  const [busyMap, setBusyMap] = useState<
    Record<string, DashboardServerAction | "delete" | undefined>
  >({});
  const [rowNotice, setRowNotice] = useState<
    Record<string, { readonly ok: boolean; readonly text: string } | undefined>
  >({});
  const [pairingMap, setPairingMap] = useState<Record<string, PairingLink | undefined>>({});
  const [metricsMap, setMetricsMap] = useState<Record<string, ServerMetrics | undefined>>({});
  const [inviteMap, setInviteMap] = useState<Record<string, InvitePanelState | undefined>>({});
  const [sendEmailDraft, setSendEmailDraft] = useState<Record<string, string | undefined>>({});
  const [sendTransferDraft, setSendTransferDraft] = useState<Record<string, boolean | undefined>>(
    {},
  );

  // Team management state
  const [memberEmailInput, setMemberEmailInput] = useState("");
  const [memberRoleInput, setMemberRoleInput] = useState<"member" | "admin">("member");
  const [memberBusy, setMemberBusy] = useState(false);
  const [memberInviteShare, setMemberInviteShare] = useState<{
    readonly email: string;
    readonly emailed: boolean;
    readonly emailError?: string;
    readonly shareText: string;
  } | null>(null);
  const [openMemberMenuId, setOpenMemberMenuId] = useState<string | null>(null);

  const handledConnectParamRef = useRef<string | null>(null);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);
  const [checkoutSession, setCheckoutSession] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get("checkout") === "success" ? params.get("session_id") : null;
  });

  const updateDashboard = useCallback((updater: (prev: DashboardPayload) => DashboardPayload) => {
    setData((prev) => {
      if (!prev) return prev;
      const next = updater(prev);
      writeCachedDashboard(next);
      return next;
    });
  }, []);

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

  // Only reveal subtle text indicator on cold cache if network exceeds 180ms.
  useEffect(() => {
    if (data || loadError) return;
    const timer = window.setTimeout(() => setShowColdLoading(true), 180);
    return () => window.clearTimeout(timer);
  }, [data, loadError]);

  const accountId = data?.account.id;
  useEffect(() => {
    if (checkoutSession && accountId && !checkoutError) {
      let active = true;
      void completeCheckout(checkoutSession)
        .then((res) => {
          if (!active) return;
          window.history.replaceState({}, "", "/dashboard");
          setCheckoutSession(null);
          if (res.setup) {
            onOpenOnboarding(res.setup);
            return;
          }
          if (res.teamSlug) setSelectedTeamSlug(res.teamSlug);
          setBanner({
            ok: true,
            text: `Payment confirmed. Provisioning ${res.count} ${res.count === 1 ? "server" : "servers"} (${res.handles.join(", ")}).`,
          });
          void reload();
        })
        .catch((err) => {
          if (!active) return;
          setCheckoutError(err instanceof Error ? err.message : "Could not confirm checkout.");
        });
      return () => {
        active = false;
      };
    }
    if (new URLSearchParams(window.location.search).get("canceled") === "1") {
      window.history.replaceState({}, "", "/dashboard");
      setBanner({
        ok: true,
        text: "Checkout canceled. No servers were created and nothing was charged.",
      });
    }
  }, [accountId, checkoutError, checkoutSession, reload, onOpenOnboarding]);

  useEffect(() => {
    if (!copiedKey) return;
    const t = window.setTimeout(() => setCopiedKey(null), 1400);
    return () => window.clearTimeout(t);
  }, [copiedKey]);

  const activeTeam = data?.teams.find((t) => t.slug === selectedTeamSlug) ?? data?.teams[0] ?? null;
  const isTeamAdmin = activeTeam?.role === "owner" || activeTeam?.role === "admin";
  const isTeamOwner = activeTeam?.role === "owner";

  useEffect(() => {
    if (activeTeam) {
      setRenameDraft(activeTeam.name);
    }
  }, [activeTeam?.id, activeTeam?.name]);

  // Gently poll while any server in the active team is still provisioning.
  const hasProvisioningServer = Boolean(
    activeTeam?.servers.some((s) => s.status === "provisioning"),
  );
  useEffect(() => {
    if (!hasProvisioningServer) return;
    const id = window.setInterval(() => {
      void reload();
    }, 2500);
    return () => window.clearInterval(id);
  }, [hasProvisioningServer, reload]);

  const openNewServerModal = useCallback(
    (prefill?: { readonly mode?: "self" | "teammate"; readonly email?: string }) => {
      const mode = prefill?.mode ?? "self";
      const email = prefill?.email ?? "";
      setNewTier("starter");
      setNewServerMode(mode);
      setServerDrafts([makeDraftRow(email)]);
      setNewPromo("");
      setShowNewPromo(false);
      setServerCreateError(null);
      setHandoff(null);
      setNewServerOpen(true);
    },
    [],
  );

  // Global keyboard shortcuts: N for new server, Escape closes menus & modals.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape") {
        if (deleteTeamOpen) {
          setDeleteTeamOpen(false);
          return;
        }
        if (spinDownTarget) {
          setSpinDownTarget(null);
          return;
        }
        if (newServerOpen) {
          setNewServerOpen(false);
          return;
        }
        if (newTeamOpen) {
          setNewTeamOpen(false);
          return;
        }
        if (openMenuHandle) {
          setOpenMenuHandle(null);
          return;
        }
        if (openMemberMenuId) {
          setOpenMemberMenuId(null);
        }
        return;
      }
      if (
        !newServerOpen &&
        !newTeamOpen &&
        !spinDownTarget &&
        !deleteTeamOpen &&
        !isEditableTarget(e.target) &&
        e.key.toLowerCase() === "n" &&
        activeTeam?.canProvision
      ) {
        e.preventDefault();
        openNewServerModal();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeTeam?.canProvision,
    deleteTeamOpen,
    newServerOpen,
    newTeamOpen,
    openMemberMenuId,
    openMenuHandle,
    openNewServerModal,
    spinDownTarget,
  ]);

  // Dismiss dropdown menus on outside click.
  useEffect(() => {
    if (!openMenuHandle && !openMemberMenuId) return;
    function onPointerDown(e: MouseEvent) {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-menu-root]")) return;
      setOpenMenuHandle(null);
      setOpenMemberMenuId(null);
    }
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [openMemberMenuId, openMenuHandle]);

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
      setTeamError("Enter a workspace name (at least 2 characters).");
      return;
    }
    setTeamBusy(true);
    setTeamError(null);
    try {
      const created = await createTeam(trimmed, { membersCanProvision: newTeamSelfServe });
      setNewTeamName("");
      setNewTeamOpen(false);
      updateDashboard((prev) => ({
        ...prev,
        teams: [...prev.teams, created],
      }));
      setSelectedTeamSlug(created.slug);
      setActiveTab("servers");
      void reload();
    } catch (err) {
      setTeamError(err instanceof Error ? err.message : "Could not create team.");
    } finally {
      setTeamBusy(false);
    }
  }

  async function handleCreateServer(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (serverCreateBusy || !activeTeam) return;

    const prepared: Array<{ readonly handle: string; readonly assigneeEmail?: string }> = [];
    const seen = new Set<string>();

    for (let i = 0; i < serverDrafts.length; i += 1) {
      const row = serverDrafts[i]!;
      const check = validateHandle(row.handle);
      if (!check.ok) {
        setServerCreateError(
          row.handle.trim().length === 0
            ? `Choose a server address${serverDrafts.length > 1 ? ` for server #${i + 1}` : ""}.`
            : `Server #${i + 1} · ${check.reason}`,
        );
        return;
      }
      if (seen.has(check.handle)) {
        setServerCreateError(`Duplicate address: ${check.handle}.turbostart.dev.`);
        return;
      }
      seen.add(check.handle);

      let assigneeEmail: string | undefined;
      if (newServerMode === "teammate") {
        const trimmedEmail = row.assigneeEmail.trim().toLowerCase();
        if (!trimmedEmail.includes("@") || !trimmedEmail.includes(".")) {
          setServerCreateError(
            `Enter a valid teammate email${serverDrafts.length > 1 ? ` for ${check.handle}` : ""}.`,
          );
          return;
        }
        assigneeEmail = trimmedEmail;
      }
      prepared.push({ handle: check.handle, ...(assigneeEmail ? { assigneeEmail } : {}) });
    }

    const canUseCheckout = Boolean(data?.checkoutEnabled || activeTeam.hasStripeSubscription);
    if (!canUseCheckout && newPromo.trim().length === 0) {
      setServerCreateError("Enter your invite code to spin up a server during private beta.");
      return;
    }

    setServerCreateBusy(true);
    setServerCreateError(null);
    try {
      const res = await createTeamServer(activeTeam.slug, {
        servers: prepared,
        sendInvite: newServerMode === "teammate",
        promoCode: newPromo.trim() || undefined,
        confirmProration: Boolean(activeTeam.hasStripeSubscription),
        machineTier: newPromo.trim() ? "starter" : newTier,
      });
      if (res.mode === "checkout") {
        window.location.assign(res.checkoutUrl);
        return;
      }

      if (res.shareText) {
        setHandoff({
          count: res.count ?? prepared.length,
          handle: prepared[0]!.handle,
          assigneeEmail:
            prepared.length === 1
              ? (prepared[0]!.assigneeEmail ?? data?.account.email ?? "")
              : `${prepared.length} teammates`,
          onboardingId: res.onboardingId,
          accessToken: res.accessToken,
          emailed: Boolean(res.inviteEmailQueued),
          shareText: res.shareText,
          prorationDetail: res.proration?.detail,
        });
        void reload();
        return;
      }

      setNewServerOpen(false);
      if (prepared.length > 1) {
        setBanner({
          ok: true,
          text: `Provisioning ${prepared.length} servers (${prepared.map((p) => p.handle).join(", ")}).`,
        });
        void reload();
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
    options?: {
      readonly openWebAfterPair?: boolean;
      readonly recipientEmail?: string;
      readonly transferOwnership?: boolean;
    },
  ) {
    if (busyMap[handle]) return;
    setOpenMenuHandle(null);
    setBusyMap((prev) => ({ ...prev, [handle]: action }));
    setRowNotice((prev) => ({ ...prev, [handle]: undefined }));

    // Optimistic state flip for pause / wake / ownership transfer so UI reacts immediately.
    if (action === "start" || action === "suspend") {
      const nextStatus = action === "start" ? "running" : "sleeping";
      updateDashboard((prev) => ({
        ...prev,
        teams: prev.teams.map((t) => ({
          ...t,
          servers: t.servers.map((s) => (s.handle === handle ? { ...s, status: nextStatus } : s)),
        })),
      }));
    }

    try {
      const result = await runServerAction(handle, action, {
        recipientEmail: options?.recipientEmail,
        transferOwnership: options?.transferOwnership,
      });
      if (
        !options?.openWebAfterPair &&
        !(result.ok && (action === "metrics" || action === "pair"))
      ) {
        const hasEmailError = Boolean(result.invite?.emailError);
        setRowNotice((prev) => ({
          ...prev,
          [handle]: { ok: result.ok && !hasEmailError, text: result.message },
        }));
      }
      if (result.pairing) {
        setPairingMap((prev) => ({ ...prev, [handle]: result.pairing }));
        if (options?.openWebAfterPair) {
          window.open(result.pairing.pairUrl, "_blank", "noopener,noreferrer");
        }
      }
      if (result.invite) {
        setInviteMap((prev) => ({ ...prev, [handle]: result.invite }));
        if (result.invite.transferred) {
          const nextOwner = result.invite.recipientEmail;
          updateDashboard((prev) => ({
            ...prev,
            teams: prev.teams.map((t) => ({
              ...t,
              servers: t.servers.map((s) =>
                s.handle === handle ? { ...s, ownerEmail: nextOwner } : s,
              ),
            })),
          }));
        }
      }
      if (result.metrics) {
        setMetricsMap((prev) => ({ ...prev, [handle]: result.metrics }));
      }
      if (result.t3Version || result.status || result.invite?.transferred) {
        void reload();
      }
    } catch (err) {
      setRowNotice((prev) => ({
        ...prev,
        [handle]: { ok: false, text: err instanceof Error ? err.message : "Action failed." },
      }));
      if (action === "start" || action === "suspend") {
        void reload();
      }
    } finally {
      setBusyMap((prev) => ({ ...prev, [handle]: undefined }));
    }
  }

  function toggleServerDrawer(server: DashboardServer, mode: ServerDrawerMode) {
    const current = drawerByHandle[server.handle];
    if (current === mode) {
      setDrawerByHandle((prev) => ({ ...prev, [server.handle]: undefined }));
      return;
    }
    setDrawerByHandle((prev) => ({ ...prev, [server.handle]: mode }));
    const pairing = pairingMap[server.handle];
    if (mode === "qr" && (!pairing || Date.parse(pairing.expiresAt) <= Date.now())) {
      void handleServerAction(server.handle, "pair");
    }
    if (mode === "metrics" && !metricsMap[server.handle]) {
      void handleServerAction(server.handle, "metrics");
    }
    if (mode === "send" && sendEmailDraft[server.handle] === undefined) {
      setSendEmailDraft((prev) => ({
        ...prev,
        [server.handle]: server.ownerEmail ?? "",
      }));
    }
  }

  // Deep-link from safe invite emails: /dashboard?connect=<handle>
  useEffect(() => {
    if (!data) return;
    const params = new URLSearchParams(window.location.search);
    const connectHandle = params.get("connect")?.trim().toLowerCase();
    if (!connectHandle || handledConnectParamRef.current === connectHandle) return;
    handledConnectParamRef.current = connectHandle;

    for (const team of data.teams) {
      const target = team.servers.find((s) => s.handle.toLowerCase() === connectHandle);
      if (target) {
        setSelectedTeamSlug(team.slug);
        setActiveTab("servers");
        setDrawerByHandle((prev) => ({ ...prev, [target.handle]: "qr" }));
        void handleServerAction(target.handle, "pair");
        window.history.replaceState({}, "", "/dashboard");
        return;
      }
    }
    setBanner({
      ok: false,
      text: "Workspace not found. Sign in with the email that received the invite.",
    });
  }, [data]);

  async function handleConfirmSpinDown() {
    if (!spinDownTarget) return;
    const target = spinDownTarget;
    const handle = target.handle;
    if (busyMap[handle]) return;

    // Close modal & remove row optimistically so spin-down feels instant.
    setSpinDownTarget(null);
    setBusyMap((prev) => ({ ...prev, [handle]: "delete" }));
    updateDashboard((prev) => ({
      ...prev,
      teams: prev.teams.map((t) => ({
        ...t,
        servers: t.servers.filter((s) => s.handle !== handle),
      })),
    }));

    try {
      const result = await spinDownServer(handle);
      setBanner({
        ok: true,
        text: `Deleted ${result.handle}.turbostart.dev. ${result.proration.detail}`,
      });
      void reload();
    } catch (err) {
      setBanner({
        ok: false,
        text: err instanceof Error ? err.message : "Could not delete server.",
      });
      void reload();
    } finally {
      setBusyMap((prev) => ({ ...prev, [handle]: undefined }));
    }
  }

  async function handleSetProvisioningPolicy(nextValue: boolean) {
    if (!activeTeam || !isTeamAdmin || activeTeam.membersCanProvision === nextValue) {
      return;
    }
    const slug = activeTeam.slug;
    updateDashboard((prev) => ({
      ...prev,
      teams: prev.teams.map((t) =>
        t.slug === slug ? { ...t, membersCanProvision: nextValue, canProvision: true } : t,
      ),
    }));
    try {
      await updateTeamSettings(slug, { membersCanProvision: nextValue });
    } catch (err) {
      setBanner({
        ok: false,
        text: err instanceof Error ? err.message : "Could not update team policy.",
      });
      void reload();
    }
  }

  async function handleRenameTeam(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!activeTeam || !isTeamAdmin) return;
    const trimmed = renameDraft.trim();
    if (trimmed.length < 2 || trimmed === activeTeam.name) return;
    const slug = activeTeam.slug;
    updateDashboard((prev) => ({
      ...prev,
      teams: prev.teams.map((t) => (t.slug === slug ? { ...t, name: trimmed } : t)),
    }));
    try {
      await updateTeamSettings(slug, { name: trimmed });
      setBanner({ ok: true, text: `Renamed workspace to ${trimmed}.` });
    } catch (err) {
      setBanner({
        ok: false,
        text: err instanceof Error ? err.message : "Could not rename workspace.",
      });
      void reload();
    }
  }

  async function handleConfirmDeleteTeam() {
    if (!activeTeam || !isTeamOwner) return;
    const deletedSlug = activeTeam.slug;
    const deletedName = activeTeam.name;
    setDeleteTeamOpen(false);
    setActiveTab("servers");
    updateDashboard((prev) => {
      const remaining = prev.teams.filter((t) => t.slug !== deletedSlug);
      setSelectedTeamSlug(remaining[0]?.slug ?? "");
      return { ...prev, teams: remaining };
    });
    try {
      await deleteTeam(deletedSlug);
      setBanner({ ok: true, text: `Deleted workspace "${deletedName}".` });
      void reload();
    } catch (err) {
      setBanner({
        ok: false,
        text: err instanceof Error ? err.message : "Could not delete workspace.",
      });
      void reload();
    }
  }

  async function handleAddMember(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!activeTeam || memberBusy) return;
    const email = memberEmailInput.trim().toLowerCase();
    if (!email.includes("@") || !email.includes(".")) {
      setBanner({ ok: false, text: "Enter a valid teammate email address." });
      return;
    }
    setMemberBusy(true);
    setBanner(null);
    try {
      const res = await addTeamMember(activeTeam.slug, { email, role: memberRoleInput });
      setMemberEmailInput("");
      setMemberInviteShare({
        email: res.member.email,
        emailed: res.emailed,
        emailError: res.emailError,
        shareText: res.shareText,
      });
      updateDashboard((prev) => ({
        ...prev,
        teams: prev.teams.map((t) =>
          t.slug === activeTeam.slug
            ? {
                ...t,
                members: t.members.some((m) => m.email === res.member.email)
                  ? t.members.map((m) => (m.email === res.member.email ? res.member : m))
                  : [...t.members, res.member],
              }
            : t,
        ),
      }));
      void reload();
    } catch (err) {
      setBanner({
        ok: false,
        text: err instanceof Error ? err.message : "Could not add teammate.",
      });
    } finally {
      setMemberBusy(false);
    }
  }

  async function handleChangeMemberRole(member: DashboardMember, nextRole: "admin" | "member") {
    if (!activeTeam) return;
    setOpenMemberMenuId(null);
    const slug = activeTeam.slug;
    updateDashboard((prev) => ({
      ...prev,
      teams: prev.teams.map((t) =>
        t.slug === slug
          ? {
              ...t,
              members: t.members.map((m) => (m.id === member.id ? { ...m, role: nextRole } : m)),
            }
          : t,
      ),
    }));
    try {
      await updateTeamMemberRole(slug, member.id, nextRole);
    } catch (err) {
      setBanner({
        ok: false,
        text: err instanceof Error ? err.message : "Could not update member role.",
      });
      void reload();
    }
  }

  async function handleRemoveMember(member: DashboardMember) {
    if (!activeTeam) return;
    setOpenMemberMenuId(null);
    const slug = activeTeam.slug;
    updateDashboard((prev) => ({
      ...prev,
      teams: prev.teams.map((t) =>
        t.slug === slug ? { ...t, members: t.members.filter((m) => m.id !== member.id) } : t,
      ),
    }));
    try {
      await removeTeamMember(slug, member.id);
    } catch (err) {
      setBanner({
        ok: false,
        text: err instanceof Error ? err.message : "Could not remove member.",
      });
      void reload();
    }
  }

  async function handleBillingPortal() {
    if (billingBusy || !activeTeam) return;
    setBillingBusy(true);
    setBanner(null);
    try {
      const url = await openBillingPortal(activeTeam.slug);
      window.location.assign(url);
    } catch (err) {
      setBanner({
        ok: false,
        text: err instanceof Error ? err.message : "Could not open billing.",
      });
    } finally {
      setBillingBusy(false);
    }
  }

  async function handleSignOut() {
    await logoutAccount();
    onSignedOut();
  }

  if (checkoutSession && !loadError) {
    return (
      <section className="mx-auto max-w-lg py-14" role="status">
        <h1 className="font-display text-2xl">
          {checkoutError
            ? "We couldn’t confirm your subscription yet"
            : "Confirming your subscription…"}
        </h1>
        <p className="mt-3 text-sm leading-relaxed text-[var(--ink-secondary)]">
          {checkoutError ?? "We’ll open setup as soon as Stripe confirms payment."}
        </p>
        {checkoutError && (
          <div className="mt-6 flex flex-wrap items-center gap-4">
            <button
              type="button"
              className="btn-primary min-h-11 cursor-pointer px-4"
              onClick={() => setCheckoutError(null)}
            >
              Check again
            </button>
            <a className="text-link text-sm" href="/dashboard">
              View dashboard
            </a>
          </div>
        )}
      </section>
    );
  }

  if (!data && !loadError) {
    if (!showColdLoading) return null;
    return (
      <section className="flex min-h-[40vh] items-center justify-center py-16">
        <p aria-live="polite" className="tui-label inline-flex items-center">
          Loading workspace…
        </p>
      </section>
    );
  }

  if (loadError || !data || !activeTeam) {
    return (
      <section className="py-12">
        <div className="mx-auto max-w-lg py-10">
          <h1 className="font-display text-xl text-[var(--ink-primary)]">
            Could not load dashboard
          </h1>
          <p className="mt-2 text-sm text-[var(--ink-secondary)]">
            {loadError ?? "No workspace found."}
          </p>
          <button
            type="button"
            onClick={() => void reload()}
            className="btn-secondary mt-4 min-h-11 cursor-pointer px-4"
          >
            Try again
          </button>
        </div>
      </section>
    );
  }

  const runningCount = activeTeam.servers.filter((s) => s.status === "running").length;
  const sleepingCount = activeTeam.servers.filter((s) => s.status === "sleeping").length;
  const monthlyTotal =
    activeTeam.monthlyUsd ?? (activeTeam.billableServers ?? 0) * monthlyPriceUsd("starter");
  const newServersTotal = serverDrafts.length * monthlyPriceUsd(newTier);
  const canUseCheckout = data.checkoutEnabled || activeTeam.hasStripeSubscription;
  const usingPromo = newPromo.trim().length > 0 || !canUseCheckout;
  const promoFieldVisible = !canUseCheckout || showNewPromo || newPromo.length > 0;
  const otherMembers = activeTeam.members.filter((m) => m.email !== data.account.email);

  return (
    <section className="dashboard pt-5 pb-16 sm:pt-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="Workspaces"
          className="flex min-w-0 flex-wrap items-center gap-1 max-[380px]:gap-0"
        >
          {data.teams.map((team) => {
            const selected = activeTeam.slug === team.slug;
            return (
              <button
                key={team.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => {
                  setSelectedTeamSlug(team.slug);
                  setBanner(null);
                  setMemberInviteShare(null);
                }}
                className={`inline-flex h-8 max-w-full cursor-pointer items-center gap-2 rounded-[6px] px-3 text-[13px] font-medium ${
                  selected
                    ? "bg-[var(--surface-recessed)] text-[var(--ink-primary)]"
                    : "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                }`}
              >
                <span className="truncate">{team.name}</span>
                <span className="font-mono text-[11px] tabular-nums text-[var(--ink-muted)]">
                  {team.servers.length}
                </span>
              </button>
            );
          })}

          <button
            type="button"
            onClick={() => {
              setNewTeamName("");
              setNewTeamSelfServe(true);
              setTeamError(null);
              setNewTeamOpen(true);
            }}
            aria-label="Create new workspace"
            title="New workspace"
            className="btn-ghost flex h-8 w-8 cursor-pointer items-center justify-center"
          >
            <PlusIcon className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="ml-auto flex min-w-0 items-center gap-1 max-[380px]:gap-0">
          <span className="mr-2 hidden max-w-[18rem] truncate text-[13px] text-[var(--ink-muted)] sm:inline">
            {data.account.email}
          </span>
          {isTeamOwner && activeTeam.hasStripeCustomer && (
            <button
              type="button"
              aria-label="Billing"
              title="Billing"
              disabled={billingBusy}
              onClick={() => void handleBillingPortal()}
              className="btn-ghost inline-flex h-8 cursor-pointer items-center gap-1.5 px-2.5 text-[13px] disabled:opacity-60 max-[380px]:px-2"
            >
              <CreditCardIcon className="h-3.5 w-3.5" />
              <span className="hidden min-[380px]:inline">Billing</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleSignOut()}
            aria-label="Sign out"
            title="Sign out"
            className="btn-ghost flex h-8 w-8 cursor-pointer items-center justify-center"
          >
            <LogOutIcon className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {activeTeam.hasStripeSubscription &&
        !["active", "trialing"].includes(activeTeam.subscriptionStatus) && (
          <p role="status" className="surface-well mt-5 px-4 py-3 text-sm">
            {activeTeam.subscriptionStatus === "canceled"
              ? "This subscription has ended. Contact support to restart your workspace."
              : isTeamOwner
                ? "Your workspace is paused. Check your payment method in Billing."
                : "Your workspace is paused. Contact your workspace owner."}
          </p>
        )}
      <div className="mt-8 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 sm:mt-10">
        <h1
          className="font-display truncate text-3xl leading-tight sm:text-[40px]"
          title={activeTeam.name}
        >
          {activeTeam.name}
        </h1>
        <div className="col-span-2 row-start-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] tabular-nums text-[var(--ink-muted)] sm:col-span-1 sm:text-sm">
          <span>
            {activeTeam.servers.length} {activeTeam.servers.length === 1 ? "server" : "servers"}
          </span>
          {activeTeam.servers.length > 0 && (
            <>
              <span className="inline-flex items-center gap-1.5">
                {runningCount > 0 && <span className="size-1.5 rounded-full bg-[var(--signal)]" />}
                {runningCount} running
              </span>
              {sleepingCount > 0 && <span>{sleepingCount} sleeping</span>}
              {monthlyTotal > 0 && <span>${monthlyTotal}/mo before discounts and tax</span>}
            </>
          )}
          {isTeamAdmin ? (
            <button
              type="button"
              onClick={() => setActiveTab("team")}
              title="Change team provisioning policy"
              className="text-link hidden cursor-pointer sm:block"
            >
              {activeTeam.membersCanProvision ? "Self-service enabled" : "Admins only"}
            </button>
          ) : (
            <span>{activeTeam.membersCanProvision ? "Self-service enabled" : "Admins only"}</span>
          )}
        </div>

        {activeTeam.canProvision ? (
          <button
            type="button"
            onClick={() => openNewServerModal()}
            title="New server (N)"
            className="btn-primary col-start-2 row-start-1 inline-flex h-10 cursor-pointer items-center gap-2 px-3 text-[13px] leading-none sm:row-span-2 sm:px-4"
          >
            <PlusIcon className="h-3.5 w-3.5" />
            <span>New server</span>
            <span className="ml-1 hidden font-mono text-[11px] leading-none opacity-70 sm:pointer-fine:inline">
              N
            </span>
          </button>
        ) : (
          <span className="col-span-2 text-[13px] text-[var(--ink-secondary)] sm:col-span-1 sm:col-start-2 sm:row-span-2 sm:row-start-1">
            Ask an admin to create a server.
          </span>
        )}
      </div>

      {/* Sub-navigation: Servers / Team & settings */}
      <div className="hairline-b mt-6 flex items-center gap-5 sm:gap-7">
        <button
          type="button"
          aria-pressed={activeTab === "servers"}
          onClick={() => setActiveTab("servers")}
          className={`nav-tab relative -mb-px inline-flex h-11 cursor-pointer items-center gap-1.5 border-b-2 text-[13px] leading-none font-medium sm:gap-2 sm:text-sm ${
            activeTab === "servers"
              ? "border-[var(--ink-primary)] text-[var(--ink-primary)]"
              : "border-transparent text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
          }`}
        >
          <ServerIcon className="h-3.5 w-3.5" />
          <span>Servers</span>
          <span className="font-mono text-xs tabular-nums text-[var(--ink-muted)]">
            {activeTeam.servers.length}
          </span>
        </button>

        <button
          type="button"
          aria-pressed={activeTab === "team"}
          onClick={() => setActiveTab("team")}
          className={`nav-tab relative -mb-px inline-flex h-11 cursor-pointer items-center gap-1.5 border-b-2 text-[13px] leading-none font-medium sm:gap-2 sm:text-sm ${
            activeTab === "team"
              ? "border-[var(--ink-primary)] text-[var(--ink-primary)]"
              : "border-transparent text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
          }`}
        >
          <UsersIcon className="h-3.5 w-3.5" />
          <span>Team &amp; settings</span>
          <span className="font-mono text-xs tabular-nums text-[var(--ink-muted)]">
            {activeTeam.members.length}
          </span>
        </button>
      </div>

      {banner && (
        <div
          role="status"
          className="surface-well mt-4 flex items-center justify-between gap-3 px-4 py-2.5 text-xs"
          style={{ color: banner.ok ? "var(--ink-primary)" : "var(--danger-fg)" }}
        >
          <span>{banner.text}</span>
          <button
            type="button"
            onClick={() => setBanner(null)}
            aria-label="Dismiss message"
            className="btn-ghost flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center"
          >
            <CloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {activeTab === "servers" && (
        <div className="min-[52rem]:mt-6">
          {activeTeam.servers.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-6 text-center sm:py-10">
              <div className="w-36">
                <ServerIcon className="mx-auto size-9 text-[var(--ink-muted)]" />
              </div>
              <p className="font-display mt-3 text-xl">No servers yet</p>
              <p className="mt-2 max-w-[44ch] text-sm leading-relaxed text-[var(--ink-secondary)]">
                {activeTeam.canProvision
                  ? "Create your first private T3 Code server here."
                  : "Your servers will appear here when an admin assigns them to you."}
              </p>
              {activeTeam.canProvision && (
                <div className="mt-5 flex flex-wrap justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => openNewServerModal({ mode: "self" })}
                    className="btn-primary inline-flex h-8 cursor-pointer items-center gap-1.5 px-3 text-xs leading-none"
                  >
                    <PlusIcon className="h-3.5 w-3.5" />
                    <span>Create for myself</span>
                  </button>
                  {isTeamAdmin && (
                    <button
                      type="button"
                      onClick={() => openNewServerModal({ mode: "teammate" })}
                      className="btn-secondary inline-flex h-8 cursor-pointer items-center gap-1.5 px-3 text-xs leading-none"
                    >
                      <SendIcon className="h-3.5 w-3.5" />
                      <span>Send to teammate</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div>
              <div className="server-grid hairline-b px-2 pb-3 max-[52rem]:hidden">
                <span className="tui-label">Server</span>
                <span className="tui-label">Assigned to</span>
                <span className="tui-label">Compute</span>
                <span className="tui-label text-right">Actions</span>
              </div>

              {activeTeam.servers.map((server) => {
                const busy = busyMap[server.handle];
                const notice = rowNotice[server.handle];
                const drawer = drawerByHandle[server.handle];
                const pairing = pairingMap[server.handle];
                const metrics = metricsMap[server.handle];
                const invite = inviteMap[server.handle];
                const isSleeping = server.status === "sleeping";
                const isRunning = server.status === "running";
                const isLive = isRunning || isSleeping;
                const menuOpen = openMenuHandle === server.handle;
                const statusMeta = server.deletionPending
                  ? { label: "Deletion incomplete", color: "var(--danger)" }
                  : serverStatusMeta(server.status);
                const specsLabel = server.specs
                  ? `${MACHINE_TIER_SPECS[server.machineTier ?? "starter"].label} · ${server.specs.cpus} vCPU · ${server.specs.ramGb} GB`
                  : "4 vCPU · 4 GB";
                const assignedEmail = server.ownerEmail ?? data.account.email;
                const isAssignedToMe =
                  assignedEmail.toLowerCase() === data.account.email.toLowerCase();

                return (
                  <div key={server.id} className="hairline-b">
                    <div className="server-grid py-5 min-[52rem]:px-2">
                      <div className="min-w-0 max-[52rem]:col-span-2">
                        <div className="flex items-center gap-2">
                          <span
                            className="size-1.5 shrink-0 rounded-full ring-4 ring-[var(--surface-recessed)]"
                            style={{ backgroundColor: statusMeta.color }}
                            title={statusMeta.label}
                          />
                          <span
                            className="min-w-0 truncate font-mono text-[13px] font-medium text-[var(--ink-primary)] sm:text-sm"
                            title={server.publicUrl}
                          >
                            {server.handle}
                            <span className="text-[var(--ink-muted)]">.turbostart.dev</span>
                          </span>
                          <button
                            type="button"
                            onClick={() => copyText(`url-${server.handle}`, server.publicUrl)}
                            aria-label={`Copy ${server.publicUrl}`}
                            title="Copy URL"
                            className="btn-ghost flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center"
                          >
                            {copiedKey === `url-${server.handle}` ? (
                              <CheckIcon className="h-3 w-3 text-[var(--signal)]" />
                            ) : (
                              <CopyIcon className="h-3 w-3" />
                            )}
                          </button>
                        </div>
                        <p className="mt-1 pl-3.5 text-xs text-[var(--ink-muted)]">
                          {statusMeta.label} · {server.t3Version ?? "Official T3 Code"}
                        </p>
                      </div>

                      <div className="min-w-0">
                        <p className="tui-label mb-1 min-[52rem]:hidden">Assigned to</p>
                        <div className="flex items-center gap-1.5">
                          {isLive && isTeamAdmin ? (
                            <button
                              type="button"
                              onClick={() => toggleServerDrawer(server, "send")}
                              title={`Reassign or email sign-in link to ${assignedEmail}`}
                              className="truncate cursor-pointer bg-transparent p-0 text-[13px] text-[var(--ink-secondary)] underline-offset-4 hover:text-[var(--ink-primary)] hover:underline"
                            >
                              {assignedEmail}
                            </button>
                          ) : (
                            <span
                              className="truncate text-[13px] text-[var(--ink-secondary)]"
                              title={assignedEmail}
                            >
                              {assignedEmail}
                            </span>
                          )}
                          {isAssignedToMe && (
                            <span className="shrink-0 text-xs text-[var(--ink-muted)]">(you)</span>
                          )}
                        </div>
                      </div>

                      <div className="min-w-0">
                        <p className="tui-label mb-1 min-[52rem]:hidden">Compute</p>
                        {isLive ? (
                          <button
                            type="button"
                            onClick={() => toggleServerDrawer(server, "metrics")}
                            className="block max-w-full truncate cursor-pointer bg-transparent p-0 font-mono text-xs tabular-nums text-[var(--ink-secondary)] underline-offset-4 hover:text-[var(--ink-primary)] hover:underline"
                          >
                            {specsLabel}
                          </button>
                        ) : (
                          <p className="truncate font-mono text-xs tabular-nums text-[var(--ink-muted)]">
                            {specsLabel}
                          </p>
                        )}
                      </div>

                      {server.deletionPending ||
                      (!isLive && server.onboardingId && server.onboardingToken) ? (
                        <div className="flex items-center justify-start gap-2 max-[52rem]:col-span-2 min-[52rem]:justify-end">
                          {!server.deletionPending && (
                            <button
                              type="button"
                              onClick={() =>
                                onOpenOnboarding({
                                  id: server.onboardingId!,
                                  token: server.onboardingToken!,
                                })
                              }
                              className="btn-primary h-8 cursor-pointer px-3 text-xs"
                            >
                              View setup
                            </button>
                          )}
                          {server.status === "error" && (isTeamAdmin || isAssignedToMe) && (
                            <button
                              type="button"
                              disabled={!!busy}
                              onClick={() => setSpinDownTarget(server)}
                              className="btn-secondary h-8 cursor-pointer px-3 text-xs text-[var(--danger)]"
                            >
                              {server.deletionPending ? "Retry deletion" : "Delete server"}
                            </button>
                          )}
                        </div>
                      ) : (
                        <div
                          data-menu-root
                          className="relative flex items-center justify-end gap-1 max-[52rem]:col-span-2"
                        >
                          <button
                            type="button"
                            disabled={!!busy}
                            onClick={() =>
                              void handleServerAction(server.handle, "pair", {
                                openWebAfterPair: true,
                              })
                            }
                            className="btn-secondary pairing-desktop mr-1 inline-flex h-8 cursor-pointer items-center gap-1.5 px-3 text-[13px] leading-none disabled:opacity-60 max-[52rem]:mr-auto"
                          >
                            <span>Open</span>
                            <ArrowUpRightIcon className="h-3.5 w-3.5" />
                          </button>

                          <button
                            type="button"
                            onClick={() => toggleServerDrawer(server, "qr")}
                            className="btn-secondary pairing-phone mr-auto min-h-11 cursor-pointer px-4"
                            aria-expanded={drawer === "qr"}
                          >
                            {drawer === "qr" ? "Close" : "Connect"}
                          </button>
                          <button
                            type="button"
                            onClick={() => toggleServerDrawer(server, "qr")}
                            aria-label="Pair phone QR code"
                            aria-expanded={drawer === "qr"}
                            title="Phone QR"
                            className={`pairing-desktop flex h-8 w-8 cursor-pointer items-center justify-center rounded-[5px] ${
                              drawer === "qr"
                                ? "bg-[var(--surface-recessed)] text-[var(--ink-primary)]"
                                : "btn-ghost"
                            }`}
                          >
                            <QrIcon />
                          </button>

                          <button
                            type="button"
                            onClick={() => toggleServerDrawer(server, "send")}
                            aria-label="Send or reassign server"
                            aria-expanded={drawer === "send"}
                            title="Send / reassign"
                            className={`flex h-8 w-8 cursor-pointer items-center justify-center rounded-[5px] ${
                              drawer === "send"
                                ? "bg-[var(--surface-recessed)] text-[var(--ink-primary)]"
                                : "btn-ghost"
                            }`}
                          >
                            <SendIcon />
                          </button>

                          <button
                            type="button"
                            onClick={() =>
                              setOpenMenuHandle((prev) =>
                                prev === server.handle ? null : server.handle,
                              )
                            }
                            aria-label="More server actions"
                            aria-expanded={menuOpen}
                            title="More actions"
                            className={`flex h-8 w-8 cursor-pointer items-center justify-center rounded-[5px] ${
                              menuOpen
                                ? "bg-[var(--surface-recessed)] text-[var(--ink-primary)]"
                                : "btn-ghost"
                            }`}
                          >
                            <DotsIcon />
                          </button>

                          {menuOpen && (
                            <div
                              role="menu"
                              className="surface-menu absolute top-full right-0 z-[150] mt-1 w-[204px] p-1 text-xs"
                            >
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setOpenMenuHandle(null);
                                  toggleServerDrawer(server, "metrics");
                                }}
                                className="btn-ghost flex w-full cursor-pointer items-center gap-2 px-2.5 py-1.5 text-left text-[var(--ink-primary)]"
                              >
                                <ActivityIcon />
                                <span>Inspect live metrics</span>
                              </button>

                              <button
                                type="button"
                                role="menuitem"
                                onClick={() =>
                                  void handleServerAction(
                                    server.handle,
                                    isSleeping ? "start" : "suspend",
                                  )
                                }
                                className="btn-ghost flex w-full cursor-pointer items-center gap-2 px-2.5 py-1.5 text-left text-[var(--ink-primary)]"
                              >
                                {isSleeping ? <PlayIcon /> : <PauseIcon />}
                                <span>{isSleeping ? "Wake server" : "Pause server"}</span>
                              </button>

                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => void handleServerAction(server.handle, "health")}
                                className="btn-ghost flex w-full cursor-pointer items-center gap-2 px-2.5 py-1.5 text-left text-[var(--ink-primary)]"
                              >
                                <HeartPulseIcon />
                                <span>Check health</span>
                              </button>

                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => void handleServerAction(server.handle, "restart")}
                                className="btn-ghost flex w-full cursor-pointer items-center gap-2 px-2.5 py-1.5 text-left text-[var(--ink-primary)]"
                              >
                                <RefreshIcon />
                                <span>Restart T3 Code</span>
                              </button>

                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => void handleServerAction(server.handle, "update")}
                                className="btn-ghost flex w-full cursor-pointer items-center gap-2 px-2.5 py-1.5 text-left text-[var(--ink-primary)]"
                              >
                                <DownloadIcon />
                                <span>Update T3 Code</span>
                              </button>

                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => void handleServerAction(server.handle, "rollback")}
                                className="btn-ghost flex w-full cursor-pointer items-center gap-2 px-2.5 py-1.5 text-left text-[var(--ink-primary)]"
                              >
                                <RewindIcon />
                                <span>Rewind disk</span>
                              </button>

                              <div className="hairline-t my-1" />

                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setOpenMenuHandle(null);
                                  setSpinDownTarget(server);
                                }}
                                className="btn-ghost flex w-full cursor-pointer items-center gap-2 px-2.5 py-1.5 text-left"
                                style={{ color: "var(--danger)" }}
                              >
                                <TrashIcon />
                                <span>Delete server…</span>
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Inline status notice */}
                    {notice && (
                      <div className="mb-3 px-2">
                        <p
                          role="status"
                          className="text-[13px] tabular-nums"
                          style={{ color: notice.ok ? "var(--signal-fg)" : "var(--danger-fg)" }}
                        >
                          {notice.text}
                        </p>
                      </div>
                    )}

                    {drawer === "qr" && (
                      <div className="surface-well drawer mb-4 p-4 sm:p-6">
                        <PairingPanel
                          key={pairing?.expiresAt}
                          pairing={pairing ?? null}
                          refreshing={busy === "pair"}
                          onRefresh={() => void handleServerAction(server.handle, "pair")}
                        />
                      </div>
                    )}

                    {/* Inline Send / Reassign drawer */}
                    {drawer === "send" && (
                      <div className="surface-well drawer mb-4 p-4 sm:p-6">
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            void handleServerAction(server.handle, "invite", {
                              recipientEmail:
                                sendEmailDraft[server.handle]?.trim() || server.ownerEmail,
                              transferOwnership: Boolean(sendTransferDraft[server.handle]),
                            });
                          }}
                          className="max-w-[620px] space-y-4"
                        >
                          <div className="flex flex-wrap items-end gap-2.5">
                            <div className="min-w-0 flex-[1_1_14rem]">
                              <label
                                htmlFor={`send-email-${server.handle}`}
                                className="field-label block"
                              >
                                Recipient email
                              </label>
                              <input
                                id={`send-email-${server.handle}`}
                                type="email"
                                {...NO_AUTOFILL}
                                value={sendEmailDraft[server.handle] ?? ""}
                                onChange={(e) =>
                                  setSendEmailDraft((prev) => ({
                                    ...prev,
                                    [server.handle]: e.target.value,
                                  }))
                                }
                                placeholder="teammate@company.com"
                                className="field-input mt-1.5 h-10 w-full px-3 text-sm text-[var(--ink-primary)]"
                              />
                            </div>

                            <button
                              type="submit"
                              disabled={busy === "invite"}
                              className="btn-primary h-10 cursor-pointer px-3.5 text-[13px] disabled:opacity-60"
                            >
                              {data.emailDeliveryConfigured ? "Send invite" : "Create invite link"}
                            </button>
                          </div>

                          {otherMembers.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="tui-label">Team:</span>
                              {otherMembers.map((m) => (
                                <button
                                  key={m.id}
                                  type="button"
                                  onClick={() =>
                                    setSendEmailDraft((prev) => ({
                                      ...prev,
                                      [server.handle]: m.email,
                                    }))
                                  }
                                  className="chip-interactive"
                                >
                                  {m.email}
                                </button>
                              ))}
                            </div>
                          )}

                          {isTeamAdmin && (
                            <label className="inline-flex cursor-pointer items-center gap-2 text-[13px] text-[var(--ink-secondary)]">
                              <input
                                type="checkbox"
                                checked={Boolean(sendTransferDraft[server.handle])}
                                onChange={(e) =>
                                  setSendTransferDraft((prev) => ({
                                    ...prev,
                                    [server.handle]: e.target.checked,
                                  }))
                                }
                                className="h-3.5 w-3.5 accent-[var(--ink-primary)]"
                              />
                              <span>Assign server ownership to this person</span>
                            </label>
                          )}
                        </form>

                        {invite && (
                          <div className="hairline-t mt-3.5 pt-3.5">
                            {invite.emailError && (
                              <p
                                role="alert"
                                className="mb-2.5 text-xs"
                                style={{ color: "var(--danger-fg)" }}
                              >
                                Email failed: {invite.emailError}. Copy the invite message below
                                instead.
                              </p>
                            )}
                            <pre className="overflow-x-auto whitespace-pre-wrap bg-[var(--surface-canvas)] p-3 font-mono text-xs leading-relaxed text-[var(--ink-secondary)]">
                              {invite.shareText}
                            </pre>
                            <div className="mt-2.5 flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => copyText(`share-${server.handle}`, invite.shareText)}
                                className="btn-secondary inline-flex h-8 cursor-pointer items-center gap-1.5 px-2.5 text-xs leading-none"
                              >
                                {copiedKey === `share-${server.handle}` ? (
                                  <>
                                    <CheckIcon className="h-3 w-3 text-[var(--signal)]" />
                                    <span>Copied</span>
                                  </>
                                ) : (
                                  <>
                                    <CopyIcon className="h-3 w-3" />
                                    <span>Copy handoff message</span>
                                  </>
                                )}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Inline Live Metrics drawer */}
                    {drawer === "metrics" && (
                      <div className="surface-well drawer mb-4 p-4 sm:p-6">
                        <div className="metrics grid grid-cols-2 gap-5 sm:grid-cols-[1fr_1.3fr_1.2fr_auto]">
                          <div>
                            <div className="tui-label">CPU</div>
                            <strong>{metrics ? `${metrics.cpus} vCPU` : "-"}</strong>
                            {metrics && <span>Load {metrics.loadAvg.split(" ")[0]}</span>}
                          </div>
                          <div>
                            <div className="tui-label">Memory</div>
                            <strong>{metrics ? `${metrics.memUsedMb} MB` : "-"}</strong>
                            {metrics && (
                              <span>
                                {metrics.memTotalMb} MB total · T3 {metrics.t3RssMb} MB
                              </span>
                            )}
                          </div>
                          <div>
                            <div className="tui-label">Disk</div>
                            <strong>{metrics ? metrics.diskUsed : "-"}</strong>
                            {metrics && (
                              <span>
                                {metrics.diskUsedPercent} of {metrics.diskTotal}
                              </span>
                            )}
                          </div>
                          <div>
                            <div className="tui-label">Uptime</div>
                            <strong>{metrics ? formatUptime(metrics.uptimeSeconds) : "-"}</strong>
                          </div>

                          {metrics?.usage?.series24h && metrics.usage.series24h.length > 0 && (
                            <ActivityBars24h series={metrics.usage.series24h} />
                          )}

                          <div className="col-span-2 flex justify-end sm:col-span-4">
                            <button
                              type="button"
                              disabled={busy === "metrics"}
                              onClick={() => void handleServerAction(server.handle, "metrics")}
                              className="btn-ghost inline-flex h-8 cursor-pointer items-center gap-1.5 px-2.5 text-[13px] leading-none disabled:opacity-60"
                            >
                              <RefreshIcon className="h-3 w-3" />
                              <span>Refresh</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {activeTab === "team" && (
        <div className="pb-2">
          <div className="flex flex-col justify-between gap-4 py-8 sm:flex-row sm:items-center">
            <div className="max-w-[56ch]">
              <h2 className="text-[17px] font-semibold text-[var(--ink-primary)]">
                Server provisioning
              </h2>
              <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                {activeTeam.membersCanProvision
                  ? "Anyone in this workspace can create servers. The workspace pays for each server."
                  : "Only owners and admins can create servers and assign them to teammates."}
              </p>
            </div>

            <div
              role="radiogroup"
              aria-label="Who can create servers"
              className="segmented inline-grid shrink-0 grid-cols-2 gap-0.5 sm:w-[268px]"
            >
              <button
                type="button"
                role="radio"
                aria-checked={!activeTeam.membersCanProvision}
                disabled={!isTeamAdmin}
                onClick={() => void handleSetProvisioningPolicy(false)}
                className={`px-3 font-medium whitespace-nowrap ${
                  !activeTeam.membersCanProvision
                    ? "tab-active"
                    : "rounded-[3px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                } ${isTeamAdmin ? "cursor-pointer" : "cursor-not-allowed opacity-60"}`}
              >
                Admins only
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={activeTeam.membersCanProvision}
                disabled={!isTeamAdmin}
                onClick={() => void handleSetProvisioningPolicy(true)}
                className={`px-3 font-medium whitespace-nowrap ${
                  activeTeam.membersCanProvision
                    ? "tab-active"
                    : "rounded-[3px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                } ${isTeamAdmin ? "cursor-pointer" : "cursor-not-allowed opacity-60"}`}
              >
                All members
              </button>
            </div>
          </div>

          <div className="hairline-t py-8">
            <div className="flex items-baseline justify-between gap-2">
              <h2 className="text-[17px] font-semibold text-[var(--ink-primary)]">Members</h2>
              <span className="tui-label tabular-nums">{activeTeam.members.length} total</span>
            </div>

            {isTeamAdmin && (
              <div className="mt-4">
                <form
                  onSubmit={(e) => void handleAddMember(e)}
                  className="grid grid-cols-2 items-end gap-3 sm:grid-cols-[minmax(0,1fr)_9rem_auto]"
                >
                  <div className="col-span-2 min-w-0 sm:col-span-1">
                    <label htmlFor="add-member-email" className="field-label block">
                      Invite teammate
                    </label>
                    <input
                      id="add-member-email"
                      type="email"
                      {...NO_AUTOFILL}
                      value={memberEmailInput}
                      onChange={(e) => setMemberEmailInput(e.target.value)}
                      placeholder="alex@acme.com"
                      className="field-input mt-1.5 h-10 w-full px-3 text-sm text-[var(--ink-primary)]"
                    />
                  </div>

                  <div>
                    <label htmlFor="add-member-role" className="field-label block">
                      Role
                    </label>
                    <div className="relative mt-1.5">
                      <select
                        id="add-member-role"
                        value={memberRoleInput}
                        onChange={(e) => setMemberRoleInput(e.target.value as "member" | "admin")}
                        className="field-input block h-10 w-full cursor-pointer appearance-none pr-8 pl-3 text-sm text-[var(--ink-primary)]"
                      >
                        <option value="member">Member</option>
                        <option value="admin">Admin</option>
                      </select>
                      <ChevronDownIcon className="pointer-events-none absolute top-1/2 right-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={memberBusy}
                    className="btn-primary h-10 cursor-pointer px-4 text-[13px] disabled:opacity-60"
                  >
                    Add member
                  </button>
                </form>

                {memberInviteShare && (
                  <div className="surface-well mt-3.5 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span
                        className="text-xs"
                        style={{
                          color: memberInviteShare.emailError
                            ? "var(--danger-fg)"
                            : "var(--ink-primary)",
                        }}
                      >
                        Added <span className="font-mono">{memberInviteShare.email}</span>
                        {memberInviteShare.emailed
                          ? " and emailed sign-in instructions."
                          : memberInviteShare.emailError
                            ? `, but email failed (${memberInviteShare.emailError}). Copy the invite below.`
                            : ". Share the sign-in note below or spin up a server for them."}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => copyText("team-invite-share", memberInviteShare.shareText)}
                          className="btn-secondary h-7 cursor-pointer px-2.5 text-xs"
                        >
                          {copiedKey === "team-invite-share" ? "Copied" : "Copy invite"}
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            openNewServerModal({
                              mode: "teammate",
                              email: memberInviteShare.email,
                            })
                          }
                          className="btn-primary h-7 cursor-pointer px-2.5 text-xs"
                        >
                          Spin up server
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="mt-5 divide-y divide-[var(--border-subtle)]">
              {activeTeam.members.map((member) => {
                const isSelf = member.email === data.account.email;
                const canManageMember = isTeamAdmin && member.role !== "owner" && !isSelf;
                const memberMenuOpen = openMemberMenuId === member.id;
                const assignedServers = activeTeam.servers.filter(
                  (s) => (s.ownerEmail ?? "").toLowerCase() === member.email.toLowerCase(),
                );

                return (
                  <div
                    key={member.id}
                    className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 py-4"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span
                        className="min-w-0 truncate text-sm font-medium text-[var(--ink-primary)]"
                        title={member.email}
                      >
                        {member.email}
                      </span>
                      {isSelf && (
                        <span className="font-mono text-xs text-[var(--ink-muted)]">(you)</span>
                      )}
                      <MemberRoleBadge role={member.role} />
                    </div>

                    <div className="col-span-2 row-start-2 flex min-w-0 flex-wrap items-center gap-1.5 sm:col-span-1">
                      {assignedServers.length > 0 ? (
                        assignedServers.map((srv) => (
                          <button
                            key={srv.id}
                            type="button"
                            onClick={() => {
                              setActiveTab("servers");
                              setDrawerByHandle((prev) => ({ ...prev, [srv.handle]: "send" }));
                            }}
                            title={`Inspect ${srv.handle}.turbostart.dev`}
                            className="chip-interactive"
                          >
                            <span
                              className="size-1.5 shrink-0 rounded-full"
                              style={{
                                backgroundColor:
                                  srv.status === "running"
                                    ? "var(--signal)"
                                    : srv.status === "error"
                                      ? "var(--danger)"
                                      : "var(--ink-muted)",
                              }}
                            />
                            <span className="truncate">{srv.handle}.turbostart.dev</span>
                          </button>
                        ))
                      ) : (
                        <span className="text-xs text-[var(--ink-muted)]">No servers assigned</span>
                      )}
                    </div>

                    <div
                      data-menu-root
                      className="relative col-start-2 row-start-1 flex shrink-0 items-center gap-1 sm:row-span-2"
                    >
                      {isTeamAdmin && (
                        <button
                          type="button"
                          onClick={() =>
                            openNewServerModal({
                              mode: isSelf ? "self" : "teammate",
                              email: isSelf ? "" : member.email,
                            })
                          }
                          title={`Spin up a server for ${member.email}`}
                          className="btn-ghost inline-flex h-8 cursor-pointer items-center gap-1.5 px-2.5 text-[13px] leading-none"
                        >
                          <PlusIcon className="h-3 w-3" />
                          <span>Server</span>
                        </button>
                      )}

                      {canManageMember && (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              setOpenMemberMenuId((prev) => (prev === member.id ? null : member.id))
                            }
                            aria-label={`Manage ${member.email}`}
                            aria-expanded={memberMenuOpen}
                            className={`flex h-8 w-8 cursor-pointer items-center justify-center rounded-[5px] ${
                              memberMenuOpen
                                ? "bg-[var(--surface-recessed)] text-[var(--ink-primary)]"
                                : "btn-ghost"
                            }`}
                          >
                            <DotsIcon className="h-3.5 w-3.5" />
                          </button>

                          {memberMenuOpen && (
                            <div
                              role="menu"
                              className="surface-menu absolute top-full right-0 z-[150] mt-1 w-[176px] p-1 text-xs"
                            >
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() =>
                                  void handleChangeMemberRole(
                                    member,
                                    member.role === "admin" ? "member" : "admin",
                                  )
                                }
                                className="btn-ghost flex w-full cursor-pointer items-center px-2.5 py-1.5 text-left text-[var(--ink-primary)]"
                              >
                                {member.role === "admin" ? "Change to member" : "Make admin"}
                              </button>
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => void handleRemoveMember(member)}
                                className="btn-ghost flex w-full cursor-pointer items-center px-2.5 py-1.5 text-left"
                                style={{ color: "var(--danger)" }}
                              >
                                Remove from team
                              </button>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {isTeamAdmin && (
            <div className="hairline-t py-8">
              <h2 className="text-[17px] font-semibold text-[var(--ink-primary)]">Workspace</h2>

              <form
                onSubmit={(e) => void handleRenameTeam(e)}
                className="mt-4 grid grid-cols-[minmax(0,1fr)_auto] items-end gap-3"
              >
                <div className="min-w-0 flex-[1_1_14rem]">
                  <label htmlFor="rename-team-input" className="field-label block">
                    Workspace name
                  </label>
                  <input
                    id="rename-team-input"
                    type="text"
                    {...NO_AUTOFILL}
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    placeholder="Acme Inc"
                    className="field-input mt-1.5 h-10 w-full px-3 text-sm text-[var(--ink-primary)]"
                  />
                </div>
                <button
                  type="submit"
                  disabled={renameDraft.trim().length < 2 || renameDraft.trim() === activeTeam.name}
                  className="btn-secondary h-10 cursor-pointer px-3.5 text-xs disabled:opacity-45"
                >
                  Save name
                </button>
              </form>

              {isTeamOwner && (
                <div className="mt-7 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                  <div>
                    <p className="mt-0.5 text-[13px] text-[var(--ink-muted)]">
                      {data.teams.length <= 1
                        ? "You need at least one workspace on your account."
                        : activeTeam.servers.length > 0
                          ? `Delete ${activeTeam.servers.length} ${activeTeam.servers.length === 1 ? "server" : "servers"} before deleting this workspace.`
                          : "Permanently remove this workspace and its member list."}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={data.teams.length <= 1 || activeTeam.servers.length > 0}
                    onClick={() => setDeleteTeamOpen(true)}
                    className="btn-danger-ghost h-8 cursor-pointer px-2 text-[13px] disabled:cursor-not-allowed disabled:text-[var(--ink-muted)]"
                  >
                    Delete workspace
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {newServerOpen && (
        <dialog
          ref={showDialog}
          className="modal-backdrop provision-dialog fixed inset-0 flex h-dvh max-h-none w-full max-w-none justify-center p-4 text-inherit backdrop:bg-transparent"
          aria-labelledby="new-server-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setNewServerOpen(false);
          }}
        >
          <div className="modal-panel surface-modal w-full max-w-[520px]">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 id="new-server-modal-title" className="font-display text-[var(--ink-primary)]">
                  {handoff
                    ? `Provisioning ${handoff.count === 1 ? "server" : `${handoff.count} servers`}`
                    : serverDrafts.length === 1
                      ? "New T3 Code server"
                      : "New T3 Code servers"}
                </h2>
                <p className="unbroken mt-1.5 text-[13px] text-[var(--ink-muted)]">
                  {handoff ? `Setting up access for ${handoff.assigneeEmail}` : activeTeam.name}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setNewServerOpen(false)}
                aria-label="Close modal (Escape)"
                title="Close (Esc)"
                className="btn-ghost size-8 cursor-pointer"
              >
                <CloseIcon />
              </button>
            </div>

            {handoff ? (
              <div className="mt-6 space-y-5">
                <p className="text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                  {handoff.emailed
                    ? "We will email sign-in instructions as soon as provisioning completes. You can also copy the handoff message below."
                    : "Share this message with your teammate to connect their phone or browser."}
                </p>
                {handoff.prorationDetail && (
                  <p className="font-mono text-xs text-[var(--ink-muted)]">
                    {handoff.prorationDetail}
                  </p>
                )}
                <pre className="surface-well max-h-[220px] overflow-auto whitespace-pre-wrap p-3.5 font-mono text-xs leading-relaxed text-[var(--ink-secondary)]">
                  {handoff.shareText}
                </pre>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => copyText("modal-handoff", handoff.shareText)}
                    className="btn-primary inline-flex h-10 cursor-pointer items-center gap-1.5 px-3.5 text-[13px]"
                  >
                    {copiedKey === "modal-handoff" ? (
                      <>
                        <CheckIcon className="h-3.5 w-3.5" />
                        <span>Copied invite</span>
                      </>
                    ) : (
                      <>
                        <CopyIcon className="h-3.5 w-3.5" />
                        <span>Copy invite message</span>
                      </>
                    )}
                  </button>
                  {handoff.count === 1 ? (
                    <button
                      type="button"
                      onClick={() => {
                        setNewServerOpen(false);
                        onOpenOnboarding({
                          id: handoff.onboardingId,
                          token: handoff.accessToken,
                        });
                      }}
                      className="btn-secondary h-10 cursor-pointer px-3.5 text-xs"
                    >
                      View setup
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setNewServerOpen(false)}
                      className="btn-secondary h-10 cursor-pointer px-3.5 text-xs"
                    >
                      Done
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <form
                onSubmit={(e) => void handleCreateServer(e)}
                className="provision-form mt-6"
                noValidate
              >
                {isTeamAdmin && (
                  <div
                    role="tablist"
                    aria-label="Provisioning target"
                    className="segmented grid grid-cols-2 gap-0.5"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={newServerMode === "self"}
                      onClick={() => setNewServerMode("self")}
                      className={`cursor-pointer font-medium ${
                        newServerMode === "self"
                          ? "tab-active"
                          : "rounded-[3px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      For myself
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={newServerMode === "teammate"}
                      onClick={() => setNewServerMode("teammate")}
                      className={`cursor-pointer font-medium ${
                        newServerMode === "teammate"
                          ? "tab-active"
                          : "rounded-[3px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      For teammates
                    </button>
                  </div>
                )}

                <div className="drafts space-y-4">
                  {serverDrafts.map((row, idx) => {
                    const teammate = newServerMode === "teammate";
                    const fieldId = `modal-handle-${row.id}`;
                    const emailId = `modal-assignee-${row.id}`;

                    const updateEmail = (email: string) => {
                      setServerDrafts((prev) =>
                        prev.map((item) =>
                          item.id === row.id
                            ? {
                                ...item,
                                assigneeEmail: email,
                                handle: item.handleEdited
                                  ? item.handle
                                  : suggestHandleFromEmail(email),
                              }
                            : item,
                        ),
                      );
                    };
                    return (
                      <div
                        key={row.id}
                        className={teammate && idx > 0 ? "hairline-t pt-4" : undefined}
                      >
                        <div className="flex h-6 items-center justify-between gap-2">
                          <label className="field-label" htmlFor={teammate ? emailId : fieldId}>
                            {teammate ? "Teammate email" : "Server address"}
                            {serverDrafts.length > 1 && (
                              <span className="ml-2 font-mono text-xs text-[var(--ink-muted)]">
                                {String(idx + 1).padStart(2, "0")}
                              </span>
                            )}
                          </label>
                          {serverDrafts.length > 1 && (
                            <button
                              type="button"
                              onClick={() =>
                                setServerDrafts((prev) => prev.filter((item) => item.id !== row.id))
                              }
                              aria-label={`Remove server ${idx + 1}`}
                              className="btn-ghost size-6 cursor-pointer"
                            >
                              <CloseIcon className="size-3.5" />
                            </button>
                          )}
                        </div>
                        {teammate && (
                          <>
                            <input
                              id={emailId}
                              type="email"
                              autoFocus={idx === serverDrafts.length - 1}
                              {...NO_AUTOFILL}
                              value={row.assigneeEmail}
                              onChange={(e) => {
                                updateEmail(e.target.value);
                                if (serverCreateError) setServerCreateError(null);
                              }}
                              placeholder="alex@acme.com"
                              className="field-input mt-1.5 h-10 w-full px-3 text-sm"
                            />
                            {idx === 0 && otherMembers.length > 0 && (
                              <div className="mt-2 flex flex-wrap gap-1.5">
                                {otherMembers.map((m) => (
                                  <button
                                    key={m.id}
                                    type="button"
                                    onClick={() => updateEmail(m.email)}
                                    className="chip-interactive"
                                  >
                                    {m.email}
                                  </button>
                                ))}
                              </div>
                            )}
                            <label htmlFor={fieldId} className="field-label mt-3 block">
                              Server address
                            </label>
                          </>
                        )}
                        <label
                          htmlFor={fieldId}
                          className="input-shell mt-1.5 flex h-10 cursor-text items-center px-3"
                        >
                          <GlobeIcon className="mr-2 size-4 text-[var(--ink-muted)]" />
                          <input
                            key={newServerMode}
                            autoCapitalize="none"
                            id={fieldId}
                            type="text"
                            autoFocus={!teammate && idx === serverDrafts.length - 1}
                            {...NO_AUTOFILL}
                            spellCheck={false}
                            value={row.handle}
                            maxLength={32}
                            onChange={(e) => {
                              const val = e.target.value.toLowerCase();
                              setServerDrafts((prev) =>
                                prev.map((item) =>
                                  item.id === row.id
                                    ? {
                                        ...item,
                                        handle: val,
                                        handleEdited: val.trim().length > 0,
                                      }
                                    : item,
                                ),
                              );
                              if (serverCreateError) setServerCreateError(null);
                            }}
                            placeholder={
                              teammate ? "alex" : idx === 0 ? "mystudio" : `team${idx + 1}`
                            }
                            className="min-w-0 flex-1 bg-transparent font-mono text-sm font-medium"
                          />
                          <span className="select-none font-mono text-[13px] text-[var(--ink-muted)]">
                            .turbostart.dev
                          </span>
                        </label>
                      </div>
                    );
                  })}
                </div>
                {serverDrafts.length < 10 && (
                  <button
                    type="button"
                    onClick={() => setServerDrafts((prev) => [...prev, makeDraftRow()])}
                    className="btn-ghost -mt-2.5 -ml-2 inline-flex h-8 cursor-pointer items-center gap-1.5 self-start px-2 text-[13px] leading-none"
                  >
                    <PlusIcon className="h-3.5 w-3.5" />
                    <span>Add another server</span>
                  </button>
                )}

                <div className="hairline-t space-y-3 pt-4">
                  {usingPromo ? (
                    <p className="text-[13px] text-[var(--ink-secondary)]">
                      Invite codes cover Agent servers.
                    </p>
                  ) : (
                    <MachinePicker
                      tier={newTier}
                      onChange={setNewTier}
                      disabled={serverCreateBusy}
                    />
                  )}
                  <div className="flex min-h-10 flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium tabular-nums">
                      {serverDrafts.length} {serverDrafts.length === 1 ? "server" : "servers"}
                      {!usingPromo && ` · $${newServersTotal}/mo`}
                    </span>
                    {!promoFieldVisible && (
                      <button
                        type="button"
                        onClick={() => setShowNewPromo(true)}
                        className="text-link cursor-pointer text-[13px]"
                      >
                        <span className="max-[370px]:hidden">Have an invite code?</span>
                        <span className="min-[370px]:hidden">Invite code?</span>
                      </button>
                    )}
                    {promoFieldVisible && (
                      <div className="min-w-0 flex-1 max-w-[56%]">
                        <label htmlFor="modal-new-promo" className="sr-only">
                          Invite code{canUseCheckout && " (optional)"}
                        </label>
                        <input
                          id="modal-new-promo"
                          type="text"
                          {...NO_AUTOFILL}
                          spellCheck={false}
                          value={newPromo}
                          onChange={(e) => setNewPromo(e.target.value.toUpperCase())}
                          autoFocus={canUseCheckout}
                          placeholder="Invite code"
                          className="field-input h-10 w-full px-3 font-mono text-sm"
                        />
                      </div>
                    )}
                  </div>
                  <p className="text-[13px] text-[var(--ink-muted)]">
                    {usingPromo
                      ? serverDrafts.length === 1
                        ? "Redeem your invite to start this server."
                        : "This code applies to every server in this order."
                      : activeTeam.hasStripeSubscription
                        ? `Your total will be $${monthlyTotal + newServersTotal}/mo before discounts and tax. Stripe will prorate the added cost for this month.`
                        : "Complete Stripe checkout to start hosting."}
                  </p>
                  {serverCreateError && (
                    <p role="alert" className="text-[13px] text-[var(--danger-fg)]">
                      {serverCreateError}
                    </p>
                  )}
                  <button
                    type="submit"
                    disabled={serverCreateBusy}
                    className="btn-primary h-11 w-full cursor-pointer px-3 text-sm disabled:opacity-60"
                  >
                    {usingPromo
                      ? "Redeem invite code"
                      : activeTeam.hasStripeSubscription
                        ? `Confirm $${newServersTotal}/mo`
                        : "Continue to checkout"}
                  </button>
                </div>
              </form>
            )}
          </div>
        </dialog>
      )}

      {newTeamOpen && (
        <dialog
          ref={showDialog}
          className="modal-backdrop fixed inset-0 flex h-dvh max-h-none w-full max-w-none items-center justify-center bg-black/40 p-4 text-inherit backdrop:bg-transparent"
          aria-labelledby="new-team-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setNewTeamOpen(false);
          }}
        >
          <div className="modal-panel surface-modal w-full max-w-[444px]">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 id="new-team-modal-title" className="font-display text-[var(--ink-primary)]">
                  Create workspace
                </h2>
                <p className="mt-2 text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                  Keep servers, teammates, and billing together in a separate workspace.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setNewTeamOpen(false)}
                aria-label="Close modal (Escape)"
                title="Close (Esc)"
                className="btn-ghost size-8 cursor-pointer"
              >
                <CloseIcon />
              </button>
            </div>

            <form onSubmit={(e) => void handleCreateTeam(e)} className="mt-6 space-y-5" noValidate>
              <div>
                <label htmlFor="modal-new-team-label" className="field-label block">
                  Workspace name
                </label>
                <input
                  id="modal-new-team-label"
                  name="workspace-label"
                  type="text"
                  autoFocus
                  {...NO_AUTOFILL}
                  value={newTeamName}
                  onChange={(e) => {
                    setNewTeamName(e.target.value);
                    if (teamError) setTeamError(null);
                  }}
                  placeholder="Acme Inc"
                  className="field-input mt-1.5 h-10 w-full px-3 text-sm text-[var(--ink-primary)]"
                />
              </div>

              <label className="flex cursor-pointer items-start gap-2.5 py-1 text-[13px]">
                <input
                  type="checkbox"
                  checked={newTeamSelfServe}
                  onChange={(e) => setNewTeamSelfServe(e.target.checked)}
                  className="mt-0.5 h-3.5 w-3.5 accent-[var(--ink-primary)]"
                />
                <span>
                  <span className="block font-medium text-[var(--ink-primary)]">
                    Let members create servers
                  </span>
                  <span className="mt-0.5 block text-xs text-[var(--ink-muted)]">
                    You can change this in Team & settings.
                  </span>
                </span>
              </label>

              {teamError && (
                <p role="alert" className="text-xs" style={{ color: "var(--danger-fg)" }}>
                  ! {teamError}
                </p>
              )}

              <div className="flex flex-wrap justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setNewTeamOpen(false)}
                  className="btn-secondary h-10 cursor-pointer px-3 text-xs"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={teamBusy}
                  className="btn-primary h-10 cursor-pointer px-4 text-[13px] disabled:opacity-60"
                >
                  Create workspace
                </button>
              </div>
            </form>
          </div>
        </dialog>
      )}

      {deleteTeamOpen && (
        <dialog
          ref={showDialog}
          className="modal-backdrop fixed inset-0 flex h-dvh max-h-none w-full max-w-none items-center justify-center bg-black/40 p-4 text-inherit backdrop:bg-transparent"
          aria-labelledby="delete-team-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setDeleteTeamOpen(false);
          }}
        >
          <div className="modal-panel surface-modal w-full max-w-[444px]">
            <div className="flex items-start justify-between gap-3">
              <h2 id="delete-team-modal-title" className="font-display text-[var(--ink-primary)]">
                Delete {activeTeam.name}?
              </h2>
              <button
                type="button"
                onClick={() => setDeleteTeamOpen(false)}
                aria-label="Close modal (Escape)"
                title="Close (Esc)"
                className="btn-ghost size-8 cursor-pointer"
              >
                <CloseIcon />
              </button>
            </div>
            <p className="mt-2 text-sm leading-relaxed text-[var(--ink-secondary)]">
              This permanently deletes the workspace and removes all members. You can’t undo this
              action.
            </p>
            <div className="mt-6 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteTeamOpen(false)}
                className="btn-secondary h-10 cursor-pointer px-3.5 text-xs"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmDeleteTeam()}
                className="btn-danger h-10 cursor-pointer px-4 text-xs"
              >
                Delete workspace
              </button>
            </div>
          </div>
        </dialog>
      )}

      {spinDownTarget && (
        <dialog
          ref={showDialog}
          className="modal-backdrop fixed inset-0 flex h-dvh max-h-none w-full max-w-none items-center justify-center bg-black/40 p-4 text-inherit backdrop:bg-transparent"
          aria-labelledby="spindown-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setSpinDownTarget(null);
          }}
        >
          <div className="modal-panel surface-modal w-full max-w-[444px]">
            <div className="flex items-start justify-between gap-3">
              <h2 id="spindown-modal-title" className="font-display text-[var(--ink-primary)]">
                {spinDownTarget.deletionPending ? "Finish deleting" : "Delete"}{" "}
                {spinDownTarget.handle}.turbostart.dev?
              </h2>
              <button
                type="button"
                onClick={() => setSpinDownTarget(null)}
                aria-label="Close modal (Escape)"
                title="Close (Esc)"
                className="btn-ghost size-8 cursor-pointer"
              >
                <CloseIcon />
              </button>
            </div>
            <p className="mt-2 text-sm leading-relaxed text-[var(--ink-secondary)]">
              {spinDownTarget.deletionPending
                ? "Billing has already stopped for this server. Retry removing its files and disk."
                : "This permanently deletes the server and its disk. If this server is on a paid plan, we’ll update your subscription."}
            </p>
            <div className="mt-6 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setSpinDownTarget(null)}
                className="btn-secondary h-10 cursor-pointer px-3.5 text-xs"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmSpinDown()}
                className="btn-danger h-10 cursor-pointer px-4 text-xs"
              >
                {spinDownTarget.deletionPending ? "Retry deletion" : "Delete server"}
              </button>
            </div>
          </div>
        </dialog>
      )}
    </section>
  );
}
