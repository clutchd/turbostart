import * as Cloudflare from "@alchemy.run/cloudflare";
import type { KVNamespace } from "@cloudflare/workers-types";
import { TenantRouteRecord, routeKeyForHandle } from "@turbostart/core";
import { healthEvents, onboardingSessions, subscriptionCheckouts } from "@turbostart/core/schema";
import type { Input } from "alchemy/Input";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { T3_HEALTH_PATH } from "./blueprint.ts";
import { bloodCommerce } from "./commerce.ts";
import { handleControlRequest } from "./control-api.ts";
import { classifyEdgeConnectionEvent, recordEdgeConnectionEvent } from "./edge-activity.ts";
import { runFleetBatch } from "./fleet.ts";
import { hostedAsset, hostedDocument, webAssetsDir, type WebAssets } from "./hosted-web.ts";
import {
  ControlPlaneDb,
  MailSender,
  RouterAdminSecret,
  TenantRoutes,
  WorkspaceEncryptionKey,
} from "./infra/resources.ts";
import { COMPATIBILITY, ProtectedApi, StageSettings } from "./infra/stage.ts";
import { pruneOperatorActivity, recordOperatorActivity } from "./operator-activity.ts";
import {
  buildPublicDemoUpstreamRequest,
  buildUpstreamRequest,
  classifyHost,
  decoratePublicDemoResponse,
  hasTenantCredential,
  isAllowedPublicDemoRequest,
  isTenantAuthHandshakeRequest,
  privateTenantRobotsResponse,
  renderStatusPage,
  shouldAllowTenantRequest,
} from "./routing.ts";
import { WAKE_PATH, registerWake, wakeScheduledServers } from "./scheduled-wakes.ts";
import { managedServerVersion, observeServerVersion } from "./server-updates.ts";
import { Sprites2Client } from "./sprites2-worker.ts";
import {
  isT3Socket,
  notifyStandby,
  readStandbyRelayHost,
  standbyRouteEligible,
  type StandbyService,
} from "./standby.ts";
import { identityClient, syncWorkOS } from "./workos-sync.ts";

const workosConfig = Effect.gen(function* () {
  const runtime = yield* RuntimeContext;
  const apiKey = readSecret(
    yield* runtime.get<string | Redacted.Redacted<string>>("WORKOS_API_KEY"),
  );
  const clientId = yield* runtime.get<string>("WORKOS_CLIENT_ID");
  return apiKey && clientId ? { apiKey, clientId } : undefined;
});

const decodeRoute = Schema.decodeUnknownOption(TenantRouteRecord);

function readSecret(value: string | Redacted.Redacted<string> | undefined) {
  return Predicate.isString(value) ? value : value && Redacted.value(value);
}

interface RouterWorkerConfig {
  name: string;
  main: string;
  compatibility: typeof COMPATIBILITY;
  assets?: {
    directory: string;
    runWorkerFirst: boolean;
    htmlHandling: "none";
  };
  workersDev?: boolean;
  domain?: Input<string>;
}

const toEffectResponse = (webResponse: Response): HttpServerResponse.HttpServerResponse => {
  // Preserve 101 Switching Protocols raw responses untouched so Cloudflare's WebSocket upgrade passes through.
  if (webResponse.status === 101) {
    return HttpServerResponse.setBody(
      HttpServerResponse.empty({ status: 101 }),
      HttpBody.raw(webResponse),
    );
  }
  return HttpServerResponse.fromWeb(webResponse);
};

const isSpeculativeStandbyPath = (pathname: string): boolean =>
  pathname === "/" ||
  pathname === "/api/auth/session" ||
  pathname.startsWith("/api/auth/websocket-ticket");

const isStandbyApiWakePath = (pathname: string): boolean =>
  pathname.startsWith("/api/") && pathname !== T3_HEALTH_PATH;

export interface TenantStandbyProxyInput {
  readonly request: Request;
  readonly incomingUrl: URL;
  readonly upstreamRequest: Request;
  readonly route: TenantRouteRecord;
  readonly production: boolean;
  readonly kv: Pick<KVNamespace, "get">;
  readonly getStandbyBinding: () => Effect.Effect<StandbyService | undefined>;
  readonly waitUntil: (promise: Promise<void>) => void;
  readonly onUpstreamError: (detail: string) => Response;
  readonly fetchUpstream?: (request: Request) => Promise<Response>;
}

