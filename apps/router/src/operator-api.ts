import {
  type MachineTier,
  type OperatorEdgeActivityItem,
  type OperatorFleetRolloutView,
  type OperatorHealthEvent,
  type OperatorInstanceView,
  type OperatorOverviewPayload,
  TenantRouteRecord,
  routeKeyForHandle,
} from "@turbostart/core";
import {
  connectionEvents,
  fleetRollouts,
  fleetTargets,
  healthEvents,
  instances as instanceTable,
  onboardingSessions,
  organizations,
  scheduledWakes,
} from "@turbostart/core/schema";
import { and, count, desc, eq, ne, sql } from "drizzle-orm";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { isPlatformOperator, randomHex, resolveAppHost } from "./auth.ts";
import { T3_HEALTH_PATH, T3_SERVICE_NAME, T3_LOCAL_PORT } from "./blueprint.ts";
import { checkConnections, connectionOrigins, ConnectionsRequest } from "./connections.ts";
import { type DashboardDeps, corsHeadersForRequest } from "./dashboard-api.ts";
import { operationError, type Database } from "./database.ts";
import { getActiveSpritesClient } from "./onboarding.ts";
import { listOperatorActivity, recordAuditEvent } from "./operator-activity.ts";
import { hardenSpriteOrigin } from "./origin-hardening.ts";
import { WorkerSpritesClient } from "./sprites-worker.ts";
import { Sprites2Client, type Sprites2ListItem } from "./sprites2-worker.ts";
import { verifiedAccount } from "./workos.ts";

const decodeRoute = Schema.decodeUnknownOption(TenantRouteRecord);
const KV_BULK_LIMIT = 100;

function parseRouteJson(raw: string | null | undefined): TenantRouteRecord | null {
  if (!raw) return null;
  try {
    return Option.getOrNull(decodeRoute(JSON.parse(raw)));
  } catch {
    return null;
  }
}

const OperatorActionPayload = Schema.Struct({
  serverId: Schema.String,
  action: Schema.Literals(["wake", "restart", "suspend", "reactivate", "health"]),
});

const LocalHealthPayload = Schema.Struct({
  serverVersion: Schema.String,
});

