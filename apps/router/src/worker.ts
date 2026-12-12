import * as Cloudflare from "@alchemy.run/cloudflare";
import { TenantRouteRecord, routeKeyForHandle } from "@turbostart/core";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { handleControlRequest } from "./control-api.ts";
import { ControlPlaneDb, MailSender, RouterAdminSecret, TenantRoutes } from "./infra/resources.ts";
import { COMPATIBILITY, StageSettings } from "./infra/stage.ts";
import {
  buildPublicDemoUpstreamRequest,
  buildUpstreamRequest,
  classifyHost,
  decoratePublicDemoResponse,
  isAllowedPublicDemoRequest,
  renderStatusPage,
  shouldAllowTenantRequest,
} from "./routing.ts";

const decodeRoute = Schema.decodeUnknownOption(TenantRouteRecord);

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

export class Router extends Cloudflare.Worker<Router, {}>()("Router") {}

export const layer = Router.make(
  StageSettings.pipe(
    Effect.map(({ workerName, apiDomain, attachCustomDomains }) => ({
      name: workerName,
      main: import.meta.filename,
      compatibility: COMPATIBILITY,
      ...(attachCustomDomains && apiDomain ? { domain: apiDomain } : {}),
    })),
  ),
  Effect.gen(function* () {
    const { stage, production, baseDomain } = yield* StageSettings;
    const routesKv = yield* Cloudflare.KV.ReadWriteNamespace(yield* TenantRoutes);
    const controlDb = yield* Cloudflare.D1.QueryDatabase(yield* ControlPlaneDb);
    const mailClient = yield* Cloudflare.Email.Send(yield* MailSender);
    const randomAdminSecret = yield* RouterAdminSecret;
    const adminSecret = yield* randomAdminSecret;
    const stripeWebhookSecret = yield* Config.option(Config.Redacted("STRIPE_WEBHOOK_SECRET"));
    const flyApiTokenConfig = yield* Config.option(Config.Redacted("FLY_API_TOKEN"));
    const sprites2ApiTokenConfig = yield* Config.option(Config.Redacted("SPRITES2_API_TOKEN"));
    const resendApiKeyConfig = yield* Config.option(Config.Redacted("RESEND_API_KEY"));
    const emailSendingFlag = yield* Config.withDefault(
      Config.String("CLOUDFLARE_EMAIL_SENDING_ENABLED"),
      "",
    );
    const flyOrg = yield* Config.withDefault(Config.String("FLY_SPRITES_ORG"), "turbostart");
    const rawStripeApiKey = yield* Config.option(Config.Redacted("STRIPE_API_KEY"));
    const stripePriceIdConfig = yield* Config.option(Config.String("STRIPE_PRICE_ID"));

    return {
      fetch: Effect.gen(function* () {
        const request = yield* Cloudflare.Workers.Request;
        const execCtx = yield* Cloudflare.Workers.WorkerExecutionContext;
        const kv = yield* routesKv.raw;
        const db = yield* controlDb.raw;
        const rawMailSender = yield* mailClient.raw;
        const cfEmailEnabled =
          emailSendingFlag === "1" || emailSendingFlag.toLowerCase() === "true";
        const adminToken = Redacted.value(yield* adminSecret);
        const webhookSecret = Option.isSome(stripeWebhookSecret)
          ? Redacted.value(stripeWebhookSecret.value)
          : undefined;
        const flyApiToken = Option.isSome(flyApiTokenConfig)
          ? Redacted.value(flyApiTokenConfig.value)
          : undefined;
        const sprites2ApiToken = Option.isSome(sprites2ApiTokenConfig)
          ? Redacted.value(sprites2ApiTokenConfig.value)
          : undefined;
        const resendApiKey = Option.isSome(resendApiKeyConfig)
          ? Redacted.value(resendApiKeyConfig.value)
          : undefined;
        const candidateStripeKey = Option.isSome(rawStripeApiKey)
          ? Redacted.value(rawStripeApiKey.value).trim()
          : "";
        const isTestStripeKey =
          candidateStripeKey.startsWith("rk_test_") || candidateStripeKey.startsWith("sk_test_");
        const stripeApiKey =
          candidateStripeKey.length > 0 &&
          ((production && !isTestStripeKey) || (!production && isTestStripeKey))
            ? candidateStripeKey
            : undefined;
        const stripePriceId = Option.isSome(stripePriceIdConfig)
          ? stripePriceIdConfig.value
          : undefined;

        const incomingUrl = new URL(request.url);
        if (incomingUrl.hostname.toLowerCase() === `www.${baseDomain.toLowerCase()}`) {
          incomingUrl.hostname = baseDomain;
          return toEffectResponse(Response.redirect(incomingUrl.toString(), 301));
        }

        const target = classifyHost(incomingUrl.host, baseDomain);

        if (target.kind === "control") {
          const response = yield* Effect.promise(() =>
            handleControlRequest(request, {
              kv,
              db,
              adminToken,
              stripeWebhookSecret: webhookSecret,
              stripeApiKey,
              stripePriceId,
              flyApiToken,
              sprites2ApiToken,
              sendEmailBinding: cfEmailEnabled ? rawMailSender : undefined,
              emailSendingDomain: cfEmailEnabled ? `mail.${baseDomain}` : undefined,
              resendApiKey,
              flyOrg,
              stage,
              baseDomain,
              scheduleBackground: (task) => {
                execCtx.raw.waitUntil(task.catch(() => undefined));
              },
            }),
          );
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
              message: `No hosted workspace is registered for ${target.handle}.${baseDomain}.`,
              detail: "Check the URL or provision this handle from turbostart.",
            }),
          );
        }

        const route = parsedRoute.value;
        if (route.status === "suspended") {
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
          // Edge wake-protection gate: block unauthenticated bots/scanners before waking the Sprite.
          return toEffectResponse(
            renderStatusPage({
              status: 401,
              title: "Sign in to open this server",
              message:
                "This private T3 Code server only accepts paired browsers and official T3 Code apps. Open it from your turbostart dashboard to pair this browser.",
              actionHref: `https://${baseDomain}/dashboard`,
              actionLabel: "Open turbostart dashboard",
              detail: `${route.handle}.${baseDomain}`,
            }),
          );
        }

        const startedAt = Date.now();
        const upstreamRequest =
          isPublicDemo && route.demoBearerToken
            ? buildPublicDemoUpstreamRequest(request, route.spriteUrl, route.demoBearerToken)
            : buildUpstreamRequest(request, route.spriteUrl);

        const upstreamResponse = yield* Effect.tryPromise({
          try: () => fetch(upstreamRequest),
          catch: (cause) => cause,
        }).pipe(
          Effect.catch((cause) => {
            const detail = cause instanceof Error ? cause.message : String(cause);
            const latencyMs = Date.now() - startedAt;
            execCtx.raw.waitUntil(
              db
                .prepare(
                  "INSERT INTO health_events (id, instance_handle, event_type, status_code, latency_ms, detail, created_at) VALUES (?, ?, 'proxy_error', 502, ?, ?, ?)",
                )
                .bind(
                  crypto.randomUUID(),
                  route.handle,
                  latencyMs,
                  detail,
                  new Date().toISOString(),
                )
                .run()
                .catch(() => undefined),
            );
            return Effect.succeed(
              renderStatusPage({
                status: 502,
                title: "Workspace is waking up",
                message:
                  "Your cloud workspace did not answer yet. Refresh in a few seconds, or use turbostart recovery to restart T3 Code.",
                detail: `Sprite: ${route.spriteName}`,
              }),
            );
          }),
        );

        if (isPublicDemo) {
          const decorated = yield* Effect.promise(() =>
            decoratePublicDemoResponse(upstreamResponse, request, baseDomain),
          );
          return toEffectResponse(decorated);
        }

        return toEffectResponse(upstreamResponse);
      }),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Cloudflare.KV.ReadWriteNamespaceBinding,
        Cloudflare.D1.QueryDatabaseBinding,
        Cloudflare.Email.SendBinding,
      ),
    ),
  ),
);

export default layer;
