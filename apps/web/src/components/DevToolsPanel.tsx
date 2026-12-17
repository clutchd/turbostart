import {
  MACHINE_TIER_SPECS,
  type ConnectionTarget,
  type OperatorEdgeActivityItem,
  type OperatorHealthEvent,
  type OperatorInstanceAction,
  type OperatorInstanceView,
  type OperatorOverviewPayload,
  type ServerConnections,
} from "@turbostart/core";
import * as Predicate from "effect/Predicate";
import {
  Activity,
  Check,
  ChevronDown,
  ChevronUp,
  CircleSlash,
  Copy,
  Globe,
  Pause,
  Play,
  RefreshCw,
  RotateCw,
  Search,
  Server,
  Terminal,
  Unlock,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  checkOperatorConnections,
  fetchOperatorInstanceEvents,
  fetchOperatorOverview,
  runOperatorInstanceAction,
} from "../api.ts";
import {
  ActivityBreakdown,
  ActivitySummary,
  activityTime,
  needsRetry,
  routeWarning,
  useFleetActivity,
  type ClientResult,
} from "./FleetActivity.tsx";

type FilterMode = "all" | "running" | "sleeping" | "attention";
type InspectorTab = "connections" | "operations" | "events";

const shortDateTime = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function formatTimestamp(iso: string | number | null | undefined): string {
  if (iso == null) return "—";
  const ms = Predicate.isNumber(iso) ? iso * 1000 : Date.parse(iso);
  if (Number.isNaN(ms)) return String(iso);
  return shortDateTime.format(new Date(ms));
}

function statusDotColor(instance: OperatorInstanceView): string {
  if (instance.routeStatus === "suspended") return "var(--warning-fg)";
  if (instance.status === "running") return "var(--signal)";
  if (instance.status === "sleeping") return "var(--ink-muted)";
  if (instance.status === "error") return "var(--danger)";
  return "var(--warning-fg)";
}

function isLoopbackIp(ip?: string | null): boolean {
  if (!ip) return false;
  return ip === "::1" || ip.startsWith("127.") || ip === "::ffff:127.0.0.1";
}

const edgeEventLabels: Record<OperatorEdgeActivityItem["eventType"], string> = {
  ws_connect: "Connected",
  browser_pair: "Browser paired",
  token_exchange: "App sign-in",
};

