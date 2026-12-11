import { normalizeHandle, validateHandle } from "@turbostart/core";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type DashboardMember,
  type DashboardPayload,
  type DashboardServer,
  type DashboardServerAction,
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
  removeTeamMember,
  runServerAction,
  spinDownServer,
  updateTeamMemberRole,
  updateTeamSettings,
} from "../api.ts";
import { isEditableTarget } from "../keyboard.ts";
import {
  ActivityIcon,
  ArrowUpRightIcon,
  CheckIcon,
  CloseIcon,
  CopyIcon,
  CreditCardIcon,
  DotsIcon,
  DownloadIcon,
  HeartPulseIcon,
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
  const cleaned = normalizeHandle(local);
  return cleaned.length >= 3 ? cleaned.slice(0, 24) : "";
}

function ActivityBars24h({ series }: { readonly series: ReadonlyArray<ServerUsagePoint> }) {
  if (series.length === 0) return null;
  const maxCpu = Math.max(1, ...series.map((p) => p.cpuSeconds));
  const totalCpu = series.reduce((acc, p) => acc + p.cpuSeconds, 0);
  const width = 480;
  const height = 44;
  const gap = 3;
  const barWidth = Math.max(4, (width - gap * (series.length - 1)) / series.length);

  return (
    <div className="hairline-t col-span-2 pt-3 sm:col-span-4">
      <div className="mb-1.5 flex items-center justify-between gap-2 font-mono text-[11px] tabular-nums text-[var(--ink-muted)]">
        <span>24h compute activity</span>
        <span>{totalCpu.toFixed(1)} CPU-s</span>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-[44px] w-full overflow-visible"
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
              rx={2}
              fill={point.cpuSeconds > 0 ? "var(--signal)" : "var(--border-subtle)"}
              fillOpacity={point.cpuSeconds > 0 ? 0.85 : 0.65}
            >
              <title>{`${labelTime}: ${point.cpuSeconds} CPU-s`}</title>
            </rect>
          );
        })}
      </svg>
    </div>
  );
}

