import type { OperatorActivity, OperatorRequestOutcome, TenantRouteRecord } from "@turbostart/core";
import { healthEvents, instances, operatorActivity } from "@turbostart/core/schema";
import { and, getTableColumns, desc, eq, gte, lt, ne, sql } from "drizzle-orm";
import type { Database } from "./database.ts";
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
  db: Database,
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
    .insert(operatorActivity)
    .select(
      db
        .select({
          id: sql`null`.as("id"),
          instanceId: instances.id,
          client: sql`${client}`.as("client"),
          operation: sql`${operation}`.as("operation"),
          step: sql`${step}`.as("step"),
          source: sql`${source}`.as("source"),
          success: sql`${Number(success)}`.as("success"),
          statusCode: sql`${status}`.as("status_code"),
          latencyMs: sql`${Math.max(0, now - started)}`.as("latency_ms"),
          observedAt: sql`${now}`.as("observed_at"),
        })
        .from(instances)
        .where(
          and(
            eq(instances.handle, route.handle),
            eq(instances.spriteName, route.spriteName),
            ne(instances.status, "deleted"),
          ),
        ),
    )
    .run();
}

export async function listOperatorActivity(
  db: Database,
  now = Date.now(),
): Promise<OperatorActivity> {
  // Return the latest success and failure separately for each server, client type and operation.
  const partition = sql`partition by ${operatorActivity.instanceId}, ${operatorActivity.client}, ${operatorActivity.operation}, ${operatorActivity.success}`;
  const ranked = db
    .select({
      ...getTableColumns(operatorActivity),
      total: sql<number>`count(*) over (${partition})`.as("total"),
      position:
        sql<number>`row_number() over (${partition} order by ${operatorActivity.observedAt} desc, ${operatorActivity.id} desc)`.as(
          "position",
        ),
    })
    .from(operatorActivity)
    .where(gte(operatorActivity.observedAt, now - day))
    .as("ranked");
  const results = await db
    .select({
      instanceId: ranked.instanceId,
      client: ranked.client,
      operation: ranked.operation,
      step: ranked.step,
      source: ranked.source,
      statusCode: ranked.statusCode,
      latencyMs: ranked.latencyMs,
      observedAt: ranked.observedAt,
      success: ranked.success,
      count: ranked.total,
    })
    .from(ranked)
    .where(eq(ranked.position, 1))
    .orderBy(desc(ranked.observedAt))
    .all();
  return {
    checkedAt: now,
    outcomes: results.map((row) => ({ ...row, success: row.success === 1 })),
  };
}

export function pruneOperatorActivity(db: Database, now = Date.now()) {
  return db
    .delete(operatorActivity)
    .where(lt(operatorActivity.observedAt, now - day))
    .run();
}

export async function recordAuditEvent(
  db: Database,
  handle: string,
  eventType: "update" | "wake" | "restart" | "health_check",
  statusCode: number,
  latencyMs: number,
  detail: string,
): Promise<void> {
  try {
    await db
      .insert(healthEvents)
      .values({
        id: crypto.randomUUID(),
        instanceHandle: handle,
        eventType,
        statusCode,
        latencyMs: Math.max(0, Math.round(latencyMs)),
        detail: detail.slice(0, 240),
        createdAt: new Date().toISOString(),
      })
      .run();
  } catch {
    // Non-fatal operational audit insert.
  }
}