function jsonWithCors<Data>(
  request: Request,
  baseDomain: string,
  data: Data,
  status = 200,
): Response {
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

async function listRecentEdgeActivitySafe(
  db: Database,
  handle: string,
  limit = 20,
): Promise<OperatorEdgeActivityItem[]> {
  try {
    const results = await db
      .select({
        id: connectionEvents.id,
        event_type: connectionEvents.eventType,
        client_ip: connectionEvents.clientIp,
        country: connectionEvents.country,
        city: connectionEvents.city,
        asn: connectionEvents.asn,
        as_organization: connectionEvents.asOrganization,
        client_summary: connectionEvents.clientSummary,
        created_at: connectionEvents.createdAt,
      })
      .from(connectionEvents)
      .where(eq(connectionEvents.instanceHandle, handle))
      .orderBy(desc(connectionEvents.createdAt))
      .limit(limit)
      .all();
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

async function listRecentRolloutsSafe(db: Database): Promise<OperatorFleetRolloutView[]> {
  try {
    const results = await db
      .select({
        id: fleetRollouts.id,
        release: fleetRollouts.release,
        pilot: fleetRollouts.pilot,
        state: fleetRollouts.state,
        wake: fleetRollouts.wake,
        reason: fleetRollouts.reason,
        updated_at: fleetRollouts.updatedAt,
        total: count(fleetTargets.instance),
        verified: sql<number>`SUM(CASE WHEN ${fleetTargets.state} = 'verified' THEN 1 ELSE 0 END)`,
        failed: sql<number>`SUM(CASE WHEN ${fleetTargets.state} = 'failed' THEN 1 ELSE 0 END)`,
      })
      .from(fleetRollouts)
      .leftJoin(fleetTargets, eq(fleetTargets.rollout, fleetRollouts.id))
      .groupBy(fleetRollouts.id)
      .orderBy(desc(fleetRollouts.updatedAt))
      .limit(10)
      .all();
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
    const [rows, rollouts, liveInventory] = await Promise.all([
      deps.db
        .select({
          id: instanceTable.id,
          org_id: instanceTable.orgId,
          handle: instanceTable.handle,
          sprite_name: instanceTable.spriteName,
          public_url: instanceTable.publicUrl,
          status: instanceTable.status,
          t3_version: instanceTable.t3Version,
          last_checkpoint_id: instanceTable.lastCheckpointId,
          owner_email: instanceTable.ownerEmail,
          provider: instanceTable.provider,
          machine_tier: instanceTable.machineTier,
          created_at: instanceTable.createdAt,
          updated_at: instanceTable.updatedAt,
          reported_at: scheduledWakes.reportedAt,
          due_at: scheduledWakes.dueAt,
          org_slug: organizations.slug,
          org_name: organizations.name,
          org_kind: organizations.kind,
          org_owner_email: organizations.ownerEmail,
          subscription_status: organizations.subscriptionStatus,
          members_see_all: organizations.membersSeeAll,
        })
        .from(instanceTable)
        .innerJoin(organizations, eq(organizations.id, instanceTable.orgId))
        .leftJoin(
          scheduledWakes,
          and(
            eq(scheduledWakes.instanceId, instanceTable.id),
            eq(scheduledWakes.spriteName, instanceTable.spriteName),
          ),
        )
        .where(ne(instanceTable.status, "deleted").inlineParams())
        .orderBy(desc(instanceTable.createdAt))
        .limit(500)
        .all(),
      listRecentRolloutsSafe(deps.db),
      deps.sprites2ApiToken
        ? new Sprites2Client(deps.sprites2ApiToken)
            .listSprites()
            .then((list) => new Map(list.map((vm) => [vm.name, vm])))
            .catch(() => new Map<string, Sprites2ListItem>())
        : Promise.resolve(new Map<string, Sprites2ListItem>()),
    ]);

    const routeKeys = rows.map((row) => routeKeyForHandle(row.handle));
    const routeChunks: string[][] = [];
    for (let i = 0; i < routeKeys.length; i += KV_BULK_LIMIT) {
      routeChunks.push(routeKeys.slice(i, i + KV_BULK_LIMIT));
    }
    const rawRouteMaps = await Promise.all(
      routeChunks.map((chunk) =>
        deps.kv.get(chunk, "text").catch(() => new Map<string, string | null>()),
      ),
    );
    const routesByKey = new Map<string, TenantRouteRecord | null>();
    for (const chunkMap of rawRouteMaps) {
      for (const [key, raw] of chunkMap) {
        routesByKey.set(key, parseRouteJson(raw));
      }
    }

    const workspaceIds = new Set<string>();
    const instances: OperatorInstanceView[] = rows.map((row) => {
      workspaceIds.add(row.org_id);
      const route = routesByKey.get(routeKeyForHandle(row.handle)) ?? null;
      const live = liveInventory.get(row.sprite_name);
      const liveStatus = live?.status ?? null;
      const effectiveStatus =
        liveStatus === "running"
          ? "running"
          : liveStatus === "cold" || liveStatus === "suspended"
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
        idleSeconds: live?.idleSeconds ?? null,
        scheduledWake: row.reported_at ? { reportedAt: row.reported_at, dueAt: row.due_at } : null,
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
      .select({ id: instanceTable.id, sprite_name: instanceTable.spriteName })
      .from(instanceTable)
      .where(and(eq(instanceTable.handle, handle), ne(instanceTable.status, "deleted")))
      .orderBy(desc(instanceTable.createdAt))
      .limit(1)
      .get();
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
      const payload = result.detail
        ? { error: result.error, detail: result.detail }
        : { error: result.error };
      return jsonWithCors(request, deps.baseDomain, payload, result.status);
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
    if (Option.isNone(decoded)) {
      return jsonWithCors(request, deps.baseDomain, { error: "Invalid access check." }, 400);
    }
    const input = decoded.value;

    const instance = await deps.db
      .select({
        id: instanceTable.id,
        org_id: instanceTable.orgId,
        handle: instanceTable.handle,
        sprite_name: instanceTable.spriteName,
        provider: instanceTable.provider,
        org_slug: organizations.slug,
      })
      .from(instanceTable)
      .innerJoin(organizations, eq(organizations.id, instanceTable.orgId))
      .where(and(eq(instanceTable.handle, handle), ne(instanceTable.status, "deleted")))
      .orderBy(desc(instanceTable.createdAt))
      .limit(1)
      .get();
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
          .update(onboardingSessions)
          .set({
            accessToken: randomHex(32),
            pairUrl: null,
            mobileAppLink: null,
            pairExpiresAt: null,
            updatedAt: new Date().toISOString(),
          })
          .where(
            and(
              eq(onboardingSessions.handle, handle),
              eq(onboardingSessions.orgSlug, instance.org_slug),
              eq(onboardingSessions.spriteName, instance.sprite_name),
              eq(onboardingSessions.status, "ready"),
            ),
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
    if (Option.isNone(decoded)) {
      return jsonWithCors(request, deps.baseDomain, { error: "Invalid operator action." }, 400);
    }
    const { serverId, action } = decoded.value;

    const instance = await deps.db
      .select({
        id: instanceTable.id,
        sprite_name: instanceTable.spriteName,
        provider: instanceTable.provider,
        status: instanceTable.status,
      })
      .from(instanceTable)
      .where(and(eq(instanceTable.handle, handle), ne(instanceTable.status, "deleted")))
      .orderBy(desc(instanceTable.createdAt))
      .limit(1)
      .get();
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
            `curl -fsS --max-time 5 http://127.0.0.1:${T3_LOCAL_PORT}${T3_HEALTH_PATH}`,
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
          const parsed = Schema.decodeUnknownOption(LocalHealthPayload)(JSON.parse(res.stdout));
          if (Option.isSome(parsed) && parsed.value.serverVersion.trim()) {
            t3Version = `t3 v${parsed.value.serverVersion.trim().replace(/^v/i, "")}`;
          }
        } catch {
          // Non-JSON health body is still healthy.
        }
        await deps.db
          .update(instanceTable)
          .set({
            status: "running",
            t3Version: sql`COALESCE(${t3Version}, ${instanceTable.t3Version})`,
            updatedAt: now,
          })
          .where(eq(instanceTable.id, instance.id))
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
            `for _ in $(seq 1 20); do curl -fsS --max-time 2 http://127.0.0.1:${T3_LOCAL_PORT}${T3_HEALTH_PATH} >/dev/null && exit 0; sleep 0.5; done; exit 1`,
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
          .update(instanceTable)
          .set({ status: "running", updatedAt: now })
          .where(eq(instanceTable.id, instance.id))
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
            .update(instanceTable)
            .set({ status: "sleeping", updatedAt: now })
            .where(eq(instanceTable.id, instance.id))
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
      const msg = operationError(err, "Operator action failed.");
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
    const results = await deps.db
      .select({
        id: healthEvents.id,
        event_type: healthEvents.eventType,
        status_code: healthEvents.statusCode,
        latency_ms: healthEvents.latencyMs,
        detail: healthEvents.detail,
        created_at: healthEvents.createdAt,
      })
      .from(healthEvents)
      .where(eq(healthEvents.instanceHandle, handle))
      .orderBy(desc(healthEvents.createdAt))
      .limit(20)
      .all();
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