export function DashboardPage({
  onRequireLogin,
  onSignedOut,
  onOpenOnboarding,
}: DashboardPageProps) {
  const [data, setData] = useState<DashboardPayload | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedTeamSlug, setSelectedTeamSlug] = useState<string>("");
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
  const [newPromo, setNewPromo] = useState("");
  const [serverCreateBusy, setServerCreateBusy] = useState(false);
  const [serverCreateError, setServerCreateError] = useState<string | null>(null);
  const [handoff, setHandoff] = useState<ProvisionedHandoff | null>(null);

  const [spinDownTarget, setSpinDownTarget] = useState<DashboardServer | null>(null);
  const [deleteTeamOpen, setDeleteTeamOpen] = useState(false);
  const [deleteTeamBusy, setDeleteTeamBusy] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);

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
  const [pairingMap, setPairingMap] = useState<Record<string, PairingPanelState | undefined>>({});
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
  const [policyBusy, setPolicyBusy] = useState(false);

  const menuContainerRef = useRef<HTMLDivElement>(null);
  const handledConnectParamRef = useRef<string | null>(null);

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

  // Handle return from Stripe Checkout (?checkout=success&session_id=... or ?canceled=1).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const checkout = params.get("checkout");
    const sessionId = params.get("session_id");
    const canceled = params.get("canceled");
    if (checkout === "success" && sessionId) {
      window.history.replaceState({}, "", "/dashboard");
      setBanner({ ok: true, text: "Payment confirmed. Spinning up your servers…" });
      void completeCheckout(sessionId)
        .then(async (res) => {
          if (res.teamSlug) setSelectedTeamSlug(res.teamSlug);
          setBanner({
            ok: true,
            text: `Payment confirmed. Provisioning ${res.count} ${res.count === 1 ? "server" : "servers"} (${res.handles.join(", ")}).`,
          });
          await reload();
        })
        .catch((err) => {
          setBanner({
            ok: false,
            text: err instanceof Error ? err.message : "Could not finalize checkout.",
          });
        });
    } else if (canceled === "1") {
      window.history.replaceState({}, "", "/dashboard");
      setBanner({
        ok: true,
        text: "Checkout canceled. No servers were created and nothing was charged.",
      });
    }
  }, [reload]);

  useEffect(() => {
    if (!copiedKey) return;
    const t = window.setTimeout(() => setCopiedKey(null), 1500);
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
      setNewServerMode(mode);
      setServerDrafts([makeDraftRow(email)]);
      setNewPromo("");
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
      setTeamError("Enter a team name (at least 2 characters).");
      return;
    }
    setTeamBusy(true);
    setTeamError(null);
    try {
      const created = await createTeam(trimmed, { membersCanProvision: newTeamSelfServe });
      setNewTeamName("");
      setNewTeamOpen(false);
      await reload();
      setSelectedTeamSlug(created.slug);
      setActiveTab("servers");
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
            : `Server #${i + 1}: use 3 to 32 lowercase letters, numbers, or hyphens.`,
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

    setServerCreateBusy(true);
    setServerCreateError(null);
    try {
      const res = await createTeamServer(activeTeam.slug, {
        servers: prepared,
        sendInvite: newServerMode === "teammate",
        promoCode: newPromo.trim() || undefined,
        confirmProration: Boolean(activeTeam.hasStripeSubscription),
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
        await reload();
        return;
      }

      setNewServerOpen(false);
      if (prepared.length > 1) {
        setBanner({
          ok: true,
          text: `Provisioning ${prepared.length} servers (${prepared.map((p) => p.handle).join(", ")}). They will appear live in ~8 seconds.`,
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
    try {
      const result = await runServerAction(handle, action, {
        recipientEmail: options?.recipientEmail,
        transferOwnership: options?.transferOwnership,
      });
      if (!options?.openWebAfterPair) {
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
      }
      if (result.metrics) {
        setMetricsMap((prev) => ({ ...prev, [handle]: result.metrics }));
      }
      if (result.t3Version || result.status || result.invite?.transferred) {
        await reload();
      }
    } catch (err) {
      setRowNotice((prev) => ({
        ...prev,
        [handle]: { ok: false, text: err instanceof Error ? err.message : "Action failed." },
      }));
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
    if (mode === "qr" && !pairingMap[server.handle]) {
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
        setBanner({
          ok: true,
          text: `Ready to connect to ${target.handle}.turbostart.dev. Open the web app or scan the QR code below.`,
        });
        break;
      }
    }
    window.history.replaceState({}, "", "/dashboard");
  }, [data]);

  async function handleConfirmSpinDown() {
    if (!spinDownTarget) return;
    const handle = spinDownTarget.handle;
    if (busyMap[handle]) return;
    setBusyMap((prev) => ({ ...prev, [handle]: "delete" }));
    try {
      const result = await spinDownServer(handle);
      setSpinDownTarget(null);
      setBanner({
        ok: true,
        text: `Spun down ${result.handle}.turbostart.dev. ${result.proration.detail}`,
      });
      await reload();
    } catch (err) {
      setBanner({
        ok: false,
        text: err instanceof Error ? err.message : "Could not spin down server.",
      });
      setSpinDownTarget(null);
    } finally {
      setBusyMap((prev) => ({ ...prev, [handle]: undefined }));
    }
  }

  async function handleSetProvisioningPolicy(nextValue: boolean) {
    if (!activeTeam || !isTeamAdmin || policyBusy || activeTeam.membersCanProvision === nextValue) {
      return;
    }
    setPolicyBusy(true);
    setData((prev) =>
      prev
        ? {
            ...prev,
            teams: prev.teams.map((t) =>
              t.slug === activeTeam.slug
                ? { ...t, membersCanProvision: nextValue, canProvision: true }
                : t,
            ),
          }
        : prev,
    );
    try {
      await updateTeamSettings(activeTeam.slug, { membersCanProvision: nextValue });
      setBanner({
        ok: true,
        text: nextValue
          ? "Updated policy: team members can now spin up their own servers."
          : "Updated policy: only owners and admins can spin up new servers.",
      });
    } catch (err) {
      setBanner({
        ok: false,
        text: err instanceof Error ? err.message : "Could not update team policy.",
      });
      await reload();
    } finally {
      setPolicyBusy(false);
    }
  }

  async function handleRenameTeam(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!activeTeam || !isTeamAdmin || renameBusy) return;
    const trimmed = renameDraft.trim();
    if (trimmed.length < 2 || trimmed === activeTeam.name) return;
    setRenameBusy(true);
    try {
      await updateTeamSettings(activeTeam.slug, { name: trimmed });
      setBanner({ ok: true, text: `Renamed team to ${trimmed}.` });
      await reload();
    } catch (err) {
      setBanner({
        ok: false,
        text: err instanceof Error ? err.message : "Could not rename team.",
      });
    } finally {
      setRenameBusy(false);
    }
  }

  async function handleConfirmDeleteTeam() {
    if (!activeTeam || !isTeamOwner || deleteTeamBusy) return;
    setDeleteTeamBusy(true);
    try {
      const deletedName = activeTeam.name;
      await deleteTeam(activeTeam.slug);
      setDeleteTeamOpen(false);
      setActiveTab("servers");
      setSelectedTeamSlug("");
      setBanner({ ok: true, text: `Deleted team "${deletedName}".` });
      await reload();
    } catch (err) {
      setDeleteTeamOpen(false);
      setBanner({
        ok: false,
        text: err instanceof Error ? err.message : "Could not delete team.",
      });
    } finally {
      setDeleteTeamBusy(false);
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
      await reload();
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
    try {
      await updateTeamMemberRole(activeTeam.slug, member.id, nextRole);
      setBanner({ ok: true, text: `Updated ${member.email} to ${nextRole}.` });
      await reload();
    } catch (err) {
      setBanner({
        ok: false,
        text: err instanceof Error ? err.message : "Could not update member role.",
      });
    }
  }

  async function handleRemoveMember(member: DashboardMember) {
    if (!activeTeam) return;
    setOpenMemberMenuId(null);
    try {
      await removeTeamMember(activeTeam.slug, member.id);
      setBanner({ ok: true, text: `Removed ${member.email} from ${activeTeam.name}.` });
      await reload();
    } catch (err) {
      setBanner({
        ok: false,
        text: err instanceof Error ? err.message : "Could not remove member.",
      });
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

  if (!data && !loadError) {
    return (
      <section className="pt-10 pb-16 sm:pt-12">
        <div className="surface-card flex h-[72px] items-center gap-3 px-6">
          <span className="spinner-ring shrink-0" aria-hidden="true" />
          <span className="text-[14px] text-[var(--ink-secondary)]">Loading workspace…</span>
        </div>
      </section>
    );
  }

  if (loadError || !data || !activeTeam) {
    return (
      <section className="pt-10 pb-16 sm:pt-12">
        <div className="surface-card p-6">
          <h1 className="text-[19px] font-semibold text-[var(--ink-primary)]">
            Could not load dashboard.
          </h1>
          <p className="mt-2 text-[14px] text-[var(--ink-secondary)]">
            {loadError ?? "No workspace found."}
          </p>
        </div>
      </section>
    );
  }

  const runningCount = activeTeam.servers.filter((s) => s.status === "running").length;
  const sleepingCount = activeTeam.servers.filter((s) => s.status === "sleeping").length;
  const monthlyTotal = activeTeam.servers.length * 9;
  const otherMembers = activeTeam.members.filter((m) => m.email !== data.account.email);

  return (
    <section ref={menuContainerRef} className="pt-8 pb-16 sm:pt-10">
      {/* Workspace switcher & account strip */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label="Teams"
            className="segmented inline-flex flex-wrap items-center gap-0.5"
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
                  className={`h-7 cursor-pointer rounded-[var(--r-micro)] px-2.5 text-[13px] font-medium transition-[color,background-color] duration-150 ${
                    selected
                      ? "tab-active"
                      : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  {team.name}
                  <span className="ml-1.5 font-mono text-[11px] tabular-nums opacity-60">
                    {team.servers.length}
                  </span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => {
              setNewTeamName("");
              setNewTeamSelfServe(true);
              setTeamError(null);
              setNewTeamOpen(true);
            }}
            aria-label="Create new team"
            title="New team"
            className="btn-secondary flex h-8 w-8 cursor-pointer items-center justify-center"
          >
            <PlusIcon />
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="hidden font-mono text-[12px] text-[var(--ink-muted)] sm:inline">
            {data.account.email}
          </span>
          <button
            type="button"
            disabled={billingBusy}
            onClick={() => void handleBillingPortal()}
            className="btn-ghost inline-flex h-8 cursor-pointer items-center gap-1.5 px-2.5 text-[13px] disabled:opacity-60"
          >
            <CreditCardIcon />
            <span>{billingBusy ? "Opening…" : "Billing"}</span>
          </button>
          <button
            type="button"
            onClick={() => void handleSignOut()}
            aria-label="Sign out"
            title="Sign out"
            className="btn-ghost flex h-8 w-8 cursor-pointer items-center justify-center"
          >
            <LogOutIcon />
          </button>
        </div>
      </div>

      {/* Team header + single primary CTA */}
      <div className="mt-7 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[24px] leading-[1.15] font-semibold tracking-[-0.025em] text-[var(--ink-primary)]">
            {activeTeam.name}
          </h1>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] tabular-nums text-[var(--ink-secondary)]">
            <span>
              {activeTeam.servers.length === 0
                ? "No servers yet"
                : `${activeTeam.servers.length} ${activeTeam.servers.length === 1 ? "server" : "servers"}`}
            </span>
            {activeTeam.servers.length > 0 && (
              <>
                <span aria-hidden="true" className="text-[var(--border-strong)]">
                  ·
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className="h-1.5 w-1.5 rounded-full"
                    style={{
                      backgroundColor: runningCount > 0 ? "var(--signal)" : "var(--ink-muted)",
                    }}
                  />
                  {runningCount} running
                  {sleepingCount > 0 ? `, ${sleepingCount} sleeping` : ""}
                </span>
                <span aria-hidden="true" className="text-[var(--border-strong)]">
                  ·
                </span>
                <span className="font-mono text-[12px] text-[var(--ink-muted)]">
                  ${monthlyTotal}/mo
                </span>
              </>
            )}
            <span aria-hidden="true" className="text-[var(--border-strong)]">
              ·
            </span>
            {isTeamAdmin ? (
              <button
                type="button"
                onClick={() => setActiveTab("team")}
                title="Change team provisioning policy"
                className="badge-micro cursor-pointer transition-[color,background-color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
              >
                {activeTeam.membersCanProvision ? "Members self-serve" : "Admin-provisioned"}
              </button>
            ) : (
              <span className="text-[var(--ink-muted)]">
                {activeTeam.membersCanProvision ? "Members self-serve" : "Admin-provisioned"}
              </span>
            )}
          </div>
        </div>

        {activeTeam.canProvision ? (
          <button
            type="button"
            onClick={() => openNewServerModal()}
            className="btn-primary inline-flex h-9 cursor-pointer items-center gap-2 px-3.5 text-[13px]"
          >
            <PlusIcon />
            <span>New server</span>
            <kbd className="hidden rounded-[var(--r-micro)] bg-white/15 px-1.5 py-0.5 font-mono text-[10px] leading-none pointer-fine:inline-block">
              N
            </kbd>
          </button>
        ) : (
          <span className="surface-well px-3 py-1.5 text-[12px] text-[var(--ink-muted)]">
            Ask a team admin to spin up a server
          </span>
        )}
      </div>

      {/* Sub-navigation: Servers / Team */}
      <div className="hairline-b mt-6 flex items-center gap-5">
        <button
          type="button"
          onClick={() => setActiveTab("servers")}
          className={`relative -mb-px inline-flex cursor-pointer items-center gap-2 border-b-2 pb-2.5 text-[13px] font-medium transition-[color,border-color] duration-150 ${
            activeTab === "servers"
              ? "border-[var(--ink-primary)] text-[var(--ink-primary)]"
              : "border-transparent text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
          }`}
        >
          <ServerIcon className="h-3.5 w-3.5" />
          <span>Servers</span>
          <span className="font-mono text-[11px] tabular-nums opacity-65">
            {activeTeam.servers.length}
          </span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("team")}
          className={`relative -mb-px inline-flex cursor-pointer items-center gap-2 border-b-2 pb-2.5 text-[13px] font-medium transition-[color,border-color] duration-150 ${
            activeTab === "team"
              ? "border-[var(--ink-primary)] text-[var(--ink-primary)]"
              : "border-transparent text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
          }`}
        >
          <UsersIcon className="h-3.5 w-3.5" />
          <span>Team &amp; settings</span>
          <span className="font-mono text-[11px] tabular-nums opacity-65">
            {activeTeam.members.length}
          </span>
        </button>
      </div>

      {banner && (
        <div
          role="status"
          className="surface-well mt-4 flex items-center justify-between gap-3 px-4 py-2.5 text-[13px]"
          style={{ color: banner.ok ? "var(--ink-primary)" : "var(--danger)" }}
        >
          <span>{banner.text}</span>
          <button
            type="button"
            onClick={() => setBanner(null)}
            aria-label="Dismiss message"
            className="btn-ghost flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center"
          >
            <CloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* SERVERS VIEW */}
      {activeTab === "servers" && (
        <div className="mt-5">
          {activeTeam.servers.length === 0 ? (
            <div className="surface-card flex flex-col items-center justify-center px-6 py-12 text-center">
              <p className="text-[15px] font-medium text-[var(--ink-primary)]">
                No servers in {activeTeam.name} yet.
              </p>
              <p className="mt-1.5 max-w-[42ch] text-[13px] text-[var(--ink-secondary)]">
                {activeTeam.canProvision
                  ? "Spin up an isolated T3 Code server for yourself or send one directly to a teammate in under 10 seconds."
                  : "When a team admin assigns a server to you, it will appear right here."}
              </p>
              {activeTeam.canProvision && (
                <div className="mt-5 flex flex-wrap justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => openNewServerModal({ mode: "self" })}
                    className="btn-primary inline-flex h-9 cursor-pointer items-center gap-1.5 px-3.5 text-[13px]"
                  >
                    <PlusIcon />
                    <span>Spin up a server</span>
                  </button>
                  {isTeamAdmin && (
                    <button
                      type="button"
                      onClick={() => openNewServerModal({ mode: "teammate" })}
                      className="btn-secondary inline-flex h-9 cursor-pointer items-center gap-1.5 px-3.5 text-[13px]"
                    >
                      <SendIcon className="h-3.5 w-3.5" />
                      <span>Send to a teammate</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="surface-card">
              {/* Crisp column header */}
              <div className="hairline-b hidden grid-cols-[minmax(0,1.2fr)_minmax(0,0.9fr)_auto] items-center gap-4 rounded-t-[var(--r-panel)] bg-[var(--surface-recessed)]/55 px-5 py-2 font-mono text-[11px] uppercase tracking-[0.04em] text-[var(--ink-muted)] md:grid">
                <span>Server</span>
                <span>Assigned to</span>
                <span className="text-right">Actions</span>
              </div>

              {activeTeam.servers.map((server, idx) => {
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
                const specsLabel = server.specs
                  ? `${server.specs.cpus} vCPU · ${server.specs.ramGb} GB`
                  : "8 vCPU · 4 GB";
                const assignedEmail = server.ownerEmail ?? data.account.email;
                const isAssignedToMe =
                  assignedEmail.toLowerCase() === data.account.email.toLowerCase();

                return (
                  <div key={server.id} className={idx > 0 ? "hairline-t" : ""}>
                    <div className="grid grid-cols-1 gap-3 px-4 py-3.5 sm:px-5 md:grid-cols-[minmax(0,1.2fr)_minmax(0,0.9fr)_auto] md:items-center md:gap-4">
                      {/* Column 1: status, address, specs */}
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span
                            title={
                              isRunning
                                ? "Running"
                                : isSleeping
                                  ? "Sleeping (auto-wakes on connect)"
                                  : server.status
                            }
                            className="inline-block h-2 w-2 shrink-0 rounded-full"
                            style={{
                              backgroundColor: isRunning
                                ? "var(--signal)"
                                : server.status === "error"
                                  ? "var(--danger)"
                                  : "transparent",
                              boxShadow:
                                !isRunning && server.status !== "error"
                                  ? "inset 0 0 0 1.5px var(--ink-muted)"
                                  : undefined,
                            }}
                          />
                          <span className="truncate font-mono text-[13.5px] font-medium text-[var(--ink-primary)]">
                            {server.handle}.turbostart.dev
                          </span>
                          <button
                            type="button"
                            onClick={() => copyText(`url-${server.handle}`, server.publicUrl)}
                            aria-label={`Copy ${server.publicUrl}`}
                            title="Copy URL"
                            className="btn-ghost flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[var(--r-micro)]"
                          >
                            {copiedKey === `url-${server.handle}` ? (
                              <CheckIcon className="h-3 w-3 text-[var(--signal)]" />
                            ) : (
                              <CopyIcon className="h-3 w-3" />
                            )}
                          </button>
                        </div>

                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-4 text-[12px] tabular-nums text-[var(--ink-muted)]">
                          {isLive ? (
                            <button
                              type="button"
                              onClick={() => toggleServerDrawer(server, "metrics")}
                              className="cursor-pointer bg-transparent p-0 text-left text-[12px] text-[var(--ink-muted)] transition-[color] duration-150 hover:text-[var(--ink-primary)]"
                            >
                              {isRunning ? "Running" : "Sleeping"} · {specsLabel}
                              {server.t3Version ? ` · ${server.t3Version}` : ""}
                            </button>
                          ) : (
                            <span>
                              {server.status === "error" ? "Setup failed" : "Provisioning…"} ·{" "}
                              {specsLabel}
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Column 2: Assigned user (always visible, clickable for admins to reassign/send) */}
                      <div className="flex min-w-0 items-center gap-1.5 pl-4 md:pl-0">
                        <span className="text-[11.5px] text-[var(--ink-muted)] md:hidden">
                          Assigned:
                        </span>
                        {isLive && isTeamAdmin ? (
                          <button
                            type="button"
                            onClick={() => toggleServerDrawer(server, "send")}
                            title="Reassign or email invite"
                            className="group inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-[var(--r-micro)] px-1.5 py-0.5 text-left transition-[background-color] duration-150 hover:bg-[var(--surface-hover)]"
                          >
                            <span className="truncate font-mono text-[12.5px] text-[var(--ink-secondary)] group-hover:text-[var(--ink-primary)]">
                              {assignedEmail}
                            </span>
                            {isAssignedToMe && <span className="badge-micro shrink-0">you</span>}
                          </button>
                        ) : (
                          <span className="inline-flex max-w-full items-center gap-1.5">
                            <span className="truncate font-mono text-[12.5px] text-[var(--ink-secondary)]">
                              {assignedEmail}
                            </span>
                            {isAssignedToMe && <span className="badge-micro shrink-0">you</span>}
                          </span>
                        )}
                      </div>

                      {/* Column 3: clean 4-control action cluster */}
                      {!isLive && server.onboardingId && server.onboardingToken ? (
                        <div className="flex items-center justify-end gap-2 pl-4 md:pl-0">
                          <button
                            type="button"
                            onClick={() =>
                              onOpenOnboarding({
                                id: server.onboardingId!,
                                token: server.onboardingToken!,
                              })
                            }
                            className="btn-primary h-8 cursor-pointer px-3 text-[13px]"
                          >
                            View setup
                          </button>
                        </div>
                      ) : (
                        <div
                          data-menu-root
                          className="relative flex items-center justify-start gap-1.5 pl-4 md:justify-end md:pl-0"
                        >
                          <button
                            type="button"
                            disabled={Boolean(busy)}
                            onClick={() =>
                              void handleServerAction(server.handle, "pair", {
                                openWebAfterPair: true,
                              })
                            }
                            className="btn-primary inline-flex h-8 cursor-pointer items-center gap-1.5 pr-2.5 pl-3 text-[13px] disabled:opacity-60"
                          >
                            <span>{busy === "pair" ? "Opening…" : "Open"}</span>
                            <ArrowUpRightIcon />
                          </button>

                          <button
                            type="button"
                            disabled={Boolean(busy)}
                            onClick={() => toggleServerDrawer(server, "qr")}
                            aria-label="Pair phone QR code"
                            aria-expanded={drawer === "qr"}
                            title="Phone QR"
                            className={`flex h-8 w-8 cursor-pointer items-center justify-center disabled:opacity-60 ${
                              drawer === "qr" ? "tab-active" : "btn-ghost"
                            }`}
                          >
                            <QrIcon />
                          </button>

                          <button
                            type="button"
                            disabled={Boolean(busy)}
                            onClick={() => toggleServerDrawer(server, "send")}
                            aria-label="Send or reassign server"
                            aria-expanded={drawer === "send"}
                            title="Send / assign"
                            className={`flex h-8 w-8 cursor-pointer items-center justify-center disabled:opacity-60 ${
                              drawer === "send" ? "tab-active" : "btn-ghost"
                            }`}
                          >
                            <SendIcon />
                          </button>

                          <button
                            type="button"
                            disabled={Boolean(busy)}
                            onClick={() =>
                              setOpenMenuHandle((prev) =>
                                prev === server.handle ? null : server.handle,
                              )
                            }
                            aria-label="More server actions"
                            aria-expanded={menuOpen}
                            title="More actions"
                            className={`flex h-8 w-8 cursor-pointer items-center justify-center disabled:opacity-60 ${
                              menuOpen ? "tab-active" : "btn-ghost"
                            }`}
                          >
                            {busy && busy !== "pair" ? (
                              <span className="spinner-ring" aria-hidden="true" />
                            ) : (
                              <DotsIcon />
                            )}
                          </button>

                          {menuOpen && (
                            <div
                              role="menu"
                              className="surface-menu absolute top-[38px] right-0 z-[150] w-[208px] p-1 text-[13px]"
                            >
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setOpenMenuHandle(null);
                                  toggleServerDrawer(server, "metrics");
                                }}
                                className="btn-ghost flex w-full cursor-pointer items-center gap-2.5 rounded-[var(--r-micro)] px-2.5 py-1.5 text-left text-[var(--ink-primary)]"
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
                                className="btn-ghost flex w-full cursor-pointer items-center gap-2.5 rounded-[var(--r-micro)] px-2.5 py-1.5 text-left text-[var(--ink-primary)]"
                              >
                                {isSleeping ? <PlayIcon /> : <PauseIcon />}
                                <span>{isSleeping ? "Wake server" : "Pause server"}</span>
                              </button>

                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => void handleServerAction(server.handle, "health")}
                                className="btn-ghost flex w-full cursor-pointer items-center gap-2.5 rounded-[var(--r-micro)] px-2.5 py-1.5 text-left text-[var(--ink-primary)]"
                              >
                                <HeartPulseIcon />
                                <span>Check health</span>
                              </button>

                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => void handleServerAction(server.handle, "restart")}
                                className="btn-ghost flex w-full cursor-pointer items-center gap-2.5 rounded-[var(--r-micro)] px-2.5 py-1.5 text-left text-[var(--ink-primary)]"
                              >
                                <RefreshIcon />
                                <span>Restart T3 Code</span>
                              </button>

                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => void handleServerAction(server.handle, "update")}
                                className="btn-ghost flex w-full cursor-pointer items-center gap-2.5 rounded-[var(--r-micro)] px-2.5 py-1.5 text-left text-[var(--ink-primary)]"
                              >
                                <DownloadIcon />
                                <span>Update T3 Code</span>
                              </button>

                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => void handleServerAction(server.handle, "rollback")}
                                className="btn-ghost flex w-full cursor-pointer items-center gap-2.5 rounded-[var(--r-micro)] px-2.5 py-1.5 text-left text-[var(--ink-primary)]"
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
                                className="btn-ghost flex w-full cursor-pointer items-center gap-2.5 rounded-[var(--r-micro)] px-2.5 py-1.5 text-left"
                                style={{ color: "var(--danger)" }}
                              >
                                <TrashIcon />
                                <span>Spin down…</span>
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Inline action feedback */}
                    {notice && (
                      <div className="px-4 pb-3 sm:px-5">
                        <p
                          role="status"
                          className="pl-4 font-mono text-[12px] tabular-nums"
                          style={{ color: notice.ok ? "var(--signal)" : "var(--danger)" }}
                        >
                          {notice.text}
                        </p>
                      </div>
                    )}

                    {/* Expandable QR / Connect drawer */}
                    {drawer === "qr" && (
                      <div className="px-4 pb-4 sm:px-5">
                        <div className="surface-well flex flex-col gap-5 p-4 sm:flex-row sm:items-center">
                          {pairing ? (
                            <>
                              <QrCode value={pairing.pairUrl} size={136} />
                              <div className="min-w-0 flex-1 space-y-2">
                                <p className="text-[14px] font-medium text-[var(--ink-primary)]">
                                  Pair with the official T3&nbsp;Code app
                                </p>
                                <p className="text-[13px] text-[var(--ink-secondary)]">
                                  One-time link valid for 30 minutes. Open in your browser, tap for
                                  mobile, or scan with your phone camera.
                                </p>
                                <div className="flex flex-wrap gap-2 pt-0.5">
                                  <a
                                    href={pairing.pairUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="btn-primary inline-flex h-8 items-center gap-1.5 px-3 text-[13px] no-underline"
                                  >
                                    <span>Open web app</span>
                                    <ArrowUpRightIcon />
                                  </a>
                                  <a
                                    href={pairing.mobileAppLink}
                                    className="btn-secondary inline-flex h-8 items-center px-3 text-[13px] no-underline"
                                  >
                                    Open mobile app
                                  </a>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      copyText(`pair-${server.handle}`, pairing.pairUrl)
                                    }
                                    className="btn-secondary h-8 cursor-pointer px-3 text-[13px]"
                                  >
                                    {copiedKey === `pair-${server.handle}`
                                      ? "Copied link"
                                      : "Copy pair link"}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={Boolean(busy)}
                                    onClick={() => void handleServerAction(server.handle, "pair")}
                                    className="btn-ghost h-8 cursor-pointer px-2.5 text-[13px]"
                                  >
                                    Refresh QR
                                  </button>
                                </div>
                              </div>
                            </>
                          ) : (
                            <div className="flex items-center gap-2.5 py-3 text-[13px] text-[var(--ink-secondary)]">
                              <span className="spinner-ring" aria-hidden="true" />
                              <span>Minting a fresh pairing code…</span>
                            </div>
                          )}
                        </div>
                      </div>
                    )}

                    {/* Expandable Send / Reassign drawer */}
                    {drawer === "send" && (
                      <div className="px-4 pb-4 sm:px-5">
                        <div className="surface-well p-4">
                          <form
                            onSubmit={(e) => {
                              e.preventDefault();
                              void handleServerAction(server.handle, "invite", {
                                recipientEmail:
                                  sendEmailDraft[server.handle]?.trim() || server.ownerEmail,
                                transferOwnership: Boolean(sendTransferDraft[server.handle]),
                              });
                            }}
                            className="space-y-3"
                          >
                            <div className="flex flex-wrap items-end gap-2.5">
                              <div className="min-w-[220px] flex-1">
                                <label
                                  htmlFor={`send-email-${server.handle}`}
                                  className="block text-[12px] font-medium text-[var(--ink-primary)]"
                                >
                                  Send sign-in link or reassign server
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
                                  className="field-input mt-1 h-9 w-full bg-[var(--surface-elevated)] px-3 text-base text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 pointer-fine:text-[13px]"
                                />
                              </div>

                              <button
                                type="submit"
                                disabled={Boolean(busy)}
                                className="btn-primary h-9 cursor-pointer px-3.5 text-[13px] disabled:opacity-60"
                              >
                                {busy === "invite"
                                  ? "Sending…"
                                  : data.emailDeliveryConfigured
                                    ? "Send invite"
                                    : "Create invite link"}
                              </button>
                            </div>

                            {otherMembers.length > 0 && (
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="text-[11px] text-[var(--ink-muted)]">Team:</span>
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
                                    className="badge-micro cursor-pointer bg-[var(--surface-elevated)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                                  >
                                    {m.email}
                                  </button>
                                ))}
                              </div>
                            )}

                            {isTeamAdmin && (
                              <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] text-[var(--ink-secondary)]">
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
                                  className="mb-2.5 text-[12px]"
                                  style={{ color: "var(--danger)" }}
                                >
                                  Email failed: {invite.emailError}. Copy the invite message below
                                  instead.
                                </p>
                              )}
                              <pre className="overflow-x-auto whitespace-pre-wrap rounded-[var(--r-control)] border border-[var(--border-subtle)] bg-[var(--surface-elevated)] p-3 font-mono text-[11.5px] leading-[1.55] text-[var(--ink-secondary)]">
                                {invite.shareText}
                              </pre>
                              <div className="mt-2.5 flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() =>
                                    copyText(`share-${server.handle}`, invite.shareText)
                                  }
                                  className="btn-secondary inline-flex h-8 cursor-pointer items-center gap-1.5 px-2.5 text-[12px]"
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
                      </div>
                    )}

                    {/* Expandable Live Metrics drawer (customer-safe operational stats only) */}
                    {drawer === "metrics" && (
                      <div className="px-4 pb-4 sm:px-5">
                        <div className="surface-well p-4">
                          {metrics ? (
                            <div className="grid grid-cols-2 gap-3 text-[12px] sm:grid-cols-4">
                              <div>
                                <div className="text-[var(--ink-muted)]">CPU / Load</div>
                                <div className="mt-0.5 font-mono font-medium tabular-nums text-[var(--ink-primary)]">
                                  {metrics.cpus} vCPU · {metrics.loadAvg.split(" ")[0] ?? "0"}
                                </div>
                              </div>
                              <div>
                                <div className="text-[var(--ink-muted)]">Memory (T3)</div>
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
                                <div className="text-[var(--ink-muted)]">Uptime</div>
                                <div className="mt-0.5 font-mono font-medium tabular-nums text-[var(--ink-primary)]">
                                  {formatUptime(metrics.uptimeSeconds)}
                                </div>
                              </div>

                              {metrics.usage?.series24h && metrics.usage.series24h.length > 0 && (
                                <ActivityBars24h series={metrics.usage.series24h} />
                              )}

                              <div className="col-span-2 flex justify-end sm:col-span-4">
                                <button
                                  type="button"
                                  disabled={Boolean(busy)}
                                  onClick={() => void handleServerAction(server.handle, "metrics")}
                                  className="btn-ghost inline-flex h-7 cursor-pointer items-center gap-1.5 px-2 text-[12px]"
                                >
                                  <RefreshIcon className="h-3 w-3" />
                                  <span>{busy === "metrics" ? "Refreshing…" : "Refresh"}</span>
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="flex items-center gap-2.5 py-2 text-[13px] text-[var(--ink-secondary)]">
                              <span className="spinner-ring" aria-hidden="true" />
                              <span>Checking live server metrics…</span>
                            </div>
                          )}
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

      {/* TEAM & SETTINGS VIEW */}
      {activeTab === "team" && (
        <div className="mt-5 space-y-5">
          {/* Provisioning policy selector */}
          <div className="surface-card flex flex-col justify-between gap-4 p-5 sm:flex-row sm:items-center">
            <div className="max-w-[50ch]">
              <h2 className="text-[14px] font-semibold text-[var(--ink-primary)]">
                Server provisioning mode
              </h2>
              <p className="mt-1 text-[13px] leading-[1.5] text-[var(--ink-secondary)]">
                {activeTeam.membersCanProvision
                  ? "Members can sign in and spin up their own T3 Code servers under this team's billing."
                  : "Only owners and admins can spin up new servers and send them to teammates."}
              </p>
            </div>

            <div
              role="radiogroup"
              aria-label="Server provisioning mode"
              className="segmented inline-grid shrink-0 grid-cols-2 gap-0.5"
            >
              <button
                type="button"
                role="radio"
                aria-checked={!activeTeam.membersCanProvision}
                disabled={!isTeamAdmin || policyBusy}
                onClick={() => void handleSetProvisioningPolicy(false)}
                className={`h-7 rounded-[var(--r-micro)] px-3 text-[12.5px] font-medium whitespace-nowrap transition-[color,background-color] duration-150 ${
                  !activeTeam.membersCanProvision
                    ? "tab-active"
                    : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                } ${isTeamAdmin ? "cursor-pointer" : "cursor-not-allowed opacity-60"}`}
              >
                Admin-provisioned
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={activeTeam.membersCanProvision}
                disabled={!isTeamAdmin || policyBusy}
                onClick={() => void handleSetProvisioningPolicy(true)}
                className={`h-7 rounded-[var(--r-micro)] px-3 text-[12.5px] font-medium whitespace-nowrap transition-[color,background-color] duration-150 ${
                  activeTeam.membersCanProvision
                    ? "tab-active"
                    : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                } ${isTeamAdmin ? "cursor-pointer" : "cursor-not-allowed opacity-60"}`}
              >
                Members self-serve
              </button>
            </div>
          </div>

          {/* Add teammate + Members list (with exact assigned servers per member) */}
          <div className="surface-card">
            {isTeamAdmin && (
              <div className="hairline-b p-4 sm:px-5">
                <form
                  onSubmit={(e) => void handleAddMember(e)}
                  className="flex flex-wrap items-end gap-2.5"
                >
                  <div className="min-w-[210px] flex-1">
                    <label
                      htmlFor="add-member-email"
                      className="block text-[12px] font-medium text-[var(--ink-primary)]"
                    >
                      Add teammate to {activeTeam.name}
                    </label>
                    <input
                      id="add-member-email"
                      type="email"
                      {...NO_AUTOFILL}
                      value={memberEmailInput}
                      onChange={(e) => setMemberEmailInput(e.target.value)}
                      placeholder="alex@acme.com"
                      className="field-input mt-1 h-9 w-full bg-[var(--surface-canvas)] px-3 text-base text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 pointer-fine:text-[13px]"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="add-member-role"
                      className="block text-[12px] font-medium text-[var(--ink-primary)]"
                    >
                      Role
                    </label>
                    <select
                      id="add-member-role"
                      value={memberRoleInput}
                      onChange={(e) => setMemberRoleInput(e.target.value as "member" | "admin")}
                      className="field-input mt-1 h-9 bg-[var(--surface-canvas)] px-2.5 text-[13px] text-[var(--ink-primary)]"
                    >
                      <option value="member">Member</option>
                      <option value="admin">Admin</option>
                    </select>
                  </div>

                  <button
                    type="submit"
                    disabled={memberBusy}
                    className="btn-primary h-9 cursor-pointer px-3.5 text-[13px] disabled:opacity-60"
                  >
                    {memberBusy ? "Adding…" : "Add member"}
                  </button>
                </form>

                {memberInviteShare && (
                  <div className="surface-well mt-3 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span
                        className="text-[12.5px]"
                        style={{
                          color: memberInviteShare.emailError
                            ? "var(--danger)"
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
                          className="btn-secondary h-7 cursor-pointer px-2.5 text-[12px]"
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
                          className="btn-primary h-7 cursor-pointer px-2.5 text-[12px]"
                        >
                          Spin up server for them
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            {activeTeam.members.map((member, idx) => {
              const isSelf = member.email === data.account.email;
              const canManageMember = isTeamAdmin && member.role !== "owner" && !isSelf;
              const memberMenuOpen = openMemberMenuId === member.id;
              const assignedServers = activeTeam.servers.filter(
                (s) => (s.ownerEmail ?? "").toLowerCase() === member.email.toLowerCase(),
              );

              return (
                <div
                  key={member.id}
                  className={`flex flex-wrap items-start justify-between gap-3 px-4 py-3.5 sm:px-5 ${
                    idx > 0 ? "hairline-t" : ""
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-mono text-[13px] font-medium text-[var(--ink-primary)]">
                        {member.email}
                      </span>
                      {isSelf && <span className="badge-micro">you</span>}
                      <span className="badge-micro capitalize">{member.role}</span>
                    </div>

                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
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
                            className="badge-micro cursor-pointer transition-[background-color,color] duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                          >
                            <span
                              className="h-1.5 w-1.5 rounded-full"
                              style={{
                                backgroundColor:
                                  srv.status === "running"
                                    ? "var(--signal)"
                                    : srv.status === "error"
                                      ? "var(--danger)"
                                      : "var(--ink-muted)",
                              }}
                            />
                            <span>{srv.handle}.turbostart.dev</span>
                          </button>
                        ))
                      ) : (
                        <span className="text-[12px] text-[var(--ink-muted)]">
                          No servers assigned
                        </span>
                      )}
                    </div>
                  </div>

                  <div data-menu-root className="relative flex shrink-0 items-center gap-1.5">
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
                        className="btn-ghost inline-flex h-8 cursor-pointer items-center gap-1 px-2 text-[12px]"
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
                          className="btn-ghost flex h-8 w-8 cursor-pointer items-center justify-center"
                        >
                          <DotsIcon className="h-3.5 w-3.5" />
                        </button>

                        {memberMenuOpen && (
                          <div
                            role="menu"
                            className="surface-menu absolute top-[36px] right-0 z-[150] w-[176px] p-1 text-[13px]"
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
                              className="btn-ghost flex w-full cursor-pointer items-center rounded-[var(--r-micro)] px-2.5 py-1.5 text-left text-[var(--ink-primary)]"
                            >
                              {member.role === "admin" ? "Change to member" : "Make admin"}
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => void handleRemoveMember(member)}
                              className="btn-ghost flex w-full cursor-pointer items-center rounded-[var(--r-micro)] px-2.5 py-1.5 text-left"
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

          {/* Team rename & Danger zone */}
          {isTeamAdmin && (
            <div className="surface-card space-y-5 p-5">
              <form
                onSubmit={(e) => void handleRenameTeam(e)}
                className="flex flex-wrap items-end gap-2.5"
              >
                <div className="min-w-[220px] flex-1">
                  <label
                    htmlFor="rename-team-input"
                    className="block text-[12px] font-medium text-[var(--ink-primary)]"
                  >
                    Team name
                  </label>
                  <input
                    id="rename-team-input"
                    type="text"
                    {...NO_AUTOFILL}
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    placeholder="Acme Inc"
                    className="field-input mt-1 h-9 w-full bg-[var(--surface-canvas)] px-3 text-base text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 pointer-fine:text-[13px]"
                  />
                </div>
                <button
                  type="submit"
                  disabled={
                    renameBusy ||
                    renameDraft.trim().length < 2 ||
                    renameDraft.trim() === activeTeam.name
                  }
                  className="btn-secondary h-9 cursor-pointer px-3.5 text-[13px] disabled:opacity-50"
                >
                  {renameBusy ? "Saving…" : "Save name"}
                </button>
              </form>

              {isTeamOwner && (
                <div className="hairline-t flex flex-wrap items-center justify-between gap-3 pt-4">
                  <div>
                    <h3 className="text-[13.5px] font-semibold text-[var(--ink-primary)]">
                      Delete team
                    </h3>
                    <p className="mt-0.5 text-[12.5px] text-[var(--ink-secondary)]">
                      {data.teams.length <= 1
                        ? "You need at least one workspace on your account."
                        : activeTeam.servers.length > 0
                          ? `Spin down all ${activeTeam.servers.length} active ${activeTeam.servers.length === 1 ? "server" : "servers"} before deleting this team.`
                          : "Permanently remove this team and its member list."}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={data.teams.length <= 1 || activeTeam.servers.length > 0}
                    onClick={() => setDeleteTeamOpen(true)}
                    className="btn-secondary h-8 cursor-pointer px-3 text-[13px] disabled:cursor-not-allowed disabled:opacity-45"
                    style={{ color: "var(--danger)" }}
                  >
                    Delete team…
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* MODAL: NEW SERVER (1 OR MULTIPLE WITH PAYMENT GATE) */}
      {newServerOpen && (
        <div
          className="modal-backdrop fixed inset-0 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
          style={{ zIndex: "var(--z-modal)" }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setNewServerOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="new-server-modal-title"
            className="modal-panel surface-modal max-h-[90dvh] w-full max-w-[488px] overflow-y-auto p-6"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2
                  id="new-server-modal-title"
                  className="text-[17px] font-semibold tracking-[-0.02em] text-[var(--ink-primary)]"
                >
                  {handoff
                    ? `Provisioning ${handoff.count === 1 ? "server" : `${handoff.count} servers`}`
                    : "Spin up T3 Code servers"}
                </h2>
                <p className="mt-0.5 text-[13px] text-[var(--ink-secondary)]">
                  {handoff
                    ? `Ready in ~8 seconds for ${handoff.assigneeEmail}.`
                    : `In ${activeTeam.name} · $9/mo per server.`}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setNewServerOpen(false)}
                aria-label="Close modal (Escape)"
                title="Close (Esc)"
                className="btn-ghost -mt-0.5 -mr-1 flex h-8 w-8 cursor-pointer items-center justify-center"
              >
                <CloseIcon />
              </button>
            </div>

            {handoff ? (
              <div className="mt-5 space-y-4">
                <p className="text-[13px] leading-[1.55] text-[var(--ink-secondary)]">
                  {handoff.emailed
                    ? "We will email sign-in instructions as soon as provisioning completes. You can also copy the handoff message below."
                    : "Send this message to your teammate so they can pair their phone or browser:"}
                </p>
                {handoff.prorationDetail && (
                  <p className="font-mono text-[12px] text-[var(--ink-muted)]">
                    {handoff.prorationDetail}
                  </p>
                )}
                <pre className="surface-well max-h-[220px] overflow-auto whitespace-pre-wrap p-3.5 font-mono text-[11.5px] leading-[1.55] text-[var(--ink-secondary)]">
                  {handoff.shareText}
                </pre>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => copyText("modal-handoff", handoff.shareText)}
                    className="btn-primary inline-flex h-9 cursor-pointer items-center gap-1.5 px-3.5 text-[13px]"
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
                      className="btn-secondary h-9 cursor-pointer px-3.5 text-[13px]"
                    >
                      View setup
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setNewServerOpen(false)}
                      className="btn-secondary h-9 cursor-pointer px-3.5 text-[13px]"
                    >
                      Done
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <form
                onSubmit={(e) => void handleCreateServer(e)}
                className="mt-5 space-y-4"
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
                      className={`h-7 cursor-pointer rounded-[var(--r-micro)] text-[13px] font-medium ${
                        newServerMode === "self"
                          ? "tab-active"
                          : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      For myself
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={newServerMode === "teammate"}
                      onClick={() => setNewServerMode("teammate")}
                      className={`h-7 cursor-pointer rounded-[var(--r-micro)] text-[13px] font-medium ${
                        newServerMode === "teammate"
                          ? "tab-active"
                          : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                      }`}
                    >
                      Send to teammates
                    </button>
                  </div>
                )}

                <div className="space-y-3">
                  {serverDrafts.map((row, idx) => (
                    <div
                      key={row.id}
                      className={serverDrafts.length > 1 ? "surface-well p-3" : "space-y-3"}
                    >
                      {serverDrafts.length > 1 && (
                        <div className="mb-2 flex items-center justify-between">
                          <span className="font-mono text-[11px] text-[var(--ink-muted)]">
                            Server #{idx + 1}
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              setServerDrafts((prev) => prev.filter((item) => item.id !== row.id))
                            }
                            aria-label={`Remove server ${idx + 1}`}
                            className="btn-ghost flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--r-micro)]"
                          >
                            <CloseIcon className="h-3 w-3" />
                          </button>
                        </div>
                      )}

                      {newServerMode === "teammate" && (
                        <div className="mb-2.5">
                          <label
                            htmlFor={`modal-assignee-${row.id}`}
                            className="block text-[12.5px] font-medium text-[var(--ink-primary)]"
                          >
                            Teammate email
                          </label>
                          <input
                            id={`modal-assignee-${row.id}`}
                            type="email"
                            autoFocus={idx === 0}
                            {...NO_AUTOFILL}
                            value={row.assigneeEmail}
                            onChange={(e) => {
                              const val = e.target.value;
                              setServerDrafts((prev) =>
                                prev.map((item) =>
                                  item.id === row.id
                                    ? {
                                        ...item,
                                        assigneeEmail: val,
                                        handle: item.handleEdited
                                          ? item.handle
                                          : suggestHandleFromEmail(val),
                                      }
                                    : item,
                                ),
                              );
                              if (serverCreateError) setServerCreateError(null);
                            }}
                            placeholder="alex@acme.com"
                            className="field-input mt-1 h-9 w-full bg-[var(--surface-canvas)] px-3 text-base text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 pointer-fine:text-[13.5px]"
                          />
                          {idx === 0 && otherMembers.length > 0 && (
                            <div className="mt-1.5 flex flex-wrap gap-1.5">
                              {otherMembers.map((m) => (
                                <button
                                  key={m.id}
                                  type="button"
                                  onClick={() =>
                                    setServerDrafts((prev) =>
                                      prev.map((item) =>
                                        item.id === row.id
                                          ? {
                                              ...item,
                                              assigneeEmail: m.email,
                                              handle: item.handleEdited
                                                ? item.handle
                                                : suggestHandleFromEmail(m.email),
                                            }
                                          : item,
                                      ),
                                    )
                                  }
                                  className="badge-micro cursor-pointer hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
                                >
                                  {m.email}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      <div>
                        <label
                          htmlFor={`modal-handle-${row.id}`}
                          className="block text-[12.5px] font-medium text-[var(--ink-primary)]"
                        >
                          Server address
                        </label>
                        <label
                          htmlFor={`modal-handle-${row.id}`}
                          className="input-shell mt-1 flex h-9 cursor-text items-center bg-[var(--surface-canvas)] px-3"
                        >
                          <span className="select-none font-mono text-[13px] text-[var(--ink-muted)]">
                            https://
                          </span>
                          <input
                            id={`modal-handle-${row.id}`}
                            type="text"
                            autoFocus={idx === 0 && newServerMode === "self"}
                            {...NO_AUTOFILL}
                            spellCheck={false}
                            value={row.handle}
                            onChange={(e) => {
                              const val = e.target.value;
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
                            placeholder={newServerMode === "teammate" ? "alex" : "ops-box"}
                            className="min-w-0 flex-1 bg-transparent font-mono text-base font-medium text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 pointer-fine:text-[13.5px]"
                          />
                          <span className="select-none font-mono text-[13px] text-[var(--ink-muted)]">
                            .turbostart.dev
                          </span>
                        </label>
                      </div>
                    </div>
                  ))}

                  {serverDrafts.length < 10 && (
                    <button
                      type="button"
                      onClick={() => setServerDrafts((prev) => [...prev, makeDraftRow()])}
                      className="btn-ghost inline-flex h-8 cursor-pointer items-center gap-1.5 px-2.5 text-[12.5px]"
                    >
                      <PlusIcon className="h-3.5 w-3.5" />
                      <span>Add another server</span>
                    </button>
                  )}
                </div>

                <div>
                  <label
                    htmlFor="modal-new-promo"
                    className="block text-[12.5px] font-medium text-[var(--ink-primary)]"
                  >
                    {data.checkoutEnabled || activeTeam.hasStripeSubscription
                      ? "Invite code (optional)"
                      : "Invite code"}
                  </label>
                  <input
                    id="modal-new-promo"
                    type="text"
                    {...NO_AUTOFILL}
                    spellCheck={false}
                    value={newPromo}
                    onChange={(e) => setNewPromo(e.target.value.toUpperCase())}
                    placeholder={
                      data.checkoutEnabled || activeTeam.hasStripeSubscription
                        ? "Optional 100% off code"
                        : "Enter invite code"
                    }
                    className="field-input mt-1 h-9 w-full bg-[var(--surface-canvas)] px-3 font-mono text-base text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 pointer-fine:text-[13.5px]"
                  />
                </div>

                {serverCreateError && (
                  <p role="alert" className="text-[13px]" style={{ color: "var(--danger)" }}>
                    ! {serverCreateError}
                  </p>
                )}

                <div className="hairline-t flex flex-wrap items-center justify-between gap-3 pt-4">
                  <div className="tabular-nums">
                    <div className="text-[13px] font-medium text-[var(--ink-primary)]">
                      {newPromo.trim().length > 0
                        ? `${serverDrafts.length} ${serverDrafts.length === 1 ? "server" : "servers"} · invite code`
                        : `${serverDrafts.length} ${serverDrafts.length === 1 ? "server" : "servers"} · $${serverDrafts.length * 9}/mo`}
                    </div>
                    <div className="text-[11.5px] text-[var(--ink-muted)]">
                      {newPromo.trim().length > 0
                        ? "Requires 1 code redemption per server."
                        : activeTeam.hasStripeSubscription
                          ? "Prorated onto your team card on file."
                          : "Paid via Stripe Checkout before provisioning."}
                    </div>
                  </div>
                  <button
                    type="submit"
                    disabled={serverCreateBusy}
                    className="btn-primary h-9 cursor-pointer px-4 text-[13.5px] disabled:opacity-60"
                  >
                    {serverCreateBusy
                      ? "Processing…"
                      : newPromo.trim().length > 0
                        ? "Redeem & spin up"
                        : activeTeam.hasStripeSubscription
                          ? `Confirm $${serverDrafts.length * 9}/mo & spin up`
                          : `Checkout · $${serverDrafts.length * 9}/mo`}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {/* MODAL: NEW TEAM */}
      {newTeamOpen && (
        <div
          className="modal-backdrop fixed inset-0 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
          style={{ zIndex: "var(--z-modal)" }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setNewTeamOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="new-team-modal-title"
            className="modal-panel surface-modal w-full max-w-[420px] p-6"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2
                  id="new-team-modal-title"
                  className="text-[17px] font-semibold tracking-[-0.02em] text-[var(--ink-primary)]"
                >
                  Create a team
                </h2>
                <p className="mt-0.5 text-[13px] text-[var(--ink-secondary)]">
                  Isolate servers, teammates, and billing under one workspace.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setNewTeamOpen(false)}
                aria-label="Close modal (Escape)"
                title="Close (Esc)"
                className="btn-ghost -mt-0.5 -mr-1 flex h-8 w-8 cursor-pointer items-center justify-center"
              >
                <CloseIcon />
              </button>
            </div>

            <form onSubmit={(e) => void handleCreateTeam(e)} className="mt-5 space-y-4" noValidate>
              <div>
                <label
                  htmlFor="modal-new-team-label"
                  className="block text-[12.5px] font-medium text-[var(--ink-primary)]"
                >
                  Team name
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
                  className="field-input mt-1.5 h-9 w-full bg-[var(--surface-canvas)] px-3 text-base text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)]/60 pointer-fine:text-[13.5px]"
                />
              </div>

              <label className="surface-well flex cursor-pointer items-start gap-2.5 p-3 text-[13px]">
                <input
                  type="checkbox"
                  checked={newTeamSelfServe}
                  onChange={(e) => setNewTeamSelfServe(e.target.checked)}
                  className="mt-0.5 h-4 w-4 accent-[var(--ink-primary)]"
                />
                <span>
                  <span className="block font-medium text-[var(--ink-primary)]">
                    Let teammates spin up their own servers
                  </span>
                  <span className="block text-[12px] text-[var(--ink-muted)]">
                    You can switch between Admin-provisioned and Self-serve anytime.
                  </span>
                </span>
              </label>

              {teamError && (
                <p role="alert" className="text-[13px]" style={{ color: "var(--danger)" }}>
                  ! {teamError}
                </p>
              )}

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setNewTeamOpen(false)}
                  className="btn-ghost h-9 cursor-pointer px-3 text-[13px]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={teamBusy}
                  className="btn-primary h-9 cursor-pointer px-4 text-[13px] disabled:opacity-60"
                >
                  {teamBusy ? "Creating…" : "Create team"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: CONFIRM DELETE TEAM */}
      {deleteTeamOpen && (
        <div
          className="modal-backdrop fixed inset-0 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
          style={{ zIndex: "var(--z-modal)" }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setDeleteTeamOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-team-modal-title"
            className="modal-panel surface-modal w-full max-w-[420px] p-6"
          >
            <div className="flex items-start justify-between gap-3">
              <h2
                id="delete-team-modal-title"
                className="text-[17px] font-semibold tracking-[-0.02em] text-[var(--ink-primary)]"
              >
                Delete {activeTeam.name}?
              </h2>
              <button
                type="button"
                onClick={() => setDeleteTeamOpen(false)}
                aria-label="Close modal (Escape)"
                title="Close (Esc)"
                className="btn-ghost -mt-0.5 -mr-1 flex h-8 w-8 cursor-pointer items-center justify-center"
              >
                <CloseIcon />
              </button>
            </div>
            <p className="mt-2 text-[13.5px] leading-[1.55] text-[var(--ink-secondary)]">
              This permanently removes the team workspace and all member memberships. This cannot be
              undone.
            </p>
            <div className="mt-6 flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={() => setDeleteTeamOpen(false)}
                className="btn-secondary h-9 cursor-pointer px-3.5 text-[13px]"
              >
                Keep team
              </button>
              <button
                type="button"
                disabled={deleteTeamBusy}
                onClick={() => void handleConfirmDeleteTeam()}
                className="h-9 cursor-pointer rounded-[var(--r-control)] px-4 text-[13px] font-medium text-white disabled:opacity-60"
                style={{ backgroundColor: "var(--danger)" }}
              >
                {deleteTeamBusy ? "Deleting…" : "Delete team"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: CONFIRM SPIN DOWN */}
      {spinDownTarget && (
        <div
          className="modal-backdrop fixed inset-0 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
          style={{ zIndex: "var(--z-modal)" }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setSpinDownTarget(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="spindown-modal-title"
            className="modal-panel surface-modal w-full max-w-[420px] p-6"
          >
            <div className="flex items-start justify-between gap-3">
              <h2
                id="spindown-modal-title"
                className="text-[17px] font-semibold tracking-[-0.02em] text-[var(--ink-primary)]"
              >
                Spin down {spinDownTarget.handle}.turbostart.dev?
              </h2>
              <button
                type="button"
                onClick={() => setSpinDownTarget(null)}
                aria-label="Close modal (Escape)"
                title="Close (Esc)"
                className="btn-ghost -mt-0.5 -mr-1 flex h-8 w-8 cursor-pointer items-center justify-center"
              >
                <CloseIcon />
              </button>
            </div>
            <p className="mt-2 text-[13.5px] leading-[1.55] text-[var(--ink-secondary)]">
              This permanently deletes the server and its disk. Any unused time left in your billing
              cycle is automatically prorated back as Stripe account credit.
            </p>
            <div className="mt-6 flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={() => setSpinDownTarget(null)}
                className="btn-secondary h-9 cursor-pointer px-3.5 text-[13px]"
              >
                Keep server
              </button>
              <button
                type="button"
                disabled={Boolean(busyMap[spinDownTarget.handle])}
                onClick={() => void handleConfirmSpinDown()}
                className="h-9 cursor-pointer rounded-[var(--r-control)] px-4 text-[13px] font-medium text-white disabled:opacity-60"
                style={{ backgroundColor: "var(--danger)" }}
              >
                {busyMap[spinDownTarget.handle] === "delete"
                  ? "Spinning down…"
                  : "Spin down server"}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
