import type { D1Database } from "@cloudflare/workers-types";
import type { OperatorActivity, OperatorRequestOutcome, TenantRouteRecord } from "@turbostart/core";
import { summarizeUserAgent } from "./edge-activity.ts";
import { T3_UPLOAD_PATH } from "./routing.ts";

const day = 86_400_000;

function requestStep(request: Request, path: string): OperatorRequestOutcome["step"] | null {
  if (path === "/ws" && request.headers.get("upgrade")?.toLowerCase() === "websocket")
    return "socket";
  const check =
    request.method === "OPTIONS" && request.headers.get("access-control-request-method") === "POST";
  if (!check && request.method !== "POST") return null;
  if (path === "/api/auth/websocket-ticket/rpc" || path === "/api/auth/websocket-ticket")
    return check ? "ticket_check" : "ticket";
  if (T3_UPLOAD_PATH.test(path)) return check ? "upload_check" : "upload";
  return null;
}

export async function recordOperatorActivity(
  db: D1Database,
  route: TenantRouteRecord,
  request: Request,
  source: OperatorRequestOutcome["source"],
  status: number,
  started: number,
  now = Date.now(),
) {
  if (route.publicDemo) return;
  const step = requestStep(request, new URL(request.url).pathname);
  if (!step) return;
  const ok = status >= 200 && status < 300;
  // A successful preflight or ticket is not evidence of a connection or upload.
  if (ok && step !== "socket" && step !== "upload") return;
  const success = step === "socket" ? status === 101 : ok;
  const operation = step === "upload" || step === "upload_check" ? "upload" : "connect";
  const client = summarizeUserAgent(request.headers.get("user-agent")) ?? "Unknown client";
  await db
    .prepare(
      `INSERT INTO operator_activity
       (instance_id, client, operation, step, source, success, status_code, latency_ms, observed_at)
     SELECT id, ?, ?, ?, ?, ?, ?, ?, ? FROM instances
     WHERE handle = ? AND sprite_name = ? AND status != 'deleted'`,
    )
    .bind(
      client,
      operation,
      step,
      source,
      Number(success),
      status,
      Math.max(0, now - started),
      now,
      route.handle,
      route.spriteName,
    )
    .run();
}

export async function listOperatorActivity(
  db: D1Database,
  now = Date.now(),
): Promise<OperatorActivity> {
  // Return the latest success and failure separately for each server, client type and operation.
  const { results } = await db
    .prepare(
      `SELECT instance_id AS instanceId, client, operation, step, source, status_code AS statusCode,
            latency_ms AS latencyMs, observed_at AS observedAt, success, total AS count
     FROM (
       SELECT *, COUNT(*) OVER client_outcome AS total,
              ROW_NUMBER() OVER (client_outcome ORDER BY observed_at DESC, id DESC) AS position
       FROM operator_activity WHERE observed_at >= ?
       WINDOW client_outcome AS (PARTITION BY instance_id, client, operation, success)
     ) WHERE position = 1 ORDER BY observed_at DESC`,
    )
    .bind(now - day)
    .all<Omit<OperatorRequestOutcome, "success"> & { success: number }>();
  return {
    checkedAt: now,
    outcomes: results.map((row) => ({ ...row, success: row.success === 1 })),
  };
}

export function pruneOperatorActivity(db: D1Database, now = Date.now()) {
  return db
    .prepare("DELETE FROM operator_activity WHERE observed_at < ?")
    .bind(now - day)
    .run();
}

export async function recordAuditEvent(
  db: D1Database,
  handle: string,
  eventType: "update" | "wake" | "restart" | "health_check",
  statusCode: number,
  latencyMs: number,
  detail: string,
): Promise<void> {
  try {
    await db
      .prepare(
        `INSERT INTO health_events (id, instance_handle, event_type, status_code, latency_ms, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        crypto.randomUUID(),
        handle,
        eventType,
        statusCode,
        Math.max(0, Math.round(latencyMs)),
        detail.slice(0, 240),
        new Date().toISOString(),
      )
      .run();
  } catch {
    // Non-fatal operational audit insert.
  }
}
