import assert from "node:assert/strict";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Fly from "@alchemy.run/fly";
import * as Stripe from "@alchemy.run/stripe";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { isActionState, State } from "alchemy/State";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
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
import { prepareHostedWeb } from "./scripts/prepare-hosted-web.ts";

const get = (url: string, headers?: HeadersInit) =>
  fetch(url, { redirect: "manual", headers, signal: AbortSignal.timeout(15000) });

async function checkHealth(stage: string, domain: string, revision?: string) {
  if (stage === "prod") {
    const [api, web] = await Promise.all([
      get(`https://api.${domain}/api/health`),
      get(`https://${domain}/`),
    ]);
    assert(api.ok, "Router health failed");
    assert.partialDeepStrictEqual(
      await api.json(),
      revision
        ? { ok: true, service: "turbostart-router", stage: "prod", revision, domain }
        : { ok: true, service: "turbostart-router", stage: "prod", domain },
    );
    assert.equal(web.status, 200);
  } else {
    const accessClientId = process.env.CF_ACCESS_CLIENT_ID?.trim();
    const accessClientSecret = process.env.CF_ACCESS_CLIENT_SECRET?.trim();
    const hasAnyAccess = Boolean(accessClientId || accessClientSecret);
    if (hasAnyAccess) {
      assert(
        accessClientId && accessClientSecret,
        "Both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must be set for Canary health checks.",
      );
    }

    const unauthUrls = [`https://canary.${domain}/`, `https://api.canary.${domain}/api/health`];
    const [unauthResponses, api] = await Promise.all([
      Promise.all(unauthUrls.map((url) => get(url))),
      accessClientId && accessClientSecret
        ? get(`https://api.canary.${domain}/api/health`, {
            "CF-Access-Client-Id": accessClientId,
            "CF-Access-Client-Secret": accessClientSecret,
          })
        : Promise.resolve(undefined),
    ]);

    for (const [index, res] of unauthResponses.entries()) {
      assert(
        res.status === 403 ||
          (res.status === 302 &&
            /^https:\/\/[^/]+\.cloudflareaccess\.com\//.test(res.headers.get("location") ?? "")),
        `Expected Access on ${unauthUrls[index]}`,
      );
    }

    if (!api) {
      console.warn(
        "Skipping authenticated Canary health check: CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET are not set.",
      );
      return;
    }

    assert(api.ok, `Authenticated Canary router health failed (${api.status})`);
    assert.partialDeepStrictEqual(
      await api.json(),
      revision
        ? { ok: true, service: "turbostart-router", revision, domain }
        : { ok: true, service: "turbostart-router", domain },
    );
  }
}

const VerifyDeployment = Alchemy.Action(
  "VerifyDeployment",
  Effect.fn(function* (input: {
    stage: string;
    revision: string;
    run: string;
    web: string;
    domain: string;
    router?: string;
  }) {
    yield* Effect.tryPromise(() =>
      checkHealth(input.stage, input.domain, input.router ? input.revision : undefined),
    ).pipe(Effect.retry({ times: 5, schedule: Schedule.spaced("3 seconds") }));
    return input.router ? input.revision : null;
  }),
);

const verifyCanary = Effect.fn(function* (revision: string, domain: string) {
  assert.match(revision, /^[a-f0-9]{40}$/);
  const { name } = yield* Alchemy.Stack;
  const state = yield* Option.getOrThrow(yield* Effect.serviceOption(State));
  const verified = yield* state
    .get({ stack: name, stage: "staging", fqn: VerifyDeployment.Type })
    .pipe(Effect.orDie);
  assert(
    isActionState(verified) && verified.status === "ran" && verified.output === revision,
    "Release the revision that passed canary health checks.",
  );
  yield* Effect.tryPromise(() => checkHealth("canary", domain, revision)).pipe(Effect.orDie);
});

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
    const webWorkerName = production ? "turbostart-web" : `turbostart-web-${safeStage}`;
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
      domain?: string;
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
      webBase.domain = webDomain;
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
          STRIPE_WEBHOOK_SECRET: Output.map(stripe.webhookSecret, (value) => {
            if (!value) throw new Error("Canary webhook secret required");
            return value;
          }),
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
  }).pipe(Effect.provide(RouterWorker.layer)),
);
