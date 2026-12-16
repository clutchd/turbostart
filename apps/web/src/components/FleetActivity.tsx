import type {
  OperatorActivity,
  OperatorInstanceView,
  OperatorRequestOutcome,
} from "@turbostart/core";
import { AlertCircle, ArrowUpFromLine, Check, Monitor, Radio } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchOperatorActivity } from "../api.ts";

type Outcome = OperatorRequestOutcome;
export interface ClientResult {
  client: string;
  operation: Outcome["operation"];
  passed?: Outcome;
  failed?: Outcome;
}

const dateTime = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
});

export function activityTime(value: number | string) {
  return dateTime.format(new Date(value));
}

const steps = {
  ticket_check: "Connection preflight",
  ticket: "Connection ticket",
  socket: "WebSocket",
  upload_check: "Upload preflight",
  upload: "File upload",
};
const sources = { router: "Router", proxy: "Proxy", upstream: "Server" };

export function needsRetry(row: ClientResult) {
  return (
    row.failed !== undefined && (!row.passed || row.failed.observedAt >= row.passed.observedAt)
  );
}

export function groupOutcomes(outcomes: readonly Outcome[]) {
  const results = new Map<string, ClientResult[]>();
  for (const outcome of outcomes) {
    const { instanceId, client, operation } = outcome;
    const rows = results.get(instanceId) ?? [];
    let row = rows.find((item) => item.client === client && item.operation === operation);
    if (!row) {
      row = { client, operation };
      rows.push(row);
      results.set(instanceId, rows);
    }
    if (outcome.success) row.passed = outcome;
    else row.failed = outcome;
  }
  return results;
}

export function useFleetActivity() {
  const [data, setData] = useState<OperatorActivity | null>(null);
  const [failed, setFailed] = useState(false);
  const pending = useRef(false);
  const refresh = useCallback(async () => {
    if (pending.current || document.hidden) return;
    pending.current = true;
    try {
      setData(await fetchOperatorActivity());
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      pending.current = false;
    }
  }, []);
  useEffect(() => {
    void refresh();
    const id = window.setInterval(refresh, 30_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [refresh]);
  const results = useMemo(() => groupOutcomes(data?.outcomes ?? []), [data]);
  return { data, failed, results, refresh };
}

export function routeWarning(instance: OperatorInstanceView) {
  if (!instance.hasKvRoute) return "Missing route";
  if (!instance.routeMatchesSprite) return "Route mismatch";
  if (instance.routeStatus === "suspended") return "Route suspended";
  if (!instance.originHardened && !instance.publicDemo) return "Origin protection missing";
  if (instance.status === "error") return "Server error";
  return null;
}

export function ActivitySummary({
  instance,
  rows,
  available,
}: {
  instance: OperatorInstanceView;
  rows: readonly ClientResult[];
  available: boolean;
}) {
  const reason = routeWarning(instance);
  const failed = rows.find(needsRetry);
  if (reason || failed) {
    return (
      <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--warning-fg)]">
        <AlertCircle className="size-3.5 shrink-0" />
        {reason ?? (failed?.operation === "upload" ? "Upload failed" : "Connection failed")}
      </div>
    );
  }
  if (instance.publicDemo || !available || !rows.length)
    return (
      <span className="text-xs text-[var(--ink-muted)]">
        {instance.publicDemo ? "Public demo" : available ? "No activity yet" : "—"}
      </span>
    );
  return (
    <div className="flex flex-col gap-1 text-xs text-[var(--ink-secondary)]">
      {(["connect", "upload"] as const).map((op) => {
        const count = rows
          .filter((r) => r.operation === op)
          .reduce((n, r) => n + (r.passed?.count ?? 0), 0);
        const Icon = op === "connect" ? Radio : ArrowUpFromLine;
        return (
          <span key={op} className="flex items-center gap-1.5">
            <Icon className="size-3.5 text-[var(--ink-muted)]" />
            {count} {op === "connect" ? "connection" : "upload"}
            {count === 1 ? "" : "s"}
          </span>
        );
      })}
    </div>
  );
}

export function ActivityBreakdown({
  rows,
  available,
}: {
  rows: readonly ClientResult[];
  available: boolean;
}) {
  return (
    <section aria-label="Connection and upload outcomes">
      <h4 className="tui-label mb-2 flex items-center gap-1.5">
        <Monitor className="size-3.5" /> Client activity · last 24 hours
      </h4>
      {!available || !rows.length ? (
        <p className="text-xs text-[var(--ink-muted)]">
          {available
            ? "No connection or upload attempts recorded yet. Existing sessions appear below."
            : "No activity data available."}
        </p>
      ) : (
        <>
          <ul className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-canvas)] px-3">
            {rows.map((row) => {
              const pending = needsRetry(row);
              const Icon = pending ? AlertCircle : Check;
              return (
                <li
                  className="grid gap-1.5 py-3 text-xs sm:grid-cols-[1.1fr_1fr_1.3fr] sm:gap-3"
                  key={row.client + row.operation}
                >
                  <div>
                    <div className="font-medium">{row.client}</div>
                    <div
                      className="mt-1 flex items-center gap-1"
                      style={{ color: pending ? "var(--warning-fg)" : "var(--signal-fg)" }}
                    >
                      <Icon className="size-3.5 shrink-0" />
                      {row.operation === "connect" ? "Connection" : "Upload"}{" "}
                      {pending ? "failed" : row.failed ? "succeeded after failure" : "succeeded"}
                    </div>
                  </div>
                  <div className="text-[var(--ink-secondary)]">
                    {row.passed ? (
                      <>
                        <span className="tabular-nums">
                          {row.passed.count} succeeded · {row.passed.latencyMs} ms latest
                        </span>
                        <div className="mt-1 tabular-nums text-[var(--ink-muted)]">
                          {activityTime(row.passed.observedAt)}
                        </div>
                      </>
                    ) : (
                      "No success recorded"
                    )}
                  </div>
                  <div className="text-[var(--ink-secondary)]">
                    {row.failed ? (
                      <>
                        <span>
                          {row.failed.count} failed · {sources[row.failed.source]}{" "}
                          {row.failed.statusCode}
                        </span>
                        <div className="mt-1 tabular-nums text-[var(--ink-muted)]">
                          {steps[row.failed.step]} · {activityTime(row.failed.observedAt)}
                        </div>
                      </>
                    ) : (
                      "No failures recorded"
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="mt-1.5 text-[11px] text-[var(--ink-muted)]">
            Grouped by app and operating system. Multiple devices can share a row. Only opened
            connections and accepted uploads count as successes.
          </p>
        </>
      )}
    </section>
  );
}
