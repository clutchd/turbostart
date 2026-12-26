import type {
  ConnectionOrigin,
  ConnectionTarget,
  EdgeConnectionEvent,
  ServerConnections,
} from "@turbostart/core";
import * as Match from "effect/Match";
import {
  AppWindow,
  Bot,
  ChevronDown,
  CircleSlash,
  Globe,
  KeyRound,
  Link2,
  Monitor,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Tablet,
  Terminal,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { checkServerConnections, type DashboardServer } from "../api.ts";

type Session = ServerConnections["sessions"][number];
type Device = ServerConnections["devices"][number];
type Pairing = ServerConnections["pairings"][number];
type Entry = Session | Device | Pairing;

const permissionNames = new Map<string, string>([
  ["orchestration:read", "Read conversations"],
  ["orchestration:operate", "Run agents"],
  ["terminal:read", "Read terminal output"],
  ["terminal:operate", "Run commands"],
  ["filesystem:read", "Read files"],
  ["filesystem:write", "Edit files"],
  ["source-control:write", "Change repositories"],
  ["access:read", "See connections"],
  ["access:write", "Manage access"],
  ["settings:write", "Change settings"],
  ["providers:manage", "Manage AI providers"],
  ["environment:maintain", "Maintain the server"],
  ["diagnostics:read", "Read diagnostics"],
  ["preview:operate", "Use previews"],
  ["relay:read", "View T3 Connect"],
  ["relay:write", "Manage T3 Connect"],
  ["relay:configure", "Configure T3 Connect"],
]);

interface TimeFormatters {
  when(value: string): string;
  activityTime(value: string): string;
}

function createTimeFormatters(): TimeFormatters {
  const full = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  const shortTime = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
  const today = new Date().toDateString();
  const when = (value: string) => {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "Invalid Date" : full.format(date);
  };
  const activityTime = (value: string) => {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "Invalid Date";
    return date.toDateString() === today ? shortTime.format(date) : full.format(date);
  };
  return { when, activityTime };
}

function sourceLabel(label?: string) {
  switch (label?.replace(/ · [a-f0-9]{16}$/, "").toLowerCase()) {
    case "turbostart dashboard":
      return "Turbostart dashboard";
    case "turbostart onboarding":
      return "Turbostart setup";
  }
}

function originText(origin: ConnectionOrigin) {
  const role = { owner: "Owner", admin: "Admin", member: "Member" }[origin.role];
  if (origin.self) return "You · " + role;
  return origin.email ? origin.email + " · " + role : "Workspace " + origin.role;
}

function ConnectionByline({ origin, entry }: { origin?: ConnectionOrigin; entry: Entry }) {
  if ("approvedAt" in entry) return null;
  return (
    <span className="mt-1.5 block min-w-0 text-xs text-[var(--ink-muted)] @3xl:mt-0 @3xl:w-[30%]">
      {origin ? (
        <>
          {origin.source === "confirmed" ? "Device user (confirmed)" : "Link created by"}{" "}
          <span className="mt-0.5 block font-medium [overflow-wrap:anywhere] text-[var(--ink-secondary)] @3xl:mt-1">
            {originText(origin)}
          </span>
        </>
      ) : sourceLabel(entry.label) === "Turbostart setup" ? (
        "Setup link · Creator unknown"
      ) : (
        "Origin not recorded"
      )}
    </span>
  );
}

function clientIdentity(client: Session | Device) {
  const platform = [client.browser, client.os].filter(Boolean).join(" on ");
  const name = sourceLabel(client.label) ? platform : client.label || platform;
  switch (client.deviceType) {
    case "mobile":
      return { Icon: Smartphone, name: name || "Phone" };
    case "tablet":
      return { Icon: Tablet, name: name || "Tablet" };
    case "bot":
      return { Icon: Bot, name: name || "Automation" };
    case "desktop":
      return { Icon: Monitor, name: name || "Computer" };
  }
  if ("approvedAt" in client) return { Icon: ShieldCheck, name: name || "Trusted device" };
  if (client.browser || client.method === "browser-session-cookie")
    return { Icon: AppWindow, name: name || "Browser session" };
  return { Icon: Terminal, name: name || "Client session" };
}

function details(entry: Entry, time: TimeFormatters) {
  if ("approvalPending" in entry)
    return {
      kind: "pairing",
      Icon: Link2,
      name:
        sourceLabel(entry.label) ||
        entry.label ||
        (entry.approvalPending ? "Device approval" : "Pairing link"),
      status: entry.approvalPending ? "Waiting for approval" : "Unused",
      activity: "Expires " + time.activityTime(entry.expiresAt),
      warning: "This link will stop working. Devices already paired will keep access.",
    } as const;
  if ("approvedAt" in entry)
    return {
      kind: "device",
      ...clientIdentity(entry),
      status: "Trusted",
      activity: "Approved " + time.activityTime(entry.approvedAt),
      warning:
        "T3 Connect will forget this device and end its sessions. It can reconnect automatically if device approval is off.",
    } as const;
  return {
    kind: "session",
    ...clientIdentity(entry),
    status: entry.connected === null ? "Status unknown" : entry.connected ? "Connected" : "Offline",
    activity: entry.lastConnectedAt
      ? (entry.connected ? "Since " : "Last connected ") + time.activityTime(entry.lastConnectedAt)
      : "Issued " + time.activityTime(entry.createdAt),
    warning:
      "This session will lose access. For T3 Connect, this also removes trust and ends other sessions on that device.",
  } as const;
}

function AccessDetails({
  entry,
  origin,
  time,
}: {
  entry: Entry;
  origin?: ConnectionOrigin;
  time: TimeFormatters;
}) {
  const fields: [string, string][] = [];
  if (origin) {
    fields.push([
      origin.source === "confirmed" ? "Device user" : "Link creator",
      origin.email ?? originText(origin),
    ]);
    fields.push([
      "Source",
      origin.source === "confirmed"
        ? "Identified by the workspace owner."
        : "The person who created the link may have shared it with someone else.",
    ]);
  }
  if ("method" in entry) {
    const method = Match.value(entry.method).pipe(
      Match.when("browser-session-cookie", () => "Browser"),
      Match.when("dpop-access-token", () => "Device-bound token"),
      Match.when("bearer-access-token", () => "Access token"),
      Match.orElse((value) => value),
    );
    fields.push(["Sign-in", method]);
    if (entry.lastConnectedAt) fields.push(["Last connected", time.when(entry.lastConnectedAt)]);
  }
  if (!("approvalPending" in entry)) {
    const source = sourceLabel(entry.label);
    if (source) fields.push(["Paired via", source]);
    const meta = [entry.deviceType === "unknown" ? null : entry.deviceType, entry.os, entry.browser]
      .filter(Boolean)
      .join(" · ");
    if (meta) fields.push(["Device", meta]);
    if (entry.ipAddress) {
      const loopback = entry.ipAddress === "::1" || entry.ipAddress.startsWith("127.");
      fields.push([
        "Reported IP",
        loopback ? `${entry.ipAddress} (recorded via proxy; re-pair to update)` : entry.ipAddress,
      ]);
    }
  }
  if ("approvedAt" in entry) fields.push(["Approved", time.when(entry.approvedAt)]);
  if ("createdAt" in entry) {
    fields.push(["Issued", time.when(entry.createdAt)], ["Expires", time.when(entry.expiresAt)]);
  }
  return (
    <dl className="mt-2 grid gap-x-4 gap-y-3 border-t border-[var(--border-subtle)] pt-3 pb-1 text-xs @sm:grid-cols-2 @2xl:grid-cols-3">
      {fields.map(([label, value]) => (
        <div key={label}>
          <dt className="text-[var(--ink-muted)]">{label}</dt>
          <dd className="mt-0.5 [overflow-wrap:anywhere] text-[var(--ink-primary)]">{value}</dd>
        </div>
      ))}
      {"permissions" in entry && (
        <div className="col-span-full">
          <dt className="text-[var(--ink-muted)]">Permissions</dt>
          <dd className="mt-1 grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-1 text-[var(--ink-secondary)]">
            {entry.permissions.length
              ? entry.permissions.map((scope) => (
                  <span className="[overflow-wrap:anywhere]" key={scope}>
                    {permissionNames.get(scope) ?? scope}
                  </span>
                ))
              : "None"}
          </dd>
        </div>
      )}
    </dl>
  );
}

const edgeEventLabels: Record<EdgeConnectionEvent["eventType"], string> = {
  ws_connect: "Connected",
  browser_pair: "Browser paired",
  token_exchange: "App sign-in",
};

export function ServerConnectionsPanel({
  server,
  onWake,
  onLinkChange,
}: {
  server: DashboardServer;
  onWake: () => void;
  onLinkChange: () => void;
}) {
  const [snapshot, setSnapshot] = useState<ServerConnections | null>(null);
  const [recentActivity, setRecentActivity] = useState<EdgeConnectionEvent[]>([]);
  const [sleeping, setSleeping] = useState(server.status === "sleeping");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConnectionTarget | null>(null);
  const [confirmAll, setConfirmAll] = useState<{ expireSetup: boolean } | null>(null);
  const started = useRef(false);
  const refresh = useRef<HTMLButtonElement>(null);

  async function check(
    wake = false,
    target?: ConnectionTarget,
    revokeAll?: { expireSetup?: boolean },
  ) {
    if (busy) return;
    setBusy(true);
    setError(null);
    if (target?.kind === "pairing" || revokeAll) onLinkChange();
    try {
      const { connections, recentActivity: activity } = await checkServerConnections(
        server,
        wake,
        target,
        revokeAll,
      );
      setSnapshot(connections);
      if (activity) setRecentActivity(activity);
      setSleeping(!connections);
      if (wake && connections) onWake();
    } catch (err) {
      setSnapshot(null);
      setError(err instanceof Error ? err.message : "Couldn’t load connections.");
    } finally {
      setConfirm(null);
      setConfirmAll(null);
      setBusy(false);
      if (target || revokeAll) requestAnimationFrame(() => refresh.current?.focus());
    }
  }

  useEffect(() => {
    if (!started.current) void check(false);
    started.current = true;
  }, []);

  const time = createTimeFormatters();
  const sessions = useMemo(() => {
    if (!snapshot?.sessions.length) return [];
    return snapshot.sessions
      .map((session) => ({
        session,
        ts: Date.parse(session.lastConnectedAt ?? session.createdAt),
      }))
      .toSorted((a, b) => Number(b.session.connected) - Number(a.session.connected) || b.ts - a.ts)
      .map((item) => item.session);
  }, [snapshot?.sessions]);
  const connected = sessions.filter((s) => s.connected).length;
  const groups: [string, readonly Entry[]][] = snapshot
    ? [
        ["Sessions", sessions],
        ["Pairing links", snapshot.pairings],
        ["Trusted T3 Connect devices", snapshot.devices],
      ]
    : [];

  const totalEntries =
    (snapshot?.sessions.length ?? 0) +
    (snapshot?.pairings.length ?? 0) +
    (snapshot?.devices.length ?? 0);

  return (
    <section
      id={"connections-" + server.id}
      aria-label={"Connections to " + server.handle}
      className="surface-well drawer @container mb-4 p-3.5 sm:p-5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
          <h3 className="flex items-center gap-2 text-[15px] font-semibold">
            <ShieldCheck className="size-[18px] text-[var(--accent)]" /> Server connections
          </h3>
          {snapshot && (
            <p className="text-xs tabular-nums text-[var(--ink-muted)] @md:ml-auto">
              Checked{" "}
              <time dateTime={snapshot.checkedAt} title={time.when(snapshot.checkedAt)}>
                {time.activityTime(snapshot.checkedAt)}
              </time>
            </p>
          )}
        </div>
        <div className="flex items-center gap-2 @md:ml-2">
          {snapshot && totalEntries > 0 && !confirmAll && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setConfirm(null);
                setConfirmAll({ expireSetup: true });
              }}
              className="btn-ghost min-h-9 cursor-pointer gap-1.5 px-2.5 text-xs font-medium hover:!bg-[var(--danger-bg)] hover:!text-[var(--danger-fg)] disabled:opacity-60"
            >
              <CircleSlash className="size-3.5" />
              <span>Revoke all</span>
            </button>
          )}
          <button
            type="button"
            ref={refresh}
            disabled={busy}
            onClick={() => void check(sleeping)}
            className="btn-secondary min-h-9 min-w-9 cursor-pointer px-2.5 disabled:opacity-60"
          >
            <RefreshCw
              className={busy ? "size-3.5 animate-spin motion-reduce:animate-none" : "size-3.5"}
            />
            <span className={sleeping ? "" : "max-sm:sr-only"}>
              {busy
                ? confirm || confirmAll
                  ? "Revoking…"
                  : "Checking…"
                : sleeping
                  ? "Wake and check"
                  : "Refresh"}
            </span>
          </button>
        </div>
      </div>
      {confirmAll && (
        <div className="mt-3 rounded-lg bg-[var(--danger-bg)] p-3 text-[13px]">
          <p className="font-semibold">Revoke all access to {server.handle}?</p>
          <p className="mt-1">
            This signs out every session, cancels unused pairing links, and removes trusted T3
            Connect devices. Everyone will need a fresh pairing link to reconnect.
          </p>
          <label className="mt-3 flex cursor-pointer items-start gap-2">
            <input
              type="checkbox"
              className="mt-0.5 size-4 shrink-0 accent-[var(--accent)]"
              disabled={busy}
              checked={confirmAll.expireSetup}
              onChange={(event) => setConfirmAll({ expireSetup: event.currentTarget.checked })}
            />
            <span>Also expire old Turbostart setup links for this server</span>
          </label>
          <div className="mt-3 flex flex-wrap justify-end gap-2">
            <button
              type="button"
              className="btn-secondary min-h-9 cursor-pointer px-3"
              disabled={busy}
              onClick={() => setConfirmAll(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn-danger min-h-9 cursor-pointer px-3"
              disabled={busy}
              onClick={() => void check(true, undefined, confirmAll)}
            >
              {busy ? "Revoking…" : "Confirm revoke all"}
            </button>
          </div>
        </div>
      )}
      {sleeping && (
        <p className="mt-3 text-[13px] text-[var(--ink-secondary)]">
          This server is asleep. Wake it to check which devices can still connect and review unused
          pairing links.
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 text-[13px] text-[var(--danger-fg)]">
          {error}
        </p>
      )}
      {snapshot && (
        <>
          <p role="status" className="sr-only">
            {snapshot.live && `${connected} connected. `}
            {sessions.length} {sessions.length === 1 ? "session" : "sessions"}.{" "}
            {snapshot.pairings.length}{" "}
            {snapshot.pairings.length === 1 ? "pairing link" : "pairing links"}.{" "}
            {snapshot.devices.length} trusted {snapshot.devices.length === 1 ? "device" : "devices"}
            .
          </p>
          {groups.every(([, entries]) => !entries.length) && (
            <p className="mt-4 text-[13px] text-[var(--ink-secondary)]">
              No sessions, pairing links or trusted devices.
            </p>
          )}
          {!snapshot.live && (
            <p className="mt-2 text-[13px] text-[var(--warning-fg)]" role="status">
              Live status is unavailable. These sessions still have access.
            </p>
          )}
          {snapshot.revocation && !busy && (
            <p role="status" className="mt-2 text-[13px]">
              {Match.value(snapshot.revocation).pipe(
                Match.when(
                  "revoked_all",
                  () => "All sessions, pairing links and trusted devices were revoked.",
                ),
                Match.when("revoked", () => "Access revoked. The list has been refreshed."),
                Match.when(
                  "gone",
                  () =>
                    "That entry was already gone. Review the refreshed sessions for any new access.",
                ),
                Match.exhaustive,
              )}
              {snapshot.setupLinksExpired === true && " Previous setup links have expired."}
              {snapshot.setupLinksExpired === false && " No previous setup links were found."}
            </p>
          )}
          {groups.map(
            ([title, entries]) =>
              entries.length > 0 && (
                <div key={title} className="mt-4">
                  <h4 className="mb-2 flex items-center gap-2 text-[13px] font-medium text-[var(--ink-secondary)]">
                    {title}
                    <span className="rounded-md bg-[var(--surface-hover)] px-1.5 text-[11px] leading-[18px] tabular-nums">
                      {entries.length}
                    </span>
                    {entries === sessions && sessions.length > 1 && snapshot.live && (
                      <span className="ml-auto flex items-center gap-1.5 text-xs font-normal text-[var(--ink-muted)]">
                        {connected} connected
                      </span>
                    )}
                  </h4>
                  <ul className="divide-y divide-[var(--border-subtle)] rounded-[9px] border border-[var(--border-subtle)] bg-[var(--surface-canvas)] px-3 @xl:px-4">
                    {entries.map((entry) => {
                      const { kind, name, Icon, status, activity, warning } = details(entry, time);
                      const target = { kind, id: entry.id };
                      const shortId = entry.id.slice(0, 8);
                      const origin = snapshot.origins?.[entry.id];
                      const confirming = confirm?.id === entry.id && confirm.kind === kind;
                      const active = "connected" in entry && entry.connected;
                      const access = "permissions" in entry &&
                        entry.permissions.includes("access:write") && (
                          <span className="inline-flex items-center gap-1.5 text-xs text-[var(--ink-secondary)]">
                            <KeyRound className="size-3.5 text-[var(--warning-fg)]" />
                            Can manage access
                          </span>
                        );
                      return (
                        <li key={entry.id} className="flex flex-wrap items-start gap-x-3 py-3">
                          <details className="group min-w-0 basis-full @xl:flex-1">
                            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-3 rounded-md focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--accent)] focus-visible:outline-solid [&::-webkit-details-marker]:hidden">
                              <span
                                className={`grid size-9 shrink-0 place-items-center rounded-[10px] ${kind === "pairing" ? "bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--accent)]" : "bg-[var(--surface-recessed)] text-[var(--ink-secondary)]"}`}
                              >
                                <Icon className="size-[18px]" strokeWidth={1.8} />
                              </span>
                              <span className="min-w-0 flex-1 @3xl:contents">
                                <span className="block min-w-0 flex-1">
                                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                    <span className="text-[13px] font-medium [overflow-wrap:anywhere]">
                                      {name}
                                    </span>
                                    <span
                                      className={`inline-flex items-center gap-1.5 rounded-full px-2 text-[11px] font-medium leading-5 ${active ? "bg-[var(--signal-bg)] text-[var(--signal-fg)]" : "bg-[var(--surface-recessed)] text-[var(--ink-secondary)]"}`}
                                    >
                                      {active && (
                                        <span className="size-1.5 rounded-full bg-[var(--signal)]" />
                                      )}
                                      {status}
                                    </span>
                                  </span>
                                  <span className="mt-1 flex flex-wrap items-center gap-x-2 text-xs tabular-nums text-[var(--ink-muted)]">
                                    {activity}
                                    <span className="font-mono text-[11px]">ID {shortId}</span>
                                  </span>
                                </span>
                                <ConnectionByline entry={entry} origin={origin} />
                              </span>
                              <span className="hidden @xl:inline-flex @3xl:w-36">{access}</span>
                              <ChevronDown className="size-4 text-[var(--ink-muted)] transition-transform group-open:rotate-180 group-hover:text-[var(--ink-primary)] motion-reduce:transition-none" />
                            </summary>
                            <AccessDetails entry={entry} origin={origin} time={time} />
                          </details>
                          {!confirming && (
                            <div className="mt-2 flex w-full items-center justify-between gap-1.5 border-t border-[var(--border-subtle)] pt-1 @xl:mt-1 @xl:w-auto @xl:border-t-0 @xl:border-l @xl:pt-0 @xl:pl-2 @max-xl:-mb-1.5">
                              <span className="inline-flex @xl:hidden">{access}</span>
                              <button
                                type="button"
                                disabled={busy}
                                className="btn-ghost min-h-9 cursor-pointer gap-1.5 px-2 text-xs font-medium hover:!bg-[var(--danger-bg)] hover:!text-[var(--danger-fg)] focus-visible:text-[var(--danger-fg)]"
                                onClick={() => setConfirm(target)}
                                aria-label={`Revoke ${name} ${shortId}`}
                              >
                                <CircleSlash className="size-3.5" /> Revoke
                              </button>
                            </div>
                          )}
                          {confirming && (
                            <div className="mt-3 w-full rounded-lg bg-[var(--danger-bg)] p-3 text-[13px]">
                              <p className="font-semibold [overflow-wrap:anywhere]">
                                Revoke {name} ({shortId}) on {server.handle}?
                              </p>
                              {origin && (
                                <p className="mt-1 [overflow-wrap:anywhere]">
                                  {origin.source === "confirmed"
                                    ? "Device user"
                                    : "Link created by"}{" "}
                                  {originText(origin)}
                                </p>
                              )}
                              <p className="mt-1">{warning}</p>
                              <label className="mt-3 flex cursor-pointer items-start gap-2">
                                <input
                                  type="checkbox"
                                  className="mt-0.5 size-4 shrink-0 accent-[var(--accent)]"
                                  disabled={busy}
                                  checked={!!confirm.expireSetup}
                                  onChange={(event) =>
                                    setConfirm({
                                      ...target,
                                      expireSetup: event.currentTarget.checked,
                                    })
                                  }
                                />
                                <span>
                                  Also expire old Turbostart setup links for this server
                                  <span className="mt-0.5 block text-xs">
                                    Someone with a setup link may be able to request a new pairing
                                    link.
                                  </span>
                                </span>
                              </label>
                              <div className="mt-3 flex flex-wrap justify-end gap-2">
                                <button
                                  type="button"
                                  className="btn-secondary min-h-9 cursor-pointer px-3"
                                  disabled={busy}
                                  onClick={() => setConfirm(null)}
                                >
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  className="btn-danger min-h-9 cursor-pointer px-3"
                                  disabled={busy}
                                  onClick={() => void check(false, confirm)}
                                >
                                  {busy ? "Revoking…" : "Confirm revoke"}
                                </button>
                              </div>
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                  {entries === sessions && sessions.some((s) => s.connected === false) && (
                    <p className="mt-2 text-xs text-[var(--ink-muted)]">
                      Offline sessions can reconnect until they expire or you revoke them.
                    </p>
                  )}
                </div>
              ),
          )}
        </>
      )}
      {recentActivity.length > 0 && (
        <div className="mt-4">
          <h4 className="mb-2 flex items-center gap-2 text-[13px] font-medium text-[var(--ink-secondary)]">
            Recent edge activity
            <span className="rounded-md bg-[var(--surface-hover)] px-1.5 text-[11px] leading-[18px] tabular-nums">
              {recentActivity.length}
            </span>
          </h4>
          <ul className="divide-y divide-[var(--border-subtle)] rounded-[9px] border border-[var(--border-subtle)] bg-[var(--surface-canvas)] px-3 @xl:px-4">
            {recentActivity.map((event) => {
              const location = [event.city, event.country].filter(Boolean).join(", ");
              const network = [event.asOrganization, event.asn ? `AS${event.asn}` : null]
                .filter(Boolean)
                .join(" · ");
              return (
                <li
                  key={event.id}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-xs"
                >
                  <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-[var(--surface-recessed)] text-[var(--ink-secondary)]">
                    <Globe className="size-3.5" strokeWidth={1.8} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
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
                    </span>
                    {(location || network) && (
                      <span className="mt-0.5 block text-[11px] text-[var(--ink-muted)]">
                        {[location, network].filter(Boolean).join(" · ")}
                      </span>
                    )}
                  </span>
                  <time
                    dateTime={event.createdAt}
                    title={time.when(event.createdAt)}
                    className="tabular-nums text-[var(--ink-muted)]"
                  >
                    {time.activityTime(event.createdAt)}
                  </time>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}
