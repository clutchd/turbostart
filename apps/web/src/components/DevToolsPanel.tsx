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
import {
  Activity,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  CircleSlash,
  Copy,
  Globe,
  Lock,
  Pause,
  Play,
  RefreshCw,
  RotateCw,
  Search,
  Server,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Unlock,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  checkOperatorConnections,
  fetchOperatorInstanceEvents,
  fetchOperatorOverview,
  hardenOperatorOrigin,
  runOperatorInstanceAction,
} from "../api.ts";

type FilterMode = "all" | "unhardened" | "running" | "sleeping" | "attention";
type InspectorTab = "connections" | "operations" | "events";

const shortDateTime = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function formatTimestamp(iso: string | number | null | undefined): string {
  if (iso == null) return "—";
  const ms = typeof iso === "number" ? iso * 1000 : Date.parse(iso);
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
}: {
  readonly instance: OperatorInstanceView;
  readonly onMutated: () => Promise<void>;
}) {
  const [tab, setTab] = useState<InspectorTab>("operations");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<OperatorInstanceAction | "harden" | null>(
    null,
  );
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
        setConnLoaded(true);
        if (wake && res.connections) void onMutated();
      } catch (err) {
        setConnError(err instanceof Error ? err.message : "Couldn’t inspect connections.");
      } finally {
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

  async function executeConfirmed(action: OperatorInstanceAction | "harden") {
    setBusyAction(action);
    setConfirmAction(null);
    setFeedback(null);
    try {
      if (action === "harden") {
        const res = await hardenOperatorOrigin(instance.handle);
        setFeedback({
          ok: true,
          text: `Origin hardened on ${res.spriteName} in ${(res.latencyMs / 1000).toFixed(1)}s. Direct *.sprites.app access is now blocked.`,
        });
      } else {
        const res = await runOperatorInstanceAction(instance.handle, instance.id, action);
        setFeedback({ ok: true, text: `${res.message} (${res.latencyMs}ms)` });
      }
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

  const sleeping = snapshot === null && instance.status === "sleeping";

  return (
    <div className="surface-well mb-4 p-3.5 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              ["operations", "Operations"],
              ["connections", "Connections"],
              ["events", "Audit events"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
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
          <dl className="grid grid-cols-2 gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-canvas)] p-3 text-xs sm:grid-cols-4">
            <div>
              <dt className="tui-label">Origin auth</dt>
              <dd className="mt-1 font-medium text-[var(--ink-primary)]">
                {instance.originHardened ? (
                  <span style={{ color: "var(--signal-fg)" }}>Hardened (secret in KV)</span>
                ) : instance.hasKvRoute ? (
                  <span style={{ color: "var(--warning-fg)" }}>Legacy / unhardened</span>
                ) : (
                  <span style={{ color: "var(--danger-fg)" }}>No KV route</span>
                )}
              </dd>
            </div>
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
          </dl>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!!busyAction || !instance.hasKvRoute}
              onClick={() => setConfirmAction("harden")}
              className="btn-primary inline-flex h-8 cursor-pointer items-center gap-1.5 px-3 text-xs disabled:opacity-50"
            >
              <Lock className="size-3.5" />
              {busyAction === "harden"
                ? "Hardening…"
                : instance.originHardened
                  ? "Rotate origin secret & rebuild proxy"
                  : "Harden origin now"}
            </button>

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
                {confirmAction === "harden" &&
                  `Build the updated host-proxy, store a fresh origin secret in KV, and restart T3 on ${instance.handle}?`}
                {confirmAction === "restart" &&
                  `Restart the T3 service on ${instance.handle}? Active sessions will briefly reconnect.`}
                {confirmAction === "suspend" &&
                  `Suspend ${instance.handle}, set KV route to suspended, and lock Fly URL auth to sprite?`}
                {confirmAction === "reactivate" &&
                  `Restore KV route to active and reopen Fly URL auth for Cloudflare traffic on ${instance.handle}?`}
              </p>
              {confirmAction === "harden" && (
                <p className="mt-1 text-[var(--ink-muted)]">
                  KV is updated before enforcement is written to the Sprite. Existing shared API
                  keys in <span className="font-mono">run-t3.sh</span> are preserved.
                  {instance.status === "sleeping" ? " This will briefly wake the sleeping VM." : ""}
                </p>
              )}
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
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-[var(--ink-secondary)]">
              {snapshot
                ? `${snapshot.sessions.length} sessions · ${snapshot.pairings.length} pairing links · ${snapshot.devices.length} trusted devices`
                : sleeping
                  ? "Server is asleep. Recent edge activity below loaded without waking the VM."
                  : "Check live sessions, pairing links, and trusted devices on this Sprite."}
            </p>
            <button
              type="button"
              disabled={connBusy}
              onClick={() => void loadConnections(sleeping || !snapshot)}
              className="btn-secondary inline-flex h-8 cursor-pointer items-center gap-1.5 px-2.5 text-xs disabled:opacity-50"
            >
              <RefreshCw className={`size-3.5 ${connBusy ? "animate-spin" : ""}`} />
              {connBusy ? "Checking…" : sleeping ? "Wake and check" : "Refresh"}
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
                        {snapshot.sessions.map((session) => {
                          const title =
                            [session.browser, session.os].filter(Boolean).join(" on ") ||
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
                                  {session.connected && (
                                    <span
                                      className="rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                                      style={{
                                        backgroundColor: "var(--signal-bg)",
                                        color: "var(--signal-fg)",
                                      }}
                                    >
                                      Connected
                                    </span>
                                  )}
                                  {session.ipAddress && (
                                    <span className="font-mono text-[11px] text-[var(--ink-muted)]">
                                      {session.ipAddress}
                                      {isLoopbackIp(session.ipAddress) ? " (proxy)" : ""}
                                    </span>
                                  )}
                                </div>
                                <div className="mt-0.5 text-[11px] text-[var(--ink-muted)]">
                                  ID {session.id.slice(0, 8)} · Issued{" "}
                                  {formatTimestamp(session.createdAt)}
                                  {origin?.email ? ` · Paired by ${origin.email}` : ""}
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
                  onClick={() =>
                    void loadConnections(true, {
                      ...revokeConfirm.target,
                      ...(revokeConfirm.expireSetup ? { expireSetup: true } : {}),
                    })
                  }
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
                Recent edge activity ({recentActivity.length})
              </h4>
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
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<FilterMode>("all");
  const [openHandle, setOpenHandle] = useState<string | null>(null);
  const [copiedHandle, setCopiedHandle] = useState<string | null>(null);

  // Per-row quick harden state
  const [confirmHardenHandle, setConfirmHardenHandle] = useState<string | null>(null);
  const [hardeningHandle, setHardeningHandle] = useState<string | null>(null);
  const [rowNotice, setRowNotice] = useState<
    Record<string, { readonly ok: boolean; readonly text: string } | undefined>
  >({});

  // Sequential batch hardening state (excludes publicDemo for safety)
  const [batchConfirmOpen, setBatchConfirmOpen] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{
    readonly currentHandle: string;
    readonly done: number;
    readonly total: number;
  } | null>(null);
  const [batchResult, setBatchResult] = useState<{
    readonly ok: boolean;
    readonly text: string;
  } | null>(null);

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

  const unhardenedPrivate = useMemo(
    () =>
      (overview?.instances ?? []).filter(
        (item) => item.hasKvRoute && !item.originHardened && !item.publicDemo,
      ),
    [overview],
  );

  const filteredInstances = useMemo(() => {
    const list = overview?.instances ?? [];
    const needle = query.trim().toLowerCase();
    return list.filter((item) => {
      if (filter === "unhardened" && !(item.hasKvRoute && !item.originHardened)) return false;
      if (filter === "running" && item.status !== "running") return false;
      if (filter === "sleeping" && item.status !== "sleeping") return false;
      if (
        filter === "attention" &&
        item.hasKvRoute &&
        item.routeMatchesSprite &&
        item.routeStatus !== "suspended" &&
        item.status !== "error"
      ) {
        return false;
      }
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
  }, [overview, filter, query]);

  async function handleQuickHarden(instance: OperatorInstanceView) {
    setConfirmHardenHandle(null);
    setHardeningHandle(instance.handle);
    setRowNotice((prev) => ({ ...prev, [instance.handle]: undefined }));
    try {
      const res = await hardenOperatorOrigin(instance.handle);
      setRowNotice((prev) => ({
        ...prev,
        [instance.handle]: {
          ok: true,
          text: `Origin hardened on ${res.spriteName} (${(res.latencyMs / 1000).toFixed(1)}s).`,
        },
      }));
      await load();
    } catch (err) {
      setRowNotice((prev) => ({
        ...prev,
        [instance.handle]: {
          ok: false,
          text: err instanceof Error ? err.message : "Origin hardening failed.",
        },
      }));
    } finally {
      setHardeningHandle(null);
    }
  }

  async function handleBatchHarden() {
    const targets = unhardenedPrivate;
    setBatchConfirmOpen(false);
    setBatchResult(null);
    let completed = 0;
    for (const target of targets) {
      setBatchProgress({ currentHandle: target.handle, done: completed, total: targets.length });
      try {
        await hardenOperatorOrigin(target.handle);
        completed += 1;
      } catch (err) {
        const message = err instanceof Error ? err.message : "Hardening failed.";
        setBatchProgress(null);
        setBatchResult({
          ok: false,
          text: `Stopped after ${completed}/${targets.length} servers. ${target.handle} failed: ${message}`,
        });
        await load();
        return;
      }
    }
    setBatchProgress(null);
    setBatchResult({
      ok: true,
      text: `Hardened ${completed} ${completed === 1 ? "server" : "servers"} cleanly.`,
    });
    await load();
  }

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
              Platform dev tools
            </h2>
            {overview && (
              <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--surface-recessed)] px-2 py-0.5 font-mono text-[11px] uppercase tracking-wider text-[var(--ink-secondary)]">
                {overview.stage}
              </span>
            )}
          </div>
          <p className="mt-1 text-[13px] text-[var(--ink-secondary)]">
            Private operator fleet across every workspace. Refreshing reads D1, KV, and Fly
            inventory without waking sleeping servers.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {unhardenedPrivate.length > 0 && (
            <button
              type="button"
              disabled={Boolean(batchProgress || hardeningHandle)}
              onClick={() => setBatchConfirmOpen((open) => !open)}
              className="btn-primary inline-flex h-9 cursor-pointer items-center gap-1.5 px-3 text-xs disabled:opacity-50"
            >
              <Lock className="size-3.5" />
              Harden all unhardened ({unhardenedPrivate.length})
            </button>
          )}
          <button
            type="button"
            disabled={loading || Boolean(batchProgress)}
            onClick={() => void load()}
            className="btn-secondary inline-flex h-9 cursor-pointer items-center gap-1.5 px-3 text-xs disabled:opacity-50"
          >
            <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Batch hardening confirmation / progress */}
      {batchConfirmOpen && unhardenedPrivate.length > 0 && (
        <div className="surface-well border border-[var(--border-strong)] p-4 text-xs">
          <p className="font-medium text-[var(--ink-primary)]">
            Harden origin sequentially on {unhardenedPrivate.length} private{" "}
            {unhardenedPrivate.length === 1 ? "server" : "servers"}?
          </p>
          <p className="mt-1 text-[var(--ink-secondary)]">
            Targets:{" "}
            <span className="font-mono text-[var(--ink-primary)]">
              {unhardenedPrivate.map((item) => item.handle).join(", ")}
            </span>
            . Each server rebuilds <span className="font-mono">host-proxy</span>, writes its secret
            to KV first, restarts T3, and verifies local health before moving to the next. Public
            demo instances are excluded from batch runs.
          </p>
          <div className="mt-3 flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleBatchHarden()}
              className="btn-primary h-8 cursor-pointer px-3 text-xs"
            >
              Run sequential hardening
            </button>
            <button
              type="button"
              onClick={() => setBatchConfirmOpen(false)}
              className="btn-secondary h-8 cursor-pointer px-3 text-xs"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {batchProgress && (
        <div
          role="status"
          className="surface-well flex items-center justify-between gap-3 px-4 py-3 text-xs"
        >
          <span className="flex items-center gap-2 font-medium text-[var(--ink-primary)]">
            <RefreshCw className="size-3.5 animate-spin text-[var(--accent)]" />
            Hardening <span className="font-mono">{batchProgress.currentHandle}</span> (
            {batchProgress.done + 1} of {batchProgress.total})…
          </span>
        </div>
      )}

      {batchResult && (
        <div
          role="status"
          className="surface-well px-4 py-3 text-xs"
          style={{ color: batchResult.ok ? "var(--signal-fg)" : "var(--danger-fg)" }}
        >
          {batchResult.text}
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-[var(--danger)] bg-[var(--danger-bg)] px-4 py-3 text-xs text-[var(--danger-fg)]"
        >
          {error}
        </div>
      )}

      {/* Summary metrics */}
      {overview && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="surface-well p-3.5">
            <p className="tui-label">Instances</p>
            <p className="mt-1 font-mono text-xl font-semibold tabular-nums text-[var(--ink-primary)]">
              {overview.summary.totalInstances}
            </p>
            <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
              {overview.summary.running} running · {overview.summary.sleeping} sleeping
            </p>
          </div>

          <div className="surface-well p-3.5">
            <p className="tui-label">Origin security</p>
            <p
              className="mt-1 font-mono text-xl font-semibold tabular-nums"
              style={{
                color: overview.summary.unhardened > 0 ? "var(--warning-fg)" : "var(--signal-fg)",
              }}
            >
              {overview.summary.hardened}/{overview.summary.totalInstances}
            </p>
            <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
              {overview.summary.unhardened > 0
                ? `${overview.summary.unhardened} unhardened`
                : "All origins locked"}
            </p>
          </div>

          <div className="surface-well p-3.5">
            <p className="tui-label">Workspaces</p>
            <p className="mt-1 font-mono text-xl font-semibold tabular-nums text-[var(--ink-primary)]">
              {overview.summary.workspaces}
            </p>
            <p className="mt-0.5 text-xs text-[var(--ink-muted)]">Across all accounts</p>
          </div>

          <div className="surface-well p-3.5">
            <p className="tui-label">KV route sync</p>
            <p
              className="mt-1 font-mono text-xl font-semibold tabular-nums"
              style={{
                color: overview.summary.routeDrift > 0 ? "var(--danger-fg)" : "var(--signal-fg)",
              }}
            >
              {overview.summary.routeDrift === 0
                ? "Synced"
                : `${overview.summary.routeDrift} drift`}
            </p>
            <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
              Checked {formatTimestamp(overview.checkedAt)}
            </p>
          </div>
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
                ["unhardened", `Unhardened (${overview.summary.unhardened})`],
                ["running", `Running (${overview.summary.running})`],
                ["sleeping", `Sleeping (${overview.summary.sleeping})`],
                [
                  "attention",
                  `Attention (${
                    overview.instances.filter(
                      (i) =>
                        !i.hasKvRoute ||
                        !i.routeMatchesSprite ||
                        i.routeStatus === "suspended" ||
                        i.status === "error",
                    ).length
                  })`,
                ],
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
            <span className="tui-label">Origin security</span>
            <span className="tui-label text-right">Actions</span>
          </div>

          {filteredInstances.map((instance) => {
            const isOpen = openHandle === instance.handle;
            const isHardening =
              hardeningHandle === instance.handle ||
              batchProgress?.currentHandle === instance.handle;
            const notice = rowNotice[instance.handle];
            const tierLabel = MACHINE_TIER_SPECS[instance.machineTier].label;
            const hasDrift = !instance.hasKvRoute || !instance.routeMatchesSprite;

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

                  {/* Origin security */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {instance.originHardened ? (
                      <span
                        className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                        style={{
                          backgroundColor: "var(--signal-bg)",
                          color: "var(--signal-fg)",
                        }}
                      >
                        <ShieldCheck className="size-3" />
                        Hardened
                      </span>
                    ) : instance.hasKvRoute ? (
                      <span
                        className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                        style={{
                          backgroundColor: "var(--warning-bg)",
                          color: "var(--warning-fg)",
                        }}
                      >
                        <ShieldAlert className="size-3" />
                        Unhardened
                      </span>
                    ) : (
                      <span
                        className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                        style={{
                          backgroundColor: "var(--danger-bg)",
                          color: "var(--danger-fg)",
                        }}
                      >
                        <AlertTriangle className="size-3" />
                        No KV route
                      </span>
                    )}
                    {hasDrift && instance.hasKvRoute && (
                      <span className="rounded-full bg-[var(--danger-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--danger-fg)]">
                        Sprite drift
                      </span>
                    )}
                  </div>

                  {/* Actions */}
                  <div className="flex flex-wrap items-center justify-start gap-2 min-[56rem]:justify-end">
                    {instance.hasKvRoute && !instance.originHardened && (
                      <button
                        type="button"
                        disabled={Boolean(isHardening || batchProgress)}
                        onClick={() =>
                          setConfirmHardenHandle((cur) =>
                            cur === instance.handle ? null : instance.handle,
                          )
                        }
                        className="btn-primary inline-flex h-8 cursor-pointer items-center gap-1.5 px-2.5 text-xs disabled:opacity-50"
                      >
                        <Lock className="size-3" />
                        {isHardening ? "Hardening…" : "Harden origin"}
                      </button>
                    )}

                    <button
                      type="button"
                      aria-expanded={isOpen}
                      onClick={() =>
                        setOpenHandle((cur) => (cur === instance.handle ? null : instance.handle))
                      }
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

                {confirmHardenHandle === instance.handle && (
                  <div className="surface-well mb-3 flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-xs">
                    <span className="text-[var(--ink-secondary)]">
                      Rebuild <span className="font-mono">host-proxy</span>, store a new secret in
                      KV, and restart T3 on{" "}
                      <span className="font-mono font-medium text-[var(--ink-primary)]">
                        {instance.handle}
                      </span>
                      ?
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleQuickHarden(instance)}
                        className="btn-primary h-7 cursor-pointer px-3 text-xs"
                      >
                        Confirm harden
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmHardenHandle(null)}
                        className="btn-secondary h-7 cursor-pointer px-2.5 text-xs"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {notice && (
                  <div
                    role="status"
                    className="mb-3 rounded-lg border px-3 py-2 text-xs"
                    style={{
                      borderColor: notice.ok ? "var(--border-subtle)" : "var(--danger)",
                      backgroundColor: notice.ok ? "var(--surface-recessed)" : "var(--danger-bg)",
                      color: notice.ok ? "var(--signal-fg)" : "var(--danger-fg)",
                    }}
                  >
                    {notice.text}
                  </div>
                )}

                {isOpen && <ServerInspectorDrawer instance={instance} onMutated={load} />}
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