export const proxyTenantUpstream = ({
  request,
  incomingUrl,
  upstreamRequest,
  route,
  production,
  kv,
  getStandbyBinding,
  waitUntil,
  onUpstreamError,
  fetchUpstream = fetch,
}: TenantStandbyProxyInput): Effect.Effect<Response> =>
  Effect.gen(function* () {
    const isSocket = isT3Socket(request);
    const wantsSpeculativeWake =
      !isSocket && hasTenantCredential(request) && isSpeculativeStandbyPath(incomingUrl.pathname);
    const wantsApiWake = isStandbyApiWakePath(incomingUrl.pathname);
    const standbyBinding =
      standbyRouteEligible(route, production) && (isSocket || wantsSpeculativeWake || wantsApiWake)
        ? yield* getStandbyBinding()
        : undefined;
    const standbyPromise = standbyBinding
      ? readStandbyRelayHost(kv, route, production).then(
          (relayHost) => (relayHost ? standbyBinding : undefined),
          () => undefined,
        )
      : undefined;
    const scheduleStandbyWake = () => {
      if (!standbyPromise) return;
      waitUntil(
        standbyPromise.then((standby) =>
          standby ? notifyStandby(standby, incomingUrl.host) : undefined,
        ),
      );
    };

    if (standbyPromise && wantsSpeculativeWake) {
      // Speculatively wake and pre-open the shared /mux tunnel while the HTTP handshake runs.
      scheduleStandbyWake();
    }

    const upstreamResponse = yield* Effect.tryPromise({
      try: async () => {
        if (standbyPromise && isSocket) {
          const standby = await standbyPromise;
          if (standby) {
            const relay = await standby.fetch(upstreamRequest).catch(() => undefined);
            // Fallback is restricted to the WebSocket handshake. Never retry an RPC.
            if (relay?.status === 101) return relay;
          }
        }
        return fetchUpstream(upstreamRequest);
      },
      // Fetch errors can include signed URLs, file names and WebSocket tickets.
      catch: (cause) => (cause instanceof Error ? cause.name : "Upstream fetch failed"),
    }).pipe(Effect.catch((detail) => Effect.succeed(onUpstreamError(detail))));

    if (standbyPromise && upstreamResponse.ok && wantsApiWake) {
      scheduleStandbyWake();
    }

    return upstreamResponse;
  });

/** Redirects non-callback requests on Canary's legacy alias or any `.workers.dev` host to the Access-protected API host. */
export function canaryHostRedirect(
  url: URL,
  method: string,
  apiDomain?: string,
  legacyApiDomain?: string,
): string | undefined {
  if (!apiDomain || !legacyApiDomain) return undefined;
  // The machine has no human Access session. Only the signed wake endpoint
  // and Stripe webhook are served directly on Canary's callback host.
  const callback = url.hostname === legacyApiDomain && method === "POST";
  const wakeCallback = callback && url.pathname === WAKE_PATH;
  const stripeCallback = callback && url.pathname === "/api/webhooks/stripe";
  if (
    (url.hostname === legacyApiDomain && !stripeCallback && !wakeCallback) ||
    url.hostname.endsWith(".workers.dev")
  ) {
    const redirected = new URL(url.toString());
    redirected.hostname = apiDomain;
    return redirected.toString();
  }
  return undefined;
}

export class Router extends Cloudflare.Worker<Router, {}>()("Router") {}

