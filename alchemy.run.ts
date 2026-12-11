import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Fly from "@alchemy.run/fly";
import * as Stripe from "@alchemy.run/stripe";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  ControlPlaneDb,
  OptionalCloudflareEmailSending,
  OptionalStripeBilling,
  RouterAdminSecret,
  TenantRoutes,
  WildcardEdgeRouting,
} from "./apps/router/src/infra/resources.ts";
import { StageSettings } from "./apps/router/src/infra/stage.ts";
import * as RouterWorker from "./apps/router/src/worker.ts";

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
    const { stage, safeStage, production, baseDomain, apiHost, attachLiveDomains } =
      yield* StageSettings;
    const routesKv = yield* TenantRoutes;
    const controlDb = yield* ControlPlaneDb;
    const adminToken = yield* RouterAdminSecret;
    const router = yield* RouterWorker.Router;

    // Static marketing & onboarding site hosted on Cloudflare Workers Assets.
    const web = yield* Cloudflare.Website.StaticSite("Web", {
      name: production ? "turbostart-web" : `turbostart-web-${safeStage}`,
      cwd: "apps/web",
      command: "bun run build",
      outdir: "dist",
      assets: {
        notFoundHandling: "single-page-application",
      },
      dev: { command: "bun run dev" },
      ...(attachLiveDomains ? { domain: baseDomain } : {}),
    });

    // Attach *.turbostart.dev wildcard DNS + Worker route in production.
    const wildcard = attachLiveDomains ? yield* WildcardEdgeRouting(router.workerName) : undefined;

    // Onboard native Cloudflare Email Sending subdomain (mail.turbostart.dev) when enabled.
    const emailSending = yield* OptionalCloudflareEmailSending;

    // Provision Stripe Starter product, monthly price, and webhook when a stage-appropriate STRIPE_API_KEY is set.
    const webhookBaseUrl = attachLiveDomains ? `https://${apiHost}` : router.url;
    const stripe = yield* OptionalStripeBilling(webhookBaseUrl);

    return {
      stage,
      baseDomain,
      webUrl: web.url,
      routerUrl: router.url,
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
      ...(emailSending
        ? {
            emailSendingDomain: emailSending.domain,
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
            stripeWebhookSecret: stripe.webhookSecret,
          }
        : {}),
    };
  }).pipe(Effect.provide(RouterWorker.layer)),
);
