import type * as cf from "@cloudflare/workers-types";
import {
  type MachineTier,
  type OperatorEdgeActivityItem,
  type OperatorFleetRolloutView,
  type OperatorHealthEvent,
  type OperatorInstanceView,
  type OperatorOverviewPayload,
  type TenantRouteRecord,
  routeKeyForHandle,
} from "@turbostart/core";
import * as Schema from "effect/Schema";
import { isPlatformOperator, randomHex, resolveAppHost } from "./auth.ts";
import { T3_HEALTH_PATH, T3_SERVICE_NAME, T3_SERVICE_PORT } from "./blueprint.ts";
import { checkConnections, connectionOrigins, ConnectionsRequest } from "./connections.ts";
import { type DashboardDeps, corsHeadersForRequest } from "./dashboard-api.ts";
import { getActiveSpritesClient } from "./onboarding.ts";
import { listOperatorActivity } from "./operator-activity.ts";
import { hardenSpriteOrigin } from "./origin-hardening.ts";
import { WorkerSpritesClient } from "./sprites-worker.ts";
import { Sprites2Client } from "./sprites2-worker.ts";
import { verifiedAccount } from "./workos.ts";

interface OperatorInstanceRow {
  readonly id: string;
  readonly org_id: string;
  readonly handle: string;
  readonly sprite_name: string;
  readonly public_url: string;
  readonly status: string;
  readonly t3_version: string | null;
  readonly last_checkpoint_id: string | null;
  readonly owner_email: string | null;
  readonly provider: string | null;
  readonly machine_tier: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly org_slug: string;
  readonly org_name: string;
  readonly org_kind: string;
  readonly org_owner_email: string;
  readonly subscription_status: string | null;
  readonly members_see_all: number;
}

const OperatorActionPayload = Schema.Struct({
  serverId: Schema.String,
  action: Schema.Literals(["wake", "restart", "suspend", "reactivate", "health"]),
});

function jsonWithCors(request: Request, baseDomain: string, data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...corsHeadersForRequest(request, baseDomain),
    },
  });
}

function normalizeTier(raw: string | null): MachineTier {
  if (raw === "standard" || raw === "pro") return raw;
  return "starter";
}

function parseOriginAllowed(request: Request, deps: DashboardDeps): boolean {
  const appHost = resolveAppHost(deps.baseDomain, deps.stage);
  const expectedOrigin = `https://${appHost}`;
  const origin = request.headers.get("origin");
  if (!origin) return false;
  if (origin === expectedOrigin) return true;
  return (
    deps.stage !== "prod" &&
    deps.stage !== "production" &&
    /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin)
  );
}

