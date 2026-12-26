import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Fly from "@alchemy.run/fly";
import * as Stripe from "@alchemy.run/stripe";
import * as Alchemy from "alchemy";
import type { Input } from "alchemy/Input";
import * as Output from "alchemy/Output";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import { canaryDomains, inspectCanary } from "./apps/router/src/infra/access.ts";
import {
  CanaryEdgeRoutes,
  ControlPlaneDb,
  OptionalCloudflareEmailSending,
  OptionalStripeBilling,
  RouterAdminSecret,
  TenantRoutes,
  WildcardEdgeRouting,
} from "./apps/router/src/infra/resources.ts";
import { ProtectedApi, StageSettings } from "./apps/router/src/infra/stage.ts";
import {
  canaryIssuer,
  checkHealth,
  deploymentVerification,
  probeCredentials,
  requireRevision,
  requireVerifiedCanary,
} from "./apps/router/src/infra/verify.ts";
import * as RouterWorker from "./apps/router/src/worker.ts";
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
      webWorkerName,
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
    if (!dev && ((canary && stage !== "staging") || (production && stage !== "prod")))
      throw new Error("Use the deploy wrapper so each environment has a single Alchemy state key.");
    if (!dev && (production || canary)) {
      const required = production
        ? ["STRIPE_API_KEY", "WORKOS_PROD_CLIENT_ID", "WORKOS_PROD_API_KEY"]
        : ["WORKOS_CANARY_CLIENT_ID", "WORKOS_CANARY_API_KEY"];
      for (const name of [
        "CLOUDFLARE_ACCOUNT_ID",
        "CLOUDFLARE_API_TOKEN",
        "SPRITES2_API_TOKEN",
        "CANARY_ACCESS_AUD",
        "CANARY_ACCESS_ISSUER",
        ...required,
      ]) {
        const value = yield* Config.Redacted(name);
        if (!Redacted.value(value).trim())
          throw new Error(`Missing ${stage} configuration for ${name}.`);
      }
    }
    const revision = yield* Config.String("DEPLOY_REVISION").pipe(Config.withDefault("local"));
    const deployment = yield* Config.String("DEPLOY_ID").pipe(
      Config.withDefault(new Date().toISOString()),
    );
    // The wrapper always sets this. An unfiltered staging deploy must not omit the native routes.
    const withRouter =
      production || (attachCustomDomains && (yield* Config.Boolean("WITH_ROUTER")));
    if (attachCustomDomains && baseDomain !== "turbostart.dev")
      throw new Error("Unexpected TurboStart zone.");
    if (attachCustomDomains && withRouter) {
      requireRevision(revision);
      yield* probeCredentials;
    }
    if (production && !dev) {
      yield* requireVerifiedCanary(revision, baseDomain);
      if (!(yield* inspectCanary()))
        throw new Error("Enroll the dedicated canary Access applications before promotion.");
      yield* checkHealth("staging", baseDomain, revision).pipe(
        Effect.retry({
          times: 3,
          while: Predicate.not(Predicate.isTagged("ConfigError")),
          schedule: Schedule.spaced("3 seconds"),
        }),
        Effect.orDie,
      );
    }
    const protectedHosts = canary && !dev ? yield* canaryDomains(withRouter) : undefined;

    if (hostedWeb !== "off") yield* Effect.promise(prepareHostedWeb);
    const routesKv = yield* TenantRoutes;
    const controlDb = yield* ControlPlaneDb;
    const adminToken = yield* RouterAdminSecret;
    const routerLayer = RouterWorker.Router.pipe(Effect.provide(RouterWorker.layer));
    const router = yield* protectedHosts?.api
      ? routerLayer.pipe(Effect.provideService(ProtectedApi, protectedHosts.api))
      : routerLayer;

    const relayToken = yield* Config.option(Config.Redacted("STANDBY_RELAY_TOKEN"));
    if (production && !dev && Option.isNone(relayToken)) {
      throw new Error(
        "Missing production STANDBY_RELAY_TOKEN. Deploy via `bun run deploy -- --stage prod`.",
      );
    }
    if (production && !dev && Option.isSome(relayToken) && webDomain) {
      const relay = yield* Cloudflare.Worker("StandbyRelay", {
        name: "turbostart-standby",
        main: "./apps/router/src/standby-worker.ts",
        compatibility: { date: "2026-05-22", flags: ["nodejs_compat"] },
        workersDev: false,
        env: {
          MACHINES: Cloudflare.DurableObject("MachineRelay"),
          ROUTES: routesKv,
          HEALTH: controlDb,
          RELAY_TOKEN: relayToken.value,
          TENANT_DOMAIN: webDomain,
          PRODUCTION: production ? "true" : "false",
        },
      });
      yield* router.bind("StandbyService", {
        bindings: [{ type: "service", name: "STANDBY", service: relay.workerName }],
      });
    }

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
    const posthogKey = yield* Config.String("VITE_POSTHOG_KEY").pipe(Config.withDefault(""));
    interface StaticSiteBase {
      name: string;
      cwd: string;
      command: string;
      outdir: string;
      assets: {
        notFoundHandling: "single-page-application";
        runWorkerFirst: string[];
      };
      dev: { command: string };
      domain?: Input<string>;
    }
    const webBase: StaticSiteBase = {
      name: webWorkerName,
      cwd: "apps/web",
      command: canary ? "bun run build:canary" : "bun run build",
      outdir: "dist",
      assets: {
        notFoundHandling: "single-page-application",
        runWorkerFirst: canary
          ? ["/assistant-api/*", "/ingest", "/ingest/*"]
          : ["/ingest", "/ingest/*"],
      },
      dev: { command: "bun run dev" },
    };
    if (attachCustomDomains && webDomain) {
      webBase.domain = protectedHosts?.web ?? webDomain;
    }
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
              ACCESS_AUD: Redacted.make(
                Redacted.value(yield* Config.Redacted("CANARY_ACCESS_AUD")).trim(),
              ),
              ACCESS_ISSUER: yield* canaryIssuer,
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

    const canaryRoutes = protectedHosts?.api
      ? yield* CanaryEdgeRoutes(web.workerName, router.workerName, protectedHosts.enroll)
      : undefined;

    // Onboard native Cloudflare Email Sending subdomain (mail.turbostart.dev) when enabled.
    const emailSending = yield* OptionalCloudflareEmailSending;

    // Bind the managed catalog and signing secret only when the key matches this stage.
    // Stripe still targets the legacy alias. Its signed callback must not redirect.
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
          STRIPE_WEBHOOK_SECRET: Output.map(stripe.webhookSecret, (value) => {
            if (!value) throw new Error("Canary webhook secret required");
            return value;
          }),
        },
      });
    }

    if (attachCustomDomains) {
      const VerifyDeployment = deploymentVerification(
        Effect.gen(function* () {
          if (protectedHosts) yield* protectedHosts.verify;
          if (canaryRoutes) yield* canaryRoutes.verify;
        }),
      );
      yield* VerifyDeployment({
        stage: production ? "prod" : "staging",
        revision,
        run: deployment,
        domain: baseDomain,
        web: web.workerName,
        router: withRouter ? router.workerName : undefined,
        edgeReady: canaryRoutes?.ready,
      });
    }

    interface StackOutput {
      stage: typeof stage;
      baseDomain: typeof baseDomain;
      webUrl: string | typeof web.url;
      routerUrl: string | typeof router.url;
      routerWorkerName: typeof router.workerName;
      routesKvNamespaceId: typeof routesKv.namespaceId;
      controlPlaneDbId: typeof controlDb.databaseId;
      adminToken: typeof adminToken;
      zoneId?: NonNullable<typeof wildcard>["zone"]["zoneId"];
      wildcardPattern?: NonNullable<typeof wildcard>["route"]["pattern"];
      wildcardDnsRecordId?: NonNullable<typeof wildcard>["dnsRecord"]["recordId"];
      canaryWebRoute?: NonNullable<typeof canaryRoutes>["webRoute"]["pattern"];
      canaryApiRoute?: NonNullable<typeof canaryRoutes>["apiRoute"]["pattern"];
      emailSendingDomain?: NonNullable<typeof emailSending>["domain"];
      emailSendingSubdomainId?: Extract<
        NonNullable<typeof emailSending>,
        { managedByThisStage: true }
      >["subdomainId"];
      emailSendingEnabled?: Extract<
        NonNullable<typeof emailSending>,
        { managedByThisStage: true }
      >["enabled"];
      stripeProductId?: NonNullable<typeof stripe>["productId"];
      stripeMonthlyPriceId?: NonNullable<typeof stripe>["monthlyPriceId"];
      stripeWebhookId?: NonNullable<typeof stripe>["webhookId"];
      stripePortalConfigId?: NonNullable<typeof stripe>["portalId"];
    }
    const output: StackOutput = {
      stage,
      baseDomain,
      webUrl: attachCustomDomains && webDomain ? `https://${webDomain}` : web.url,
      routerUrl: attachCustomDomains && apiDomain ? `https://${apiDomain}` : router.url,
      routerWorkerName: router.workerName,
      routesKvNamespaceId: routesKv.namespaceId,
      controlPlaneDbId: controlDb.databaseId,
      adminToken,
    };
    if (wildcard) {
      output.zoneId = wildcard.zone.zoneId;
      output.wildcardPattern = wildcard.route.pattern;
      output.wildcardDnsRecordId = wildcard.dnsRecord.recordId;
    }
    if (canaryRoutes) {
      output.canaryWebRoute = canaryRoutes.webRoute.pattern;
      output.canaryApiRoute = canaryRoutes.apiRoute.pattern;
    }
    if (emailSending) {
      output.emailSendingDomain = emailSending.domain;
      if (emailSending.managedByThisStage) {
        output.emailSendingSubdomainId = emailSending.subdomainId;
        output.emailSendingEnabled = emailSending.enabled;
      }
    }
    if (stripe) {
      output.stripeProductId = stripe.productId;
      output.stripeMonthlyPriceId = stripe.monthlyPriceId;
      output.stripeWebhookId = stripe.webhookId;
      output.stripePortalConfigId = stripe.portalId;
    }
    return output;
  }),
);
