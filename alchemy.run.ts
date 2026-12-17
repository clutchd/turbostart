import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Fly from "@alchemy.run/fly";
import * as Stripe from "@alchemy.run/stripe";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import {
  CanaryEdgeRoutes,
  ControlPlaneDb,
  OptionalCloudflareEmailSending,
  OptionalStripeBilling,
  RouterAdminSecret,
  TenantRoutes,
  WildcardEdgeRouting,
} from "./apps/router/src/infra/resources.ts";
import { StageSettings } from "./apps/router/src/infra/stage.ts";
import * as RouterWorker from "./apps/router/src/worker.ts";
import { VerifyDeployment, verifyCanary } from "./deployment.ts";
import { prepareHostedWeb } from "./scripts/prepare-hosted-web.ts";

export default Alchemy.Stack(
  "turbostart",
  {
    providers: Layer.mergeAll(Cloudflare.providers(), Fly.providers(), Stripe.providers()),
    // Dedicated remote Cloudflare state store so turbostart stays isolated from other
    // projects in the same Cloudflare account; `alchemy dev` keeps state local on disk.
    state: Layer.unwrap(
      Effect.map(Alchemy.ALCHEMY_DEV, (dev) =>
        dev ? Alchemy.localState() : Cloudflare.state({ workerName: "turbostart-state-store" }),
      ),
    ).pipe(Layer.orDie),
  },
  Effect.gen(function* () {
    const {
      stage,
      hostedWeb,
      safeStage,
      dev,
      production,
      canary,
      baseDomain,
      webDomain,
      apiDomain,
      legacyApiDomain,
      attachCustomDomains,
      attachLiveDomains,
    } = yield* StageSettings;
    if (!dev && (production || canary)) {
      const required = production
        ? ["STRIPE_API_KEY", "WORKOS_PROD_CLIENT_ID", "WORKOS_PROD_API_KEY"]
        : [
            "CANARY_ACCESS_AUD",
            "CANARY_ACCESS_ISSUER",
            "WORKOS_CANARY_CLIENT_ID",
            "WORKOS_CANARY_API_KEY",
          ];
      for (const name of [
        "CLOUDFLARE_ACCOUNT_ID",
        "CLOUDFLARE_API_TOKEN",
        "SPRITES2_API_TOKEN",
        ...required,
      ]) {
        const value = yield* Config.Redacted(name);
        if (!Redacted.value(value).trim())
          throw new Error(`Missing ${stage} configuration for ${name}.`);
      }
    }
    const revision = yield* Config.String("DEPLOY_REVISION").pipe(Config.withDefault("local"));
    const deployment = yield* Config.String("DEPLOY_ID").pipe(Config.withDefault(revision));
    if (production && !dev) yield* verifyCanary(revision, baseDomain);

    if (hostedWeb !== "off") yield* Effect.promise(prepareHostedWeb);
    const routesKv = yield* TenantRoutes;
    const controlDb = yield* ControlPlaneDb;
    const adminToken = yield* RouterAdminSecret;
    const router = yield* RouterWorker.Router;

    const prefix = production ? "WORKOS_PROD" : "WORKOS_CANARY";
    const workosKey = yield* Config.Redacted(prefix + "_API_KEY").pipe(
      Config.orElse(() =>
        Config.Redacted(production ? "WORKOS_PROD_API_KEY" : "WORKOS_STAGING_API_KEY"),
      ),
      Config.withDefault(Redacted.make("")),
    );
    const workosClientId = yield* Config.String(prefix + "_CLIENT_ID").pipe(
      Config.orElse(() =>
        Config.String(production ? "WORKOS_PROD_CLIENT_ID" : "WORKOS_STAGING_CLIENT_ID"),
      ),
      Config.withDefault(""),
    );
    if ((production || canary) && workosClientId && Redacted.value(workosKey)) {
      if (production && Redacted.value(workosKey).startsWith("sk_test_")) {
        throw new Error("A WorkOS test key cannot be used in production.");
      }
      yield* router.bind("WorkOS", {
        env: {
          WORKOS_API_KEY: workosKey,
          WORKOS_CLIENT_ID: workosClientId,
          WORKOS_ENTERPRISE_ORGS: yield* Config.String("WORKOS_ENTERPRISE_ORGS").pipe(
            Config.withDefault(""),
          ),
        },
      });
    }

    // Static marketing & onboarding site hosted on Cloudflare Workers Assets.
    const webWorkerName = production ? "turbostart-web" : `turbostart-web-${safeStage}`;
    const posthogKey = yield* Config.String("VITE_POSTHOG_KEY").pipe(Config.withDefault(""));
    const webBase = {
      name: webWorkerName,
      cwd: "apps/web",
      command: canary ? "bun run build:canary" : "bun run build",
      outdir: "dist",
      assets: {
        notFoundHandling: "single-page-application" as const,
        runWorkerFirst: canary
          ? ["/assistant-api/*", "/ingest", "/ingest/*"]
          : ["/ingest", "/ingest/*"],
      },
      dev: { command: "bun run dev" },
      ...(attachCustomDomains && webDomain ? { domain: webDomain } : {}),
    };
    const web =
      canary && !dev
        ? yield* Cloudflare.Website.StaticSite("Web", {
            ...webBase,
            main: "./apps/router/src/assistant/worker.ts",
            compatibility: { date: "2026-05-22", flags: ["nodejs_compat"] },
            workersDev: false,
            crons: ["* * * * *"],
            env: {
              CHECKS: yield* Cloudflare.D1.Database("CanaryAssistant", {
                name: "turbostart-canary-assistant",
                migrations: new URL("./apps/router/assistant-migrations", import.meta.url).pathname,
              }),
              AI: Cloudflare.Workers.AI(),
              ASSISTANT_ORIGIN: "https://" + webDomain,
              ACCESS_AUD: yield* Config.String("CANARY_ACCESS_AUD"),
              ACCESS_ISSUER: yield* Config.String("CANARY_ACCESS_ISSUER"),
              GOOGLE_CLIENT_ID: yield* Config.String("CANARY_GOOGLE_CLIENT_ID").pipe(
                Config.withDefault(""),
              ),
              VITE_POSTHOG_KEY: posthogKey,
            },
          })
        : yield* Cloudflare.Website.StaticSite("Web", {
            ...webBase,
            main: "./apps/router/src/web-worker.ts",
            compatibility: { date: "2026-05-22" },
            env: {
              VITE_POSTHOG_KEY: posthogKey,
            },
          });

    // Attach *.turbostart.dev wildcard DNS + Worker route in production.
    const wildcard = attachLiveDomains ? yield* WildcardEdgeRouting(router.workerName) : undefined;

    // Attach exact-host routes for canary.turbostart.dev & api.canary.turbostart.dev so they override *.turbostart.dev/*.
    const canaryRoutes =
      canary && !dev ? yield* CanaryEdgeRoutes(webWorkerName, router.workerName) : undefined;

    // Onboard native Cloudflare Email Sending subdomain (mail.turbostart.dev) when enabled.
    const emailSending = yield* OptionalCloudflareEmailSending;

    // Bind the managed catalog and signing secret only when the key matches this stage.
    // Keep the existing Stripe test webhook and its Access exception on the original alias.
    const webhookBaseUrl =
      attachCustomDomains && apiDomain ? `https://${legacyApiDomain ?? apiDomain}` : router.url;
    const stripe = yield* OptionalStripeBilling(webhookBaseUrl);
    if (stripe) {
      yield* router.bind("StripeBilling", {
        env: {
          STRIPE_API_KEY: stripe.apiKey,
          STRIPE_PRICE_ID: stripe.monthlyPriceId,
          STRIPE_TEAM_PRICE_ID: stripe.teamPriceId,
          STRIPE_DEVELOPER_PRICE_ID: stripe.developerPriceId,
          STRIPE_TEAM_DEVELOPER_PRICE_ID: stripe.teamDeveloperPriceId,
          STRIPE_POWER_PRICE_ID: stripe.powerPriceId,
          STRIPE_TEAM_POWER_PRICE_ID: stripe.teamPowerPriceId,
          STRIPE_PORTAL_CONFIG_ID: stripe.portalId,
          STRIPE_WEBHOOK_SECRET: stripe.webhookSecret,
        },
      });
    }

    if (attachCustomDomains) {
      const withRouter =
        production || (yield* Config.Boolean("WITH_ROUTER").pipe(Config.withDefault(false)));
      yield* VerifyDeployment({
        stage: production ? "prod" : "canary",
        revision,
        run: deployment,
        domain: baseDomain,
        web: web.workerName,
        router: withRouter ? router.workerName : undefined,
      });
    }

    return {
      stage,
      baseDomain,
      webUrl: attachCustomDomains && webDomain ? `https://${webDomain}` : web.url,
      routerUrl: attachCustomDomains && apiDomain ? `https://${apiDomain}` : router.url,
      routerWorkerName: router.workerName,
      routesKvNamespaceId: routesKv.namespaceId,
      controlPlaneDbId: controlDb.databaseId,
      adminToken,
      ...(wildcard
        ? {
            zoneId: wildcard.zone.zoneId,
            wildcardPattern: wildcard.route.pattern,
            wildcardDnsRecordId: wildcard.dnsRecord.recordId,
          }
        : {}),
      ...(canaryRoutes
        ? {
            canaryWebRoute: canaryRoutes.webRoute.pattern,
            canaryApiRoute: canaryRoutes.apiRoute.pattern,
          }
        : {}),
      ...(emailSending
        ? {
            emailSendingDomain: emailSending.domain,
            ...(canaryRoutes
              ? {
                  canaryWebRoute: canaryRoutes.webRoute.pattern,
                  canaryApiRoute: canaryRoutes.apiRoute.pattern,
                }
              : {}),
            ...(emailSending.managedByThisStage
              ? {
                  emailSendingSubdomainId: emailSending.subdomainId,
                  emailSendingEnabled: emailSending.enabled,
                }
              : {}),
          }
        : {}),
      ...(stripe
        ? {
            stripeProductId: stripe.productId,
            stripeMonthlyPriceId: stripe.monthlyPriceId,
            stripeWebhookId: stripe.webhookId,
            stripePortalConfigId: stripe.portalId,
          }
        : {}),
    };
  }).pipe(Effect.provide(RouterWorker.layer)),
);