export const layer = Router.make(
  Effect.gen(function* () {
    const { workerName, hostedWeb, apiDomain, attachCustomDomains, canary } = yield* StageSettings;
    const config: RouterWorkerConfig = {
      name: workerName,
      main: import.meta.filename,
      compatibility: COMPATIBILITY,
    };
    if (hostedWeb !== "off") {
      config.assets = {
        directory: webAssetsDir,
        runWorkerFirst: true,
        htmlHandling: "none",
      };
    }
    if (attachCustomDomains && apiDomain) {
      config.domain = Option.getOrElse(yield* Effect.serviceOption(ProtectedApi), () => apiDomain);
      if (canary) config.workersDev = false;
    }
    return config;
  }),
  Effect.gen(function* () {
    const { stage, baseDomain, production, apiDomain, legacyApiDomain, webDomain, hostedWeb } =
      yield* StageSettings;
    const tenantDomain = webDomain ?? baseDomain;
    const testEmails = production
      ? undefined
      : (yield* Config.String("STRIPE_TEST_EMAILS").pipe(Config.withDefault("")))
          .split(",")
          .map((email) => email.trim().toLowerCase())
          .filter(Boolean);
    const operatorEmails = (yield* Config.String("PLATFORM_OPERATOR_EMAILS").pipe(
      Config.withDefault(""),
    ))
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean);
    const routesKv = yield* Cloudflare.KV.ReadWriteNamespace(yield* TenantRoutes);
    const controlDb = yield* Cloudflare.D1.QueryDatabase(yield* ControlPlaneDb);
    const mailClient = yield* Cloudflare.Email.Send(yield* MailSender);
    const tenantAuthLimiter = yield* Cloudflare.Workers.RateLimit("TENANT_AUTH_LIMITER", {
      namespaceId: 1001,
      simple: { limit: 30, period: 60 },
    });
    const randomAdminSecret = yield* RouterAdminSecret;
    const adminSecret = yield* randomAdminSecret;
    const encryptionSecret = yield* yield* WorkspaceEncryptionKey;
    const flyApiTokenConfig = yield* Config.option(Config.Redacted("FLY_API_TOKEN"));
    const sprites2ApiTokenConfig = yield* Config.option(Config.Redacted("SPRITES2_API_TOKEN"));
    const resendApiKeyConfig = yield* Config.option(Config.Redacted("RESEND_API_KEY"));
    const emailSendingFlag = yield* Config.withDefault(
      Config.String("CLOUDFLARE_EMAIL_SENDING_ENABLED"),
      "",
    );
    const flyOrg = yield* Config.withDefault(Config.String("FLY_SPRITES_ORG"), "turbostart");
    const revision = yield* Config.withDefault(Config.String("DEPLOY_REVISION"), "local");

    // Native Canary owns its scheduled wakes and parked connections.
    if (!legacyApiDomain)
      yield* Cloudflare.Workers.cron("* * * * *", () =>
        Effect.gen(function* () {
          if (Option.isNone(sprites2ApiTokenConfig)) return;
          const db = drizzle(yield* controlDb.raw);
          const kv = yield* routesKv.raw;
          const sprites = new Sprites2Client(Redacted.value(sprites2ApiTokenConfig.value));
          const runtime = yield* RuntimeContext;
          const standby = yield* runtime.get<StandbyService>("STANDBY");
          yield* Effect.promise(() =>
            wakeScheduledServers({
              db,
              kv,
              sprites,
              production,
              onWake: async (route) => {
                if (standby && (await readStandbyRelayHost(kv, route, production)))
                  await notifyStandby(standby, route.handle + "." + tenantDomain);
              },
            }),
          );
        }),
      );

    yield* Cloudflare.Workers.cron("*/2 * * * *", () =>
      Effect.gen(function* () {
        const db = drizzle(yield* controlDb.raw);
        const kv = yield* routesKv.raw;
        const config = yield* workosConfig;
        const token = Option.isSome(sprites2ApiTokenConfig)
          ? Redacted.value(sprites2ApiTokenConfig.value)
          : undefined;
        yield* Effect.promise(() =>
          Promise.allSettled([
            pruneOperatorActivity(db),
            config && syncWorkOS({ db, stage, client: identityClient(config) }),
            token &&
              runFleetBatch({
                db,
                kv,
                production,
                tenantDomain,
                sprites: new Sprites2Client(token),
              }),
          ]).then((results) => {
            if (results.some((result) => result.status === "rejected"))
              throw new Error("Scheduled sync or fleet check failed.");
          }),
        );
      }),
    );

    return {
      fetch: Effect.gen(function* () {
        const request = yield* Cloudflare.Workers.Request;
        const execCtx = yield* Cloudflare.Workers.WorkerExecutionContext;
        const kv = yield* routesKv.raw;
        const db = drizzle(yield* controlDb.raw);
        const rawMailSender = yield* mailClient.raw;
        const cfEmailEnabled =
          emailSendingFlag === "1" || emailSendingFlag.toLowerCase() === "true";
        const adminToken = Redacted.value(yield* adminSecret);
        const credentialsKey = Redacted.value(yield* encryptionSecret);
        const flyApiToken = Option.isSome(flyApiTokenConfig)
          ? Redacted.value(flyApiTokenConfig.value)
          : undefined;
        const sprites2ApiToken = Option.isSome(sprites2ApiTokenConfig)
          ? Redacted.value(sprites2ApiTokenConfig.value)
          : undefined;
        const resendApiKey = Option.isSome(resendApiKeyConfig)
          ? Redacted.value(resendApiKeyConfig.value)
          : undefined;

        const incomingUrl = new URL(request.url);
        const canaryRedirect = canaryHostRedirect(
          incomingUrl,
          request.method,
          apiDomain,
          legacyApiDomain,
        );
        if (canaryRedirect) {
          return toEffectResponse(Response.redirect(canaryRedirect, 308));
        }
        if (incomingUrl.hostname.toLowerCase() === `www.${baseDomain.toLowerCase()}`) {
          incomingUrl.hostname = baseDomain;
          return toEffectResponse(Response.redirect(incomingUrl.toString(), 301));
        }

        const target = classifyHost(incomingUrl.host, tenantDomain);

        if (target.kind === "control") {
          // Reserved and nested names under Canary must never become extra API origins.
          if (
            legacyApiDomain &&
            incomingUrl.hostname !== apiDomain &&
            incomingUrl.hostname !== legacyApiDomain
          ) {
            return toEffectResponse(new Response(null, { status: 404 }));
          }
          if (
            incomingUrl.pathname === WAKE_PATH &&
            (incomingUrl.hostname === apiDomain ||
              (incomingUrl.hostname === legacyApiDomain && request.method === "POST")) &&
            sprites2ApiToken
          ) {
            const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
            const limit = yield* tenantAuthLimiter
              .limit({ key: "schedule:" + ip })
              .pipe(Effect.catch(() => Effect.succeed({ success: true })));
            if (!limit.success) return toEffectResponse(new Response(null, { status: 429 }));
            const response = yield* Effect.promise(() =>
              registerWake(request, { db, kv, production }),
            );
            return toEffectResponse(response);
          }
          const runtime = yield* RuntimeContext;
          const workos = yield* workosConfig;
          const stripeKey = readSecret(
            yield* runtime.get<string | Redacted.Redacted<string>>("STRIPE_API_KEY"),
          );
          const stripeApiKey =
            stripeKey?.match(/^[rs]k_(live|test)_/)?.[1] === (production ? "live" : "test")
              ? stripeKey
              : undefined;
          const stripePrices = {
            starter: {
              personal: yield* runtime.get<string>("STRIPE_PRICE_ID"),
              business: yield* runtime.get<string>("STRIPE_TEAM_PRICE_ID"),
            },
            standard: {
              personal: yield* runtime.get<string>("STRIPE_DEVELOPER_PRICE_ID"),
              business: yield* runtime.get<string>("STRIPE_TEAM_DEVELOPER_PRICE_ID"),
            },
            pro: {
              personal: yield* runtime.get<string>("STRIPE_POWER_PRICE_ID"),
              business: yield* runtime.get<string>("STRIPE_TEAM_POWER_PRICE_ID"),
            },
          };
          const stripePortalConfigId = yield* runtime.get<string>("STRIPE_PORTAL_CONFIG_ID");
          const stripeWebhookSecret = readSecret(
            yield* runtime.get<string | Redacted.Redacted<string>>("STRIPE_WEBHOOK_SECRET"),
          );
          const commerce =
            stage === "staging" || stage === "canary"
              ? yield* Effect.promise(async () =>
                  bloodCommerce((await import("../../../blood/commerce/commerce.wasm")).default),
                )
              : undefined;
          const response = yield* Effect.promise(() =>
            handleControlRequest(request, {
              kv,
              db,
              adminToken,
              credentialsKey,
              workos,
              commerce,
              stripeWebhookSecret,
              stripeApiKey,
              testEmails,
              operatorEmails,
              stripePrices,
              stripePortalConfigId,
              flyApiToken,
              sprites2ApiToken,
              sendEmailBinding: cfEmailEnabled ? rawMailSender : undefined,
              emailSendingDomain: cfEmailEnabled ? `mail.${baseDomain}` : undefined,
              resendApiKey,
              flyOrg,
              stage,
              revision,
              baseDomain,
              scheduleBackground: (task) => {
                execCtx.raw.waitUntil(task.catch(() => undefined));
              },
            }),
          );
          if (
            workos &&
            response.ok &&
            request.method !== "GET" &&
            request.method !== "OPTIONS" &&
            /^\/api\/(?:auth\/verify-code|teams|orgs|public\/signup)(?:\/|$)/.test(
              incomingUrl.pathname,
            )
          ) {
            execCtx.raw.waitUntil(syncWorkOS({ db, stage, client: identityClient(workos) }));
          }
          return toEffectResponse(response);
        }

        // Tenant edge reverse proxy: https://<handle>.turbostart.dev/* -> Fly Sprite
        const rawRoute = yield* Effect.promise(() =>
          kv.get(routeKeyForHandle(target.handle), "json"),
        );
        const parsedRoute = decodeRoute(rawRoute);

        if (Option.isNone(parsedRoute)) {
          return toEffectResponse(
            renderStatusPage({
              status: 404,
              title: "Workspace not found",
              message: `No hosted workspace is registered for ${target.handle}.${tenantDomain}.`,
              detail: "Check the URL or provision this handle from turbostart.",
            }),
          );
        }

        const route = parsedRoute.value;
        const startedAt = Date.now();
        const observe = (source: "router" | "proxy" | "upstream", status: number) => {
          execCtx.raw.waitUntil(
            recordOperatorActivity(db, route, request, source, status, startedAt).catch(() =>
              console.warn("Could not record operator activity"),
            ),
          );
        };
        if (route.status === "suspended") {
          observe("router", 402);
          return toEffectResponse(
            renderStatusPage({
              status: 402,
              title: "Workspace paused",
              message:
                "This workspace is paused because its organization subscription is inactive.",
              detail: `Organization: ${route.orgSlug}`,
            }),
          );
        }

        const isPublicDemo = route.publicDemo === true && Boolean(route.demoBearerToken);

        if (isPublicDemo) {
          if (!isAllowedPublicDemoRequest(request)) {
            return toEffectResponse(
              new Response(JSON.stringify({ error: "Read-only demo server" }), {
                status: 403,
                headers: { "content-type": "application/json; charset=utf-8" },
              }),
            );
          }
        } else if (!shouldAllowTenantRequest(request)) {
          observe("router", 401);
          // Edge wake-protection gate: block unauthenticated bots/scanners before waking the Sprite.
          return toEffectResponse(
            renderStatusPage({
              status: 401,
              title: "Sign in to open this server",
              message:
                "This private T3 Code server only accepts paired browsers and official T3 Code apps. Open it from your turbostart dashboard to pair this browser.",
              actionHref: `https://${tenantDomain}/dashboard`,
              actionLabel: "Open turbostart dashboard",
              detail: `${route.handle}.${tenantDomain}`,
            }),
          );
        } else if (!hasTenantCredential(request) && isTenantAuthHandshakeRequest(request)) {
          const clientIp = request.headers.get("cf-connecting-ip")?.trim() || "unknown";
          const limit = yield* tenantAuthLimiter
            .limit({ key: `${clientIp}:${route.handle}` })
            .pipe(Effect.catch(() => Effect.succeed({ success: true })));
          if (!limit.success) {
            observe("router", 429);
            return toEffectResponse(
              new Response(
                JSON.stringify({ error: "Too many sign-in attempts. Try again in a minute." }),
                {
                  status: 429,
                  headers: {
                    "content-type": "application/json; charset=utf-8",
                    "retry-after": "60",
                    "cache-control": "no-store",
                  },
                },
              ),
            );
          }
        }

        const robotsResponse = privateTenantRobotsResponse(request, route);
        if (robotsResponse) return toEffectResponse(robotsResponse);

        const runtime = yield* RuntimeContext;
        const webAssets =
          route.publicDemo || hostedWeb === "off"
            ? undefined
            : yield* runtime.get<WebAssets>("ASSETS");
        if (webAssets && incomingUrl.pathname.startsWith("/assets/")) {
          const asset = yield* Effect.promise(() => hostedAsset(request, webAssets));
          if (asset) return toEffectResponse(asset);
        }

        let proxyFailed = false;
        const upstreamOptions = route.originSecret
          ? { originSecret: route.originSecret }
          : undefined;
        const upstreamRequest =
          isPublicDemo && route.demoBearerToken
            ? buildPublicDemoUpstreamRequest(
                request,
                route.spriteUrl,
                route.demoBearerToken,
                upstreamOptions,
              )
            : buildUpstreamRequest(request, route.spriteUrl, upstreamOptions);

        const upstreamResponse = yield* proxyTenantUpstream({
          request,
          incomingUrl,
          upstreamRequest,
          route,
          production,
          kv,
          getStandbyBinding: () => runtime.get<StandbyService>("STANDBY"),
          waitUntil: (promise) => execCtx.raw.waitUntil(promise),
          onUpstreamError: (detail) => {
            proxyFailed = true;
            const latencyMs = Date.now() - startedAt;
            execCtx.raw.waitUntil(
              db
                .insert(healthEvents)
                .values({
                  id: crypto.randomUUID(),
                  instanceHandle: route.handle,
                  eventType: "proxy_error",
                  statusCode: 502,
                  latencyMs,
                  detail,
                  createdAt: new Date().toISOString(),
                })
                .run()
                .catch(() => undefined),
            );
            return renderStatusPage({
              status: 502,
              title: "Workspace is waking up",
              actionHref: `https://status.${baseDomain}/`,
              actionLabel: "Check service status",
              message:
                "Your cloud workspace did not answer yet. Refresh in a few seconds, or use turbostart recovery to restart T3 Code.",
              detail: `${route.handle}.${tenantDomain}`,
            });
          },
        });

        if (isPublicDemo) {
          const decorated = yield* Effect.promise(() =>
            decoratePublicDemoResponse(upstreamResponse, request, baseDomain),
          );
          return toEffectResponse(decorated);
        }

        if (
          request.method === "GET" &&
          incomingUrl.pathname === T3_HEALTH_PATH &&
          route.handle === target.handle
        ) {
          execCtx.raw.waitUntil(
            observeServerVersion(db, route, upstreamResponse).catch(() => undefined),
          );
        }
        observe(proxyFailed ? "proxy" : "upstream", upstreamResponse.status);
        const edgeEvent = classifyEdgeConnectionEvent(
          incomingUrl.pathname,
          request.method,
          upstreamResponse.status,
        );
        if (edgeEvent) {
          execCtx.raw.waitUntil(
            recordEdgeConnectionEvent(db, route.handle, request, edgeEvent).catch(() => undefined),
          );
        }

        if (upstreamResponse.status === 101 && incomingUrl.pathname === "/ws") {
          execCtx.raw.waitUntil(
            Promise.all([
              db
                .update(subscriptionCheckouts)
                .set({ connectedAt: new Date().toISOString() })
                .where(
                  and(
                    isNull(subscriptionCheckouts.connectedAt),
                    isNotNull(subscriptionCheckouts.paidAt),
                    eq(
                      subscriptionCheckouts.stripeSessionId,
                      sql`(${db
                        .select({ stripe_session_id: onboardingSessions.stripeSessionId })
                        .from(onboardingSessions)
                        .where(
                          and(
                            eq(onboardingSessions.handle, route.handle),
                            eq(onboardingSessions.status, "ready"),
                          ),
                        )})`,
                    ),
                  ),
                )
                .run(),
              db
                .update(onboardingSessions)
                .set({ pairUrl: null, mobileAppLink: null, pairExpiresAt: null })
                .where(
                  and(
                    eq(onboardingSessions.handle, route.handle),
                    eq(onboardingSessions.status, "ready"),
                    isNotNull(onboardingSessions.pairUrl),
                  ),
                )
                .run(),
            ]).catch(() => undefined),
          );
        }

        if (
          webAssets &&
          hostedWeb !== "off" &&
          request.headers.get("sec-fetch-dest") === "document"
        ) {
          const page = yield* Effect.promise(() =>
            hostedDocument(request, upstreamResponse, webAssets, hostedWeb, async () => {
              const health = new Request(new URL(T3_HEALTH_PATH, request.url).href);
              const result = await fetch(
                buildUpstreamRequest(health, route.spriteUrl, upstreamOptions),
                {
                  signal: AbortSignal.timeout(1800),
                },
              );
              return managedServerVersion(result);
            }),
          );
          return toEffectResponse(page);
        }
        return toEffectResponse(upstreamResponse);
      }),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Cloudflare.Workers.CronEventSourceLive,
        Cloudflare.KV.ReadWriteNamespaceBinding,
        Cloudflare.D1.QueryDatabaseBinding,
        Cloudflare.Email.SendBinding,
        Cloudflare.Workers.RateLimitBinding,
      ),
    ),
  ),
);

export default layer;