function ServerInspectorDrawer({
  instance,
  onMutated,
  activityRows,
  activityAvailable,
  refreshActivity,
}: {
  readonly instance: OperatorInstanceView;
  readonly onMutated: () => Promise<void>;
  readonly activityRows: readonly ClientResult[];
  readonly activityAvailable: boolean;
  readonly refreshActivity: () => Promise<void>;
}) {
  const [tab, setTab] = useState<InspectorTab>("connections");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<OperatorInstanceAction | null>(null);
  const [feedback, setFeedback] = useState<{ readonly ok: boolean; readonly text: string } | null>(
    null,
  );

  // Connections state
  const [connBusy, setConnBusy] = useState(false);
  const [connError, setConnError] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<ServerConnections | null>(null);
  const [recentActivity, setRecentActivity] = useState<readonly OperatorEdgeActivityItem[]>([]);
  const [connLoaded, setConnLoaded] = useState(false);
  const [revokeConfirm, setRevokeConfirm] = useState<{
    readonly target: ConnectionTarget;
    readonly label: string;
    readonly expireSetup: boolean;
  } | null>(null);

  // Events state
  const [events, setEvents] = useState<readonly OperatorHealthEvent[] | null>(null);
  const [eventsBusy, setEventsBusy] = useState(false);

  const loadConnections = useCallback(
    async (wake: boolean, revoke?: ConnectionTarget) => {
      setConnBusy(true);
      setConnError(null);
      try {
        const res = await checkOperatorConnections(instance.handle, instance.id, wake, revoke);
        setSnapshot(res.connections);
        if (res.recentActivity) setRecentActivity(res.recentActivity);
        if (wake && res.connections) void onMutated();
      } catch (err) {
        setSnapshot(null);
        setConnError(err instanceof Error ? err.message : "Couldn’t inspect connections.");
      } finally {
        setConnLoaded(true);
        setRevokeConfirm(null);
        setConnBusy(false);
      }
    },
    [instance.handle, instance.id, onMutated],
  );

  const loadEvents = useCallback(async () => {
    setEventsBusy(true);
    try {
      const res = await fetchOperatorInstanceEvents(instance.handle);
      setEvents(res.events);
    } catch {
      setEvents([]);
    } finally {
      setEventsBusy(false);
    }
  }, [instance.handle]);

  useEffect(() => {
    if (tab === "connections" && !connLoaded && !connBusy) {
      void loadConnections(false);
    }
    if (tab === "events" && events === null && !eventsBusy) {
      void loadEvents();
    }
  }, [tab, connLoaded, connBusy, loadConnections, events, eventsBusy, loadEvents]);

  async function executeConfirmed(action: OperatorInstanceAction) {
    setBusyAction(action);
    setConfirmAction(null);
    setFeedback(null);
    try {
      const res = await runOperatorInstanceAction(instance.handle, instance.id, action);
      setFeedback({ ok: true, text: `${res.message} (${res.latencyMs}ms)` });
      await onMutated();
      if (events !== null) void loadEvents();
    } catch (err) {
      setFeedback({
        ok: false,
        text: err instanceof Error ? err.message : "Operator action failed.",
      });
    } finally {
      setBusyAction(null);
    }
  }

  const sleeping =
    snapshot === null && !connError && (connLoaded || instance.status === "sleeping");

  return (
    <div className="surface-well mb-4 p-3.5 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              ["connections", "Connections"],
              ["operations", "Operations"],
              ["events", "Audit events"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={tab === id}
              onClick={() => setTab(id)}
              className={`cursor-pointer rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                tab === id
                  ? "bg-[var(--surface-active)] text-[var(--ink-primary)] shadow-2xs"
                  : "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="font-mono text-[11px] text-[var(--ink-muted)]">
          {instance.spriteName} · {instance.provider}
        </span>
      </div>

      {feedback && (
        <div
          role="status"
          className="mt-3 rounded-lg border px-3 py-2 text-xs"
          style={{
            borderColor: feedback.ok ? "var(--border-strong)" : "var(--danger)",
            backgroundColor: feedback.ok ? "var(--surface-canvas)" : "var(--danger-bg)",
            color: feedback.ok ? "var(--ink-primary)" : "var(--danger-fg)",
          }}
        >
          {feedback.text}
        </div>
      )}

      {tab === "operations" && (
        <div className="mt-4 space-y-4">
          <dl className="grid grid-cols-2 gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-canvas)] p-3 text-xs sm:grid-cols-3">
            <div>
              <dt className="tui-label">Edge route</dt>
              <dd className="mt-1 font-mono text-[var(--ink-secondary)]">
                {instance.routeStatus ?? "missing"}
                {!instance.routeMatchesSprite && instance.hasKvRoute ? " (sprite mismatch)" : ""}
              </dd>
            </div>
            <div>
              <dt className="tui-label">Fly VM state</dt>
              <dd className="mt-1 font-mono text-[var(--ink-secondary)]">
                {instance.liveSpriteStatus ?? instance.status}
              </dd>
            </div>
            <div>
              <dt className="tui-label">Baseline checkpoint</dt>
              <dd className="mt-1 truncate font-mono text-[var(--ink-secondary)]">
                {instance.baselineCheckpointId ?? "none"}
              </dd>
            </div>
            {!instance.publicDemo && instance.provider === "fly-sprite-v2" && (
              <>
                <div>
                  <dt className="tui-label">Idle timeout</dt>
                  <dd className="mt-1 text-[var(--ink-secondary)]">
                    {instance.idleSeconds ? instance.idleSeconds + " seconds" : "Unconfirmed"}
                  </dd>
                </div>
                <div>
                  <dt className="tui-label">Scheduled work</dt>
                  <dd className="mt-1 text-[var(--ink-secondary)]">
                    {instance.scheduledWake?.dueAt
                      ? "Due " + formatTimestamp(instance.scheduledWake.dueAt)
                      : instance.scheduledWake
                        ? "No wake queued"
                        : "No report"}
                  </dd>
                </div>
                <div>
                  <dt className="tui-label">Last schedule report</dt>
                  <dd className="mt-1 text-[var(--ink-secondary)]">
                    {formatTimestamp(instance.scheduledWake?.reportedAt)}
                  </dd>
                </div>
              </>
            )}
          </dl>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!!busyAction}
              onClick={() =>
                void executeConfirmed(instance.status === "sleeping" ? "wake" : "health")
              }
              className="btn-secondary inline-flex h-8 cursor-pointer items-center gap-1.5 px-3 text-xs disabled:opacity-50"
            >
              <Play className="size-3.5" />
              {busyAction === "wake" || busyAction === "health"
                ? "Checking…"
                : instance.status === "sleeping"
                  ? "Wake & check health"
                  : "Check local health"}
            </button>

            <button
              type="button"
              disabled={!!busyAction}
              onClick={() => setConfirmAction("restart")}
              className="btn-secondary inline-flex h-8 cursor-pointer items-center gap-1.5 px-3 text-xs disabled:opacity-50"
            >
              <RotateCw className="size-3.5" />
              {busyAction === "restart" ? "Restarting…" : "Restart T3"}
            </button>

            {instance.routeStatus === "suspended" ? (
              <button
                type="button"
                disabled={!!busyAction}
                onClick={() => setConfirmAction("reactivate")}
                className="btn-secondary inline-flex h-8 cursor-pointer items-center gap-1.5 px-3 text-xs disabled:opacity-50"
              >
                <Unlock className="size-3.5" />
                {busyAction === "reactivate" ? "Reactivating…" : "Reactivate route"}
              </button>
            ) : (
              <button
                type="button"
                disabled={!!busyAction}
                onClick={() => setConfirmAction("suspend")}
                className="btn-secondary inline-flex h-8 cursor-pointer items-center gap-1.5 px-3 text-xs text-[var(--danger-fg)] disabled:opacity-50"
              >
                <Pause className="size-3.5" />
                {busyAction === "suspend" ? "Suspending…" : "Suspend & lock origin"}
              </button>
            )}
          </div>

          {confirmAction && (
            <div className="rounded-lg border border-[var(--border-strong)] bg-[var(--surface-canvas)] p-3 text-xs">
              <p className="font-medium text-[var(--ink-primary)]">
                {confirmAction === "restart" &&
                  `Restart the T3 service on ${instance.handle}? Active sessions will briefly reconnect.`}
                {confirmAction === "suspend" &&
                  `Suspend ${instance.handle}, set KV route to suspended, and lock Fly URL auth to sprite?`}
                {confirmAction === "reactivate" &&
                  `Restore KV route to active and reopen Fly URL auth for Cloudflare traffic on ${instance.handle}?`}
              </p>
              <div className="mt-2.5 flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void executeConfirmed(confirmAction)}
                  className="btn-primary h-7 cursor-pointer px-3 text-xs"
                >
                  Confirm
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmAction(null)}
                  className="btn-secondary h-7 cursor-pointer px-3 text-xs"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {tab === "connections" && (
        <div className="mt-4 space-y-4">
          {!instance.publicDemo && (
            <ActivityBreakdown rows={activityRows} available={activityAvailable} />
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-[var(--ink-secondary)]" role="status">
              {snapshot
                ? (snapshot.live
                    ? snapshot.sessions.filter((s) => s.connected).length + " connected"
                    : "Live status unavailable") +
                  " · " +
                  snapshot.sessions.length +
                  " sessions · Checked " +
                  activityTime(snapshot.checkedAt)
                : sleeping
                  ? "Server asleep. Checking activity does not wake it."
                  : connBusy
                    ? "Checking sessions…"
                    : "Refresh to check live sessions."}
            </p>
            <button
              type="button"
              disabled={connBusy}
              onClick={() => {
                void refreshActivity();
                void loadConnections(sleeping);
              }}
              className="btn-secondary inline-flex h-8 cursor-pointer items-center gap-1.5 px-2.5 text-xs disabled:opacity-50"
            >
              <RefreshCw className={`size-3.5 ${connBusy ? "animate-spin" : ""}`} />
              {connBusy ? "Checking…" : sleeping ? "Wake and check" : "Refresh sessions"}
            </button>
          </div>

          {connError && (
            <p role="alert" className="text-xs text-[var(--danger-fg)]">
              {connError}
            </p>
          )}

          {snapshot && (
            <div className="space-y-3">
              {snapshot.sessions.length === 0 &&
              snapshot.pairings.length === 0 &&
              snapshot.devices.length === 0 ? (
                <p className="text-xs text-[var(--ink-muted)]">
                  No active sessions, pairing links, or trusted devices on this Sprite.
                </p>
              ) : (
                <>
                  {snapshot.sessions.length > 0 && (
                    <div>
                      <h4 className="tui-label mb-1.5">Sessions ({snapshot.sessions.length})</h4>
                      <ul className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-canvas)] px-3">
                        {snapshot.sessions
                          .toSorted(
                            (a, b) =>
                              Number(b.connected) - Number(a.connected) ||
                              Date.parse(b.lastConnectedAt ?? b.createdAt) -
                                Date.parse(a.lastConnectedAt ?? a.createdAt),
                          )
                          .map((session) => {
                            const title =
                              [
                                session.browser === "Electron" ? "T3 desktop" : session.browser,
                                session.os,
                              ]
                                .filter(Boolean)
                                .join(" on ") ||
                              session.label ||
                              session.deviceType ||
                              "Session";
                            const origin = snapshot.origins?.[session.id];
                            return (
                              <li
                                key={session.id}
                                className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs"
                              >
                                <div className="min-w-0">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-medium text-[var(--ink-primary)]">
                                      {title}
                                    </span>
                                    <span
                                      className="inline-flex items-center gap-1 text-[11px]"
                                      style={{
                                        color: session.connected
                                          ? "var(--signal-fg)"
                                          : "var(--ink-muted)",
                                      }}
                                    >
                                      <span className="size-1.5 rounded-full bg-current" />
                                      {session.connected === null
                                        ? "Status unknown"
                                        : session.connected
                                          ? "Connected"
                                          : "Offline"}
                                    </span>
                                    {session.ipAddress && (
                                      <span className="font-mono text-[11px] text-[var(--ink-muted)]">
                                        {session.ipAddress}
                                        {isLoopbackIp(session.ipAddress) ? " (proxy)" : ""}
                                      </span>
                                    )}
                                  </div>
                                  <div className="mt-0.5 text-[11px] text-[var(--ink-muted)]">
                                    {session.lastConnectedAt
                                      ? (session.connected
                                          ? "Connected since "
                                          : "Last connected ") +
                                        activityTime(session.lastConnectedAt)
                                      : "Issued " + formatTimestamp(session.createdAt)}
                                    {origin?.email
                                      ? (origin.source === "confirmed"
                                          ? " · Confirmed as "
                                          : " · Link created by ") + origin.email
                                      : ""}
                                    {" · ID " + session.id.slice(0, 8)}
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  disabled={connBusy}
                                  onClick={() =>
                                    setRevokeConfirm({
                                      target: { kind: "session", id: session.id },
                                      label: title,
                                      expireSetup: false,
                                    })
                                  }
                                  className="btn-ghost inline-flex h-7 cursor-pointer items-center gap-1 px-2 text-xs text-[var(--danger-fg)]"
                                >
                                  <CircleSlash className="size-3.5" />
                                  Revoke
                                </button>
                              </li>
                            );
                          })}
                      </ul>
                    </div>
                  )}

                  {snapshot.pairings.length > 0 && (
                    <div>
                      <h4 className="tui-label mb-1.5">
                        Unused pairing links ({snapshot.pairings.length})
                      </h4>
                      <ul className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-canvas)] px-3">
                        {snapshot.pairings.map((link) => (
                          <li
                            key={link.id}
                            className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
                          >
                            <div className="min-w-0">
                              <span className="font-medium text-[var(--ink-primary)]">
                                {link.label ?? "Pairing link"}
                              </span>
                              <span className="ml-2 text-[11px] text-[var(--ink-muted)]">
                                Expires {formatTimestamp(link.expiresAt)}
                              </span>
                            </div>
                            <button
                              type="button"
                              disabled={connBusy}
                              onClick={() =>
                                setRevokeConfirm({
                                  target: { kind: "pairing", id: link.id },
                                  label: link.label ?? "Pairing link",
                                  expireSetup: false,
                                })
                              }
                              className="btn-ghost inline-flex h-7 cursor-pointer items-center gap-1 px-2 text-xs text-[var(--danger-fg)]"
                            >
                              <CircleSlash className="size-3.5" />
                              Revoke
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {snapshot.devices.length > 0 && (
                    <div>
                      <h4 className="tui-label mb-1.5">
                        Trusted T3 Connect devices ({snapshot.devices.length})
                      </h4>
                      <ul className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-canvas)] px-3">
                        {snapshot.devices.map((device) => {
                          const title =
                            device.label ||
                            [device.browser, device.os].filter(Boolean).join(" on ") ||
                            "Trusted device";
                          return (
                            <li
                              key={device.id}
                              className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
                            >
                              <div>
                                <span className="font-medium text-[var(--ink-primary)]">
                                  {title}
                                </span>
                                <span className="ml-2 font-mono text-[11px] text-[var(--ink-muted)]">
                                  {device.id.slice(0, 8)}
                                </span>
                              </div>
                              <button
                                type="button"
                                disabled={connBusy}
                                onClick={() =>
                                  setRevokeConfirm({
                                    target: { kind: "device", id: device.id },
                                    label: title,
                                    expireSetup: false,
                                  })
                                }
                                className="btn-ghost inline-flex h-7 cursor-pointer items-center gap-1 px-2 text-xs text-[var(--danger-fg)]"
                              >
                                <CircleSlash className="size-3.5" />
                                Revoke
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {revokeConfirm && (
            <div className="rounded-lg border border-[var(--border-strong)] bg-[var(--surface-canvas)] p-3 text-xs">
              <p className="font-medium text-[var(--ink-primary)]">
                Revoke {revokeConfirm.target.kind} “{revokeConfirm.label}” on {instance.handle}?
              </p>
              <label className="mt-2 flex cursor-pointer items-center gap-2 text-[var(--ink-secondary)]">
                <input
                  type="checkbox"
                  checked={revokeConfirm.expireSetup}
                  onChange={(e) =>
                    setRevokeConfirm((prev) =>
                      prev ? { ...prev, expireSetup: e.target.checked } : null,
                    )
                  }
                />
                Also expire previous Turbostart setup links
              </label>
              <div className="mt-2.5 flex items-center gap-2">
                <button
                  type="button"
                  disabled={connBusy}
                  onClick={() => {
                    const target: ConnectionTarget = revokeConfirm.expireSetup
                      ? { ...revokeConfirm.target, expireSetup: true }
                      : revokeConfirm.target;
                    void loadConnections(true, target);
                  }}
                  className="btn-primary h-7 cursor-pointer px-3 text-xs"
                >
                  Revoke access
                </button>
                <button
                  type="button"
                  onClick={() => setRevokeConfirm(null)}
                  className="btn-secondary h-7 cursor-pointer px-3 text-xs"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {recentActivity.length > 0 && (
            <div>
              <h4 className="tui-label mb-1.5 flex items-center gap-1.5">
                <Globe className="size-3" />
                Network history ({recentActivity.length})
              </h4>
              <p className="mb-2 text-xs text-[var(--ink-muted)]">
                Earlier desktop connections may appear as Chrome. Check Sessions above for the
                paired device.
              </p>
              <ul className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-canvas)] px-3">
                {recentActivity.map((event) => {
                  const geo = [event.city, event.country].filter(Boolean).join(", ");
                  const net = [event.asOrganization, event.asn ? `AS${event.asn}` : null]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <li
                      key={event.id}
                      className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-[var(--ink-primary)]">
                            {edgeEventLabels[event.eventType]}
                          </span>
                          {event.clientIp && (
                            <span className="font-mono text-[11px] text-[var(--ink-secondary)]">
                              {event.clientIp}
                            </span>
                          )}
                          {event.clientSummary && (
                            <span className="text-[var(--ink-muted)]">{event.clientSummary}</span>
                          )}
                        </div>
                        {(geo || net) && (
                          <div className="mt-0.5 text-[11px] text-[var(--ink-muted)]">
                            {[geo, net].filter(Boolean).join(" · ")}
                          </div>
                        )}
                      </div>
                      <span className="font-mono text-[11px] tabular-nums text-[var(--ink-muted)]">
                        {formatTimestamp(event.createdAt)}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      )}

      {tab === "events" && (
        <div className="mt-4">
          <div className="mb-2 flex items-center justify-between">
            <span className="tui-label flex items-center gap-1.5">
              <Activity className="size-3" /> Operational health &amp; audit events
            </span>
            <button
              type="button"
              disabled={eventsBusy}
              onClick={() => void loadEvents()}
              className="btn-ghost inline-flex h-7 cursor-pointer items-center gap-1 px-2 text-xs"
            >
              <RefreshCw className={`size-3 ${eventsBusy ? "animate-spin" : ""}`} />
              Refresh
            </button>
          </div>
          {events === null || eventsBusy ? (
            <p className="text-xs text-[var(--ink-muted)]">Loading events…</p>
          ) : events.length === 0 ? (
            <p className="text-xs text-[var(--ink-muted)]">No operational events recorded yet.</p>
          ) : (
            <ul className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-canvas)] px-3">
              {events.map((ev) => (
                <li
                  key={ev.id}
                  className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
                >
                  <div className="min-w-0 flex-1">
                    <span className="font-mono text-[11px] font-medium text-[var(--ink-primary)]">
                      {ev.eventType}
                    </span>
                    {ev.statusCode != null && (
                      <span
                        className="ml-2 font-mono text-[11px]"
                        style={{
                          color: ev.statusCode >= 400 ? "var(--danger-fg)" : "var(--signal-fg)",
                        }}
                      >
                        {ev.statusCode}
                      </span>
                    )}
                    {ev.latencyMs != null && ev.latencyMs > 0 && (
                      <span className="ml-2 font-mono text-[11px] text-[var(--ink-muted)]">
                        {ev.latencyMs}ms
                      </span>
                    )}
                    {ev.detail && (
                      <p className="mt-0.5 break-words text-[11px] text-[var(--ink-secondary)]">
                        {ev.detail}
                      </p>
                    )}
                  </div>
                  <span className="font-mono text-[11px] tabular-nums text-[var(--ink-muted)]">
                    {formatTimestamp(ev.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

export function DevToolsPanel() {
  const [overview, setOverview] = useState<OperatorOverviewPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [initialHandle] = useState(
    () => new URLSearchParams(window.location.search).get("inspect") ?? "",
  );
  const [query, setQuery] = useState(initialHandle);
  const {
    data: activity,
    failed: activityFailed,
    results,
    refresh: refreshActivity,
  } = useFleetActivity();
  const [filter, setFilter] = useState<FilterMode>("all");
  const [openHandle, setOpenHandle] = useState<string | null>(initialHandle || null);
  const [copiedHandle, setCopiedHandle] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await fetchOperatorOverview();
      setOverview(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn’t load platform overview.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const attention = useMemo(
    () =>
      new Set(
        overview?.instances
          .filter((item) => routeWarning(item) || results.get(item.id)?.some(needsRetry))
          .map((item) => item.id),
      ),
    [overview, results],
  );

  function toggleInspector(handle: string) {
    const next = openHandle === handle ? null : handle;
    setOpenHandle(next);
    const url = new URL(window.location.href);
    if (next) url.searchParams.set("inspect", next);
    else url.searchParams.delete("inspect");
    window.history.replaceState(window.history.state, "", url);
  }

  const filteredInstances = useMemo(() => {
    const list = overview?.instances ?? [];
    const needle = query.trim().toLowerCase();
    return list.filter((item) => {
      if (filter === "running" && item.status !== "running") return false;
      if (filter === "sleeping" && item.status !== "sleeping") return false;
      if (filter === "attention" && !attention.has(item.id)) return false;
      if (!needle) return true;
      return (
        item.handle.toLowerCase().includes(needle) ||
        item.spriteName.toLowerCase().includes(needle) ||
        item.orgSlug.toLowerCase().includes(needle) ||
        item.orgName.toLowerCase().includes(needle) ||
        (item.ownerEmail ?? "").toLowerCase().includes(needle) ||
        item.orgOwnerEmail.toLowerCase().includes(needle)
      );
    });
  }, [overview, filter, query, attention]);

  function copyUrl(handle: string, url: string) {
    void navigator.clipboard.writeText(url);
    setCopiedHandle(handle);
    window.setTimeout(() => setCopiedHandle((cur) => (cur === handle ? null : cur)), 1500);
  }

  return (
    <div className="mt-6 space-y-6">
      {/* Header strip */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-[var(--ink-primary)]">
              <Terminal className="size-4 text-[var(--accent)]" />
              Fleet health
            </h2>
            {overview && (
              <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--surface-recessed)] px-2 py-0.5 font-mono text-[11px] uppercase tracking-wider text-[var(--ink-secondary)]">
                {overview.stage}
              </span>
            )}
          </div>
          <p className="mt-1 text-[13px] text-[var(--ink-secondary)]">
            {activity
              ? "Activity updated " +
                activityTime(activity.checkedAt) +
                " · Refreshes every 30 seconds"
              : "Connections and uploads across your servers"}
            {" · Sleeping servers stay asleep."}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={loading}
            onClick={() => {
              void load();
              void refreshActivity();
            }}
            className="btn-secondary inline-flex h-9 cursor-pointer items-center gap-1.5 px-3 text-xs disabled:opacity-50"
          >
            <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        </div>
      </div>

      {activityFailed && (
        <p role="alert" className="text-sm text-[var(--warning-fg)]">
          {activity
            ? "Activity refresh failed. Showing the last available snapshot."
            : "Activity is unavailable. You can still inspect individual sessions."}
        </p>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-[var(--danger)] bg-[var(--danger-bg)] px-4 py-3 text-xs text-[var(--danger-fg)]"
        >
          {error}
        </div>
      )}

      {overview && (
        <div className="surface-well grid grid-cols-2 gap-4 px-4 py-4 sm:grid-cols-4">
          <div>
            <div className="tui-label">Servers</div>
            <div className="my-1 text-2xl font-semibold tabular-nums">
              {overview.summary.totalInstances}
            </div>
            <div className="text-xs text-[var(--ink-muted)]">
              {overview.summary.running} running · {overview.summary.sleeping} sleeping
            </div>
          </div>
          {(["connect", "upload"] as const).map((operation) => {
            const outcomes =
              activity?.outcomes.filter((item) => item.operation === operation) ?? [];
            const passed = outcomes.reduce((n, item) => n + (item.success ? item.count : 0), 0);
            const failures = outcomes.reduce((n, item) => n + (item.success ? 0 : item.count), 0);
            return (
              <div key={operation}>
                <div className="tui-label">
                  {operation === "connect" ? "Connections" : "Uploads"} · 24h
                </div>
                <div className="my-1 text-2xl font-semibold tabular-nums">
                  {outcomes.length ? passed.toLocaleString() : "—"}
                </div>
                <div className="text-xs text-[var(--ink-muted)]">
                  {!activity ? (
                    activityFailed ? (
                      "Unavailable"
                    ) : (
                      "Loading…"
                    )
                  ) : !outcomes.length ? (
                    "No activity yet"
                  ) : (
                    <>
                      Succeeded ·{" "}
                      <span className={failures ? "text-[var(--warning-fg)]" : ""}>
                        {failures.toLocaleString()} failed
                      </span>
                    </>
                  )}
                </div>
              </div>
            );
          })}
          <button
            type="button"
            className="cursor-pointer text-left"
            aria-pressed={filter === "attention"}
            onClick={() => {
              setQuery("");
              setFilter(filter === "attention" ? "all" : "attention");
            }}
          >
            <div className="tui-label">Needs attention</div>
            <div
              className={`my-1 text-2xl font-semibold tabular-nums ${attention.size ? "text-[var(--warning-fg)]" : ""}`}
            >
              {activity ? attention.size : "—"}
            </div>
            <div className="text-xs text-[var(--ink-muted)] underline underline-offset-2">
              {filter === "attention" ? "Show all servers" : "Review servers"}
            </div>
          </button>
        </div>
      )}

      {/* Search & filter controls */}
      {overview && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="relative min-w-[220px] flex-1 sm:max-w-xs">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter handle, workspace, email, sprite…"
              className="input-field h-9 w-full pr-3 pl-8 text-xs"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ["all", `All (${overview.summary.totalInstances})`],

                ["running", `Running (${overview.summary.running})`],
                ["sleeping", `Sleeping (${overview.summary.sleeping})`],
                ["attention", `Attention (${attention.size})`],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                onClick={() => setFilter(mode)}
                className={`h-8 cursor-pointer rounded-md border px-2.5 text-xs font-medium transition-colors ${
                  filter === mode
                    ? "border-[var(--ink-primary)] bg-[var(--ink-primary)] text-[var(--surface-canvas)]"
                    : "border-[var(--border-subtle)] bg-transparent text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Fleet instances list */}
      {loading && !overview ? (
        <div className="py-10 text-center text-xs text-[var(--ink-muted)]">
          Loading platform fleet…
        </div>
      ) : filteredInstances.length === 0 ? (
        <div className="surface-well flex flex-col items-center justify-center py-10 text-center">
          <Server className="size-7 text-[var(--ink-muted)]" />
          <p className="mt-2 text-sm font-medium text-[var(--ink-primary)]">
            No matching instances
          </p>
          <p className="mt-1 text-xs text-[var(--ink-muted)]">
            Try clearing your search or switching the filter.
          </p>
        </div>
      ) : (
        <div>
          <div className="hairline-b hidden grid-cols-[minmax(0,2fr)_minmax(0,1.4fr)_minmax(0,1fr)_auto] items-center gap-4 px-2 pb-3 min-[56rem]:grid">
            <span className="tui-label">Server</span>
            <span className="tui-label">Workspace &amp; assignee</span>
            <span className="tui-label">Activity · 24h</span>
            <span className="tui-label text-right">Actions</span>
          </div>

          {filteredInstances.map((instance) => {
            const isOpen = openHandle === instance.handle;
            const activityRows = results.get(instance.id) ?? [];
            const tierLabel = MACHINE_TIER_SPECS[instance.machineTier].label;

            return (
              <div key={instance.id} className="hairline-b">
                <div className="grid grid-cols-1 items-center gap-3 py-4 min-[56rem]:grid-cols-[minmax(0,2fr)_minmax(0,1.4fr)_minmax(0,1fr)_auto] min-[56rem]:gap-4 min-[56rem]:px-2">
                  {/* Server info */}
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span
                        className="size-1.5 shrink-0 rounded-full ring-4 ring-[var(--surface-recessed)]"
                        style={{ backgroundColor: statusDotColor(instance) }}
                        title={instance.liveSpriteStatus ?? instance.status}
                      />
                      <span className="truncate font-mono text-[13px] font-medium text-[var(--ink-primary)]">
                        {instance.handle}
                        <span className="text-[var(--ink-muted)]">
                          .{overview?.tenantDomain ?? "turbostart.dev"}
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={() => copyUrl(instance.handle, instance.publicUrl)}
                        aria-label={`Copy ${instance.publicUrl}`}
                        title="Copy URL"
                        className="btn-ghost flex size-6 shrink-0 cursor-pointer items-center justify-center"
                      >
                        {copiedHandle === instance.handle ? (
                          <Check className="size-3 text-[var(--signal)]" />
                        ) : (
                          <Copy className="size-3" />
                        )}
                      </button>
                      {instance.publicDemo && (
                        <span className="rounded bg-[var(--info-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--info-fg)]">
                          Public demo
                        </span>
                      )}
                      {instance.routeStatus === "suspended" && (
                        <span className="rounded bg-[var(--warning-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--warning-fg)]">
                          Suspended
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 pl-3.5 text-xs text-[var(--ink-muted)]">
                      <span className="font-mono text-[11px]">{instance.spriteName}</span>
                      <span>·</span>
                      <span>{instance.t3Version ?? "Official T3"}</span>
                      <span>·</span>
                      <span>{tierLabel}</span>
                    </div>
                  </div>

                  {/* Workspace & assignee */}
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5 text-[13px] text-[var(--ink-primary)]">
                      <span className="truncate font-medium">{instance.orgName}</span>
                      <span className="font-mono text-[11px] text-[var(--ink-muted)]">
                        /{instance.orgSlug}
                      </span>
                      {instance.subscriptionStatus && (
                        <span className="rounded bg-[var(--surface-recessed)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ink-secondary)]">
                          {instance.subscriptionStatus}
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 truncate text-xs text-[var(--ink-muted)]">
                      {instance.ownerEmail ?? instance.orgOwnerEmail}
                      {instance.membersSeeAll ? " · shared team access" : ""}
                    </p>
                  </div>

                  <ActivitySummary
                    instance={instance}
                    rows={activityRows}
                    available={Boolean(activity)}
                  />
                  <div className="flex flex-wrap items-center justify-start gap-2 min-[56rem]:justify-end">
                    <button
                      type="button"
                      aria-expanded={isOpen}
                      onClick={() => toggleInspector(instance.handle)}
                      className="btn-secondary inline-flex h-8 cursor-pointer items-center gap-1 px-2.5 text-xs"
                    >
                      <span>Inspect</span>
                      {isOpen ? (
                        <ChevronUp className="size-3.5" />
                      ) : (
                        <ChevronDown className="size-3.5" />
                      )}
                    </button>
                  </div>
                </div>

                {isOpen && (
                  <ServerInspectorDrawer
                    instance={instance}
                    onMutated={load}
                    activityRows={activityRows}
                    activityAvailable={Boolean(activity)}
                    refreshActivity={refreshActivity}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Fleet rollouts overview (shown when rollout history exists) */}
      {overview && overview.rollouts.length > 0 && (
        <div className="pt-2">
          <h3 className="tui-label mb-2">Recent fleet rollouts</h3>
          <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-canvas)] px-4">
            {overview.rollouts.map((rollout) => (
              <div
                key={rollout.id}
                className="flex flex-wrap items-center justify-between gap-2 py-3 text-xs"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-medium text-[var(--ink-primary)]">
                      {rollout.release}
                    </span>
                    <span className="rounded bg-[var(--surface-recessed)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ink-secondary)]">
                      {rollout.state}
                    </span>
                    <span className="text-[var(--ink-muted)]">
                      pilot: <span className="font-mono">{rollout.pilot}</span>
                    </span>
                  </div>
                  {rollout.reason && (
                    <p className="mt-0.5 text-[11px] text-[var(--warning-fg)]">{rollout.reason}</p>
                  )}
                </div>
                <div className="flex items-center gap-3 font-mono text-[11px] tabular-nums text-[var(--ink-muted)]">
                  <span>
                    {rollout.verified}/{rollout.total} verified
                    {rollout.failed > 0 ? ` · ${rollout.failed} failed` : ""}
                  </span>
                  <span>{formatTimestamp(rollout.updatedAt)}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