async function recordAuditEvent(
  db: cf.D1Database,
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

async function listRecentEdgeActivitySafe(
  db: cf.D1Database,
  handle: string,
  limit = 20,
): Promise<OperatorEdgeActivityItem[]> {
  try {
    const { results } = await db
      .prepare(
        `SELECT id, event_type, client_ip, country, city, asn, as_organization, client_summary, created_at
         FROM connection_events
         WHERE instance_handle = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .bind(handle, limit)
      .all<{
        id: string;
        event_type: "ws_connect" | "browser_pair" | "token_exchange";
        client_ip: string | null;
        country: string | null;
        city: string | null;
        asn: number | null;
        as_organization: string | null;
        client_summary: string | null;
        created_at: string;
      }>();
    return (results ?? []).map((row) => ({
      id: row.id,
      eventType: row.event_type,
      clientIp: row.client_ip,
      country: row.country,
      city: row.city,
      asn: row.asn,
      asOrganization: row.as_organization,
      clientSummary: row.client_summary,
      createdAt: row.created_at,
    }));
  } catch {
    return [];
  }
}

async function listRecentRolloutsSafe(db: cf.D1Database): Promise<OperatorFleetRolloutView[]> {
  try {
    const { results } = await db
      .prepare(
        `SELECT r.id, r.release, r.pilot, r.state, r.wake, r.reason, r.updated_at,
                COUNT(t.instance) AS total,
                SUM(CASE WHEN t.state = 'verified' THEN 1 ELSE 0 END) AS verified,
                SUM(CASE WHEN t.state = 'failed' THEN 1 ELSE 0 END) AS failed
         FROM fleet_rollouts r
         LEFT JOIN fleet_targets t ON t.rollout = r.id
         GROUP BY r.id
         ORDER BY r.updated_at DESC
         LIMIT 10`,
      )
      .all<{
        id: string;
        release: string;
        pilot: string;
        state: string;
        wake: number;
        reason: string | null;
        updated_at: number;
        total: number;
        verified: number | null;
        failed: number | null;
      }>();
    return (results ?? []).map((row) => ({
      id: row.id,
      release: row.release,
      pilot: row.pilot,
      state: row.state,
      wake: row.wake === 1,
      reason: row.reason,
      verified: Number(row.verified ?? 0),
      total: Number(row.total ?? 0),
      failed: Number(row.failed ?? 0),
      updatedAt: row.updated_at,
    }));
  } catch {
    return [];
  }
}

function spritesClientForProvider(deps: DashboardDeps, provider: string | null) {
  if (provider === "fly-sprite" && deps.flyApiToken) {
    return new WorkerSpritesClient(deps.flyApiToken, deps.flyOrg);
  }
  return getActiveSpritesClient(deps);
}

/**
 * Platform-operator developer tools API (`/api/operator/*`).
 * Always returns `404` to non-operators, unauthenticated callers, legacy non-WorkOS sessions,
 * and bearer/agent tokens so these endpoints are never discoverable or accessible outside
 * the allowlisted WorkOS browser account(s).
 */
export async function handleOperatorRequest(
  request: Request,
  deps: DashboardDeps,
): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;
  if (!pathname.startsWith("/api/operator/")) return null;

  const method = request.method.toUpperCase();
  const notFound = () => jsonWithCors(request, deps.baseDomain, { error: "Not found" }, 404);

  // Browser WorkOS session cookie only — never accept bearer or agent credentials.
  if (request.headers.has("authorization")) return notFound();
  const account = await verifiedAccount(request, deps);
  if (!isPlatformOperator(account, deps.operatorEmails)) return notFound();
  if (!account) return notFound();

  if (method !== "GET" && !parseOriginAllowed(request, deps)) {
    return jsonWithCors(request, deps.baseDomain, { error: "Unexpected origin." }, 403);
  }

  if (pathname === "/api/operator/activity" && method === "GET") {
    const activity = await listOperatorActivity(deps.db).catch(() => null);
    return activity
      ? jsonWithCors(request, deps.baseDomain, activity)
      : jsonWithCors(request, deps.baseDomain, { error: "Activity is unavailable." }, 503);
  }

  // --- GET /api/operator/overview ---
  if (pathname === "/api/operator/overview" && method === "GET") {
    const [instanceRows, rollouts, liveInventory] = await Promise.all([
      deps.db
        .prepare(
          `SELECT i.id, i.org_id, i.handle, i.sprite_name, i.public_url, i.status, i.t3_version,
                  i.last_checkpoint_id, i.owner_email, i.provider, i.machine_tier,
                  i.created_at, i.updated_at,
                  o.slug AS org_slug, o.name AS org_name, o.kind AS org_kind,
                  o.owner_email AS org_owner_email, o.subscription_status, o.members_see_all
           FROM instances i
           JOIN organizations o ON o.id = i.org_id
           WHERE i.status != 'deleted'
           ORDER BY i.created_at DESC
           LIMIT 500`,
        )
        .all<OperatorInstanceRow>(),
      listRecentRolloutsSafe(deps.db),
      deps.sprites2ApiToken
        ? new Sprites2Client(deps.sprites2ApiToken)
            .listSprites()
            .then((list) => new Map(list.map((vm) => [vm.name, vm.status])))
            .catch(() => new Map<string, string>())
        : Promise.resolve(new Map<string, string>()),
    ]);

    const rows = instanceRows.results ?? [];
    const routes = await Promise.all(
      rows.map((row) =>
        deps.kv.get<TenantRouteRecord>(routeKeyForHandle(row.handle), "json").catch(() => null),
      ),
    );

    const workspaceIds = new Set<string>();
    const instances: OperatorInstanceView[] = rows.map((row, index) => {
      workspaceIds.add(row.org_id);
      const route = routes[index] ?? null;
      const liveStatus = liveInventory.get(row.sprite_name) ?? null;
      const effectiveStatus =
        liveStatus === "running"
          ? "running"
          : liveStatus === "cold" || liveStatus === "warm" || liveStatus === "sleeping"
            ? "sleeping"
            : row.status;
      return {
        id: row.id,
        handle: row.handle,
        publicUrl: row.public_url,
        spriteName: row.sprite_name,
        provider: row.provider ?? "fly-sprite-v2",
        status: effectiveStatus,
        liveSpriteStatus: liveStatus,
        t3Version: row.t3_version,
        machineTier: normalizeTier(row.machine_tier),
        baselineCheckpointId: row.last_checkpoint_id,
        ownerEmail: row.owner_email,
        orgId: row.org_id,
        orgSlug: row.org_slug,
        orgName: row.org_name,
        orgKind: row.org_kind,
        orgOwnerEmail: row.org_owner_email,
        subscriptionStatus: row.subscription_status,
        membersSeeAll: row.members_see_all === 1,
        hasKvRoute: Boolean(route),
        originHardened: Boolean(route?.originSecret),
        routeStatus: route?.status ?? null,
        publicDemo: Boolean(route?.publicDemo),
        routeMatchesSprite: Boolean(route && route.spriteName === row.sprite_name),
        routeUpdatedAt: route?.updatedAt ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });

    const summary = {
      totalInstances: instances.length,
      running: instances.filter((i) => i.status === "running").length,
      sleeping: instances.filter((i) => i.status === "sleeping").length,
      routeDrift: instances.filter((i) => !i.hasKvRoute || !i.routeMatchesSprite).length,
      workspaces: workspaceIds.size,
    };

    const payload: OperatorOverviewPayload = {
      stage: deps.stage,
      tenantDomain: resolveAppHost(deps.baseDomain, deps.stage),
      checkedAt: new Date().toISOString(),
      summary,
      instances,
      rollouts,
    };
    return jsonWithCors(request, deps.baseDomain, payload);
  }

  // --- POST /api/operator/instances/:handle/harden-origin ---
  const hardenMatch = /^\/api\/operator\/instances\/([a-z0-9-]+)\/harden-origin$/.exec(pathname);
  if (hardenMatch && method === "POST") {
    const handle = hardenMatch[1]!;
    const startedAt = Date.now();
    const instance = await deps.db
      .prepare(
        "SELECT id, sprite_name FROM instances WHERE handle = ? AND status != 'deleted' ORDER BY created_at DESC LIMIT 1",
      )
      .bind(handle)
      .first<{ id: string; sprite_name: string }>();
    if (instance?.sprite_name.startsWith("ts-golden-")) {
      return jsonWithCors(request, deps.baseDomain, { error: "Cannot target golden images." }, 403);
    }

    const result = await hardenSpriteOrigin(deps, handle);
    const latencyMs = Date.now() - startedAt;
    if (!result.ok) {
      await recordAuditEvent(
        deps.db,
        handle,
        "update",
        result.status,
        latencyMs,
        `Operator harden-origin failed (${account.email}): ${result.error}`,
      );
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: result.error, ...(result.detail ? { detail: result.detail } : {}) },
        result.status,
      );
    }
    await recordAuditEvent(
      deps.db,
      handle,
      "update",
      200,
      latencyMs,
      `Origin hardened by operator (${account.email})`,
    );
    return jsonWithCors(request, deps.baseDomain, { ...result, latencyMs });
  }

  // --- POST /api/operator/instances/:handle/connections ---
  const connMatch = /^\/api\/operator\/instances\/([a-z0-9-]+)\/connections$/.exec(pathname);
  if (connMatch && method === "POST") {
    const handle = connMatch[1]!;
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonWithCors(request, deps.baseDomain, { error: "Invalid JSON body." }, 400);
    }
    const decoded = Schema.decodeUnknownOption(ConnectionsRequest)(body);
    if (decoded._tag === "None") {
      return jsonWithCors(request, deps.baseDomain, { error: "Invalid access check." }, 400);
    }
    const input = decoded.value;

    const instance = await deps.db
      .prepare(
        `SELECT i.id, i.org_id, i.handle, i.sprite_name, i.provider, o.slug AS org_slug
         FROM instances i
         JOIN organizations o ON o.id = i.org_id
         WHERE i.handle = ? AND i.status != 'deleted'
         ORDER BY i.created_at DESC LIMIT 1`,
      )
      .bind(handle)
      .first<{
        id: string;
        org_id: string;
        handle: string;
        sprite_name: string;
        provider: string | null;
        org_slug: string;
      }>();
    if (!instance)
      return jsonWithCors(request, deps.baseDomain, { error: "Server not found." }, 404);
    if (instance.id !== input.serverId) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "This server changed. Reload Dev tools." },
        409,
      );
    }

    const startedAt = Date.now();
    try {
      const sprites = spritesClientForProvider(deps, instance.provider);
      const [snapshot, recentActivity] = await Promise.all([
        checkConnections(sprites, instance.sprite_name, input),
        listRecentEdgeActivitySafe(deps.db, handle),
      ]);
      const connections = snapshot && {
        ...snapshot,
        origins: await connectionOrigins(deps.db, instance, snapshot, {
          id: account.id,
          canSeeAll: true,
        }),
      };

      if (input.revoke) {
        await recordAuditEvent(
          deps.db,
          handle,
          "update",
          200,
          Date.now() - startedAt,
          `Operator revoked ${input.revoke.kind} (${account.email})`,
        );
      }

      if (connections && input.revoke?.expireSetup) {
        const rotated = await deps.db
          .prepare(
            `UPDATE onboarding_sessions
             SET access_token = ?, pair_url = NULL, mobile_app_link = NULL, pair_expires_at = NULL, updated_at = ?
             WHERE handle = ? AND org_slug = ? AND sprite_name = ? AND status = 'ready'`,
          )
          .bind(
            randomHex(32),
            new Date().toISOString(),
            handle,
            instance.org_slug,
            instance.sprite_name,
          )
          .run();
        return jsonWithCors(request, deps.baseDomain, {
          connections: { ...connections, setupLinksExpired: !!rotated.meta.changes },
          recentActivity,
        });
      }

      return jsonWithCors(request, deps.baseDomain, { connections, recentActivity });
    } catch {
      return jsonWithCors(
        request,
        deps.baseDomain,
        {
          error: input.revoke
            ? "Couldn’t confirm the change. Refresh connections before retrying."
            : "Couldn’t check connections on this server right now.",
        },
        502,
      );
    }
  }

  // --- POST /api/operator/instances/:handle/action ---
  const actionMatch = /^\/api\/operator\/instances\/([a-z0-9-]+)\/action$/.exec(pathname);
  if (actionMatch && method === "POST") {
    const handle = actionMatch[1]!;
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonWithCors(request, deps.baseDomain, { error: "Invalid JSON body." }, 400);
    }
    const decoded = Schema.decodeUnknownOption(OperatorActionPayload)(body);
    if (decoded._tag === "None") {
      return jsonWithCors(request, deps.baseDomain, { error: "Invalid operator action." }, 400);
    }
    const { serverId, action } = decoded.value;

    const instance = await deps.db
      .prepare(
        "SELECT id, sprite_name, provider, status FROM instances WHERE handle = ? AND status != 'deleted' ORDER BY created_at DESC LIMIT 1",
      )
      .bind(handle)
      .first<{ id: string; sprite_name: string; provider: string | null; status: string }>();
    if (!instance)
      return jsonWithCors(request, deps.baseDomain, { error: "Server not found." }, 404);
    if (instance.id !== serverId) {
      return jsonWithCors(
        request,
        deps.baseDomain,
        { error: "This server changed. Reload Dev tools." },
        409,
      );
    }
    if (instance.sprite_name.startsWith("ts-golden-")) {
      return jsonWithCors(request, deps.baseDomain, { error: "Cannot target golden images." }, 403);
    }

    const startedAt = Date.now();
    const sprites = spritesClientForProvider(deps, instance.provider);
    const now = new Date().toISOString();

    try {
      if (action === "wake" || action === "health") {
        const res = await sprites.exec({
          name: instance.sprite_name,
          cmd: [
            "bash",
            "-c",
            `curl -fsS --max-time 5 http://127.0.0.1:${T3_SERVICE_PORT}${T3_HEALTH_PATH}`,
          ],
        });
        if (res.exitCode !== 0) {
          await recordAuditEvent(
            deps.db,
            handle,
            action === "wake" ? "wake" : "health_check",
            502,
            Date.now() - startedAt,
            `Operator ${action} check failed (${account.email})`,
          );
          return jsonWithCors(
            request,
            deps.baseDomain,
            { error: "T3 Code did not answer the local health check." },
            502,
          );
        }
        let t3Version: string | null = null;
        try {
          const parsed = JSON.parse(res.stdout) as { serverVersion?: string };
          if (typeof parsed.serverVersion === "string" && parsed.serverVersion.trim()) {
            t3Version = `t3 v${parsed.serverVersion.trim().replace(/^v/i, "")}`;
          }
        } catch {
          // Non-JSON health body is still healthy.
        }
        await deps.db
          .prepare(
            "UPDATE instances SET status = 'running', t3_version = COALESCE(?, t3_version), updated_at = ? WHERE id = ?",
          )
          .bind(t3Version, now, instance.id)
          .run();
        await recordAuditEvent(
          deps.db,
          handle,
          action === "wake" ? "wake" : "health_check",
          200,
          Date.now() - startedAt,
          `Operator ${action} verified (${account.email})${t3Version ? ` · ${t3Version}` : ""}`,
        );
        return jsonWithCors(request, deps.baseDomain, {
          ok: true,
          action,
          status: "running",
          t3Version,
          latencyMs: Date.now() - startedAt,
          message:
            action === "wake"
              ? "Server is awake and passing health checks."
              : "Server answered local T3 health check.",
        });
      }

      if (action === "restart") {
        await sprites.restartService(instance.sprite_name, T3_SERVICE_NAME);
        const health = await sprites.exec({
          name: instance.sprite_name,
          cmd: [
            "bash",
            "-c",
            `for _ in $(seq 1 20); do curl -fsS --max-time 2 http://127.0.0.1:${T3_SERVICE_PORT}${T3_HEALTH_PATH} >/dev/null && exit 0; sleep 0.5; done; exit 1`,
          ],
        });
        if (health.exitCode !== 0) {
          await recordAuditEvent(
            deps.db,
            handle,
            "restart",
            502,
            Date.now() - startedAt,
            `Operator restart health check failed (${account.email})`,
          );
          return jsonWithCors(
            request,
            deps.baseDomain,
            { error: "T3 Code restarted but did not pass health check in time." },
            502,
          );
        }
        await deps.db
          .prepare("UPDATE instances SET status = 'running', updated_at = ? WHERE id = ?")
          .bind(now, instance.id)
          .run();
        await recordAuditEvent(
          deps.db,
          handle,
          "restart",
          200,
          Date.now() - startedAt,
          `Operator restarted T3 service (${account.email})`,
        );
        return jsonWithCors(request, deps.baseDomain, {
          ok: true,
          action,
          status: "running",
          latencyMs: Date.now() - startedAt,
          message: "T3 Code restarted and passed local health checks.",
        });
      }

      if (action === "suspend" || action === "reactivate") {
        const nextRouteStatus = action === "suspend" ? "suspended" : "active";
        const urlAuth = action === "suspend" ? "sprite" : "public";
        const route = await deps.kv.get<TenantRouteRecord>(routeKeyForHandle(handle), "json");
        if (route) {
          await deps.kv.put(
            routeKeyForHandle(handle),
            JSON.stringify({ ...route, status: nextRouteStatus, updatedAt: now }),
          );
        }
        await sprites.setUrlAuth(instance.sprite_name, urlAuth);
        if (action === "suspend") {
          if (sprites instanceof Sprites2Client) {
            await sprites.suspendSprite(instance.sprite_name).catch(() => undefined);
          }
          await deps.db
            .prepare("UPDATE instances SET status = 'sleeping', updated_at = ? WHERE id = ?")
            .bind(now, instance.id)
            .run();
        }
        await recordAuditEvent(
          deps.db,
          handle,
          "update",
          200,
          Date.now() - startedAt,
          `Operator ${action === "suspend" ? "suspended route and locked Fly URL" : "reactivated route"} (${account.email})`,
        );
        return jsonWithCors(request, deps.baseDomain, {
          ok: true,
          action,
          routeStatus: nextRouteStatus,
          status: action === "suspend" ? "sleeping" : instance.status,
          latencyMs: Date.now() - startedAt,
          message:
            action === "suspend"
              ? "Route suspended, Fly URL auth locked to sprite, and VM suspended."
              : "Route reactivated and Fly URL restored for Cloudflare edge traffic.",
        });
      }

      return jsonWithCors(request, deps.baseDomain, { error: "Unsupported action." }, 400);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Operator action failed.";
      await recordAuditEvent(
        deps.db,
        handle,
        "update",
        502,
        Date.now() - startedAt,
        `Operator ${action} error (${account.email}): ${msg}`,
      );
      return jsonWithCors(request, deps.baseDomain, { error: msg }, 502);
    }
  }

  // --- GET /api/operator/instances/:handle/events ---
  const eventsMatch = /^\/api\/operator\/instances\/([a-z0-9-]+)\/events$/.exec(pathname);
  if (eventsMatch && method === "GET") {
    const handle = eventsMatch[1]!;
    const { results } = await deps.db
      .prepare(
        `SELECT id, event_type, status_code, latency_ms, detail, created_at
         FROM health_events
         WHERE instance_handle = ?
         ORDER BY created_at DESC
         LIMIT 20`,
      )
      .bind(handle)
      .all<{
        id: string;
        event_type: string;
        status_code: number | null;
        latency_ms: number | null;
        detail: string | null;
        created_at: string;
      }>();
    const events: OperatorHealthEvent[] = (results ?? []).map((row) => ({
      id: row.id,
      eventType: row.event_type,
      statusCode: row.status_code,
      latencyMs: row.latency_ms,
      detail: row.detail,
      createdAt: row.created_at,
    }));
    return jsonWithCors(request, deps.baseDomain, { events });
  }

  return notFound();
}
