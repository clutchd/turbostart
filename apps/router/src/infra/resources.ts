import * as NodeURL from "node:url";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Stripe from "@alchemy.run/stripe";
import { MACHINE_TIER_SPECS } from "@turbostart/core";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import type { Input } from "alchemy/Input";
import * as Output from "alchemy/Output";
import { retain } from "alchemy/RemovalPolicy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { StageSettings } from "./stage.ts";

const migrationsDir = NodeURL.fileURLToPath(new URL("../../../../migrations", import.meta.url));

/** Adopts the existing Cloudflare zone for `turbostart.dev` without taking destructive ownership. */
export const TurboStartZone = StageSettings.pipe(
  Effect.flatMap(({ baseDomain }) =>
    Cloudflare.Zone.Zone("TurboStartZone", { name: baseDomain }).pipe(adopt(true), retain()),
  ),
);

/** Edge KV table mapping `route:<handle>` -> Fly Sprite upstream metadata. */
export const TenantRoutes = StageSettings.pipe(
  Effect.flatMap(({ production, safeStage }) => {
    const kv = Cloudflare.KV.Namespace("TenantRoutes", {
      title: production ? "turbostart-tenant-routes" : `turbostart-tenant-routes-${safeStage}`,
    });
    return production ? kv.pipe(adopt(true), retain()) : kv;
  }),
);

/** Control-plane D1 database holding organizations, members, instances, and health telemetry. */
export const ControlPlaneDb = StageSettings.pipe(
  Effect.flatMap(({ production, safeStage }) => {
    const db = Cloudflare.D1.Database("ControlPlaneDb", {
      name: production ? "turbostart-control-plane" : `turbostart-control-plane-${safeStage}`,
      primaryLocationHint: "wnam",
      migrations: migrationsDir,
    });
    return production ? db.pipe(adopt(true), retain()) : db;
  }),
);

/** Auto-generated bearer token protecting internal control-plane endpoints. */
export const RouterAdminSecret = Alchemy.makeRandom("RouterAdminSecret", { bytes: 32 });

/** Native Cloudflare Workers `send_email` binding for transactional login & invite emails. */
export const MailSender = Cloudflare.Email.SendEmail("MailSender");

/**
 * Onboards `mail.<baseDomain>` on Cloudflare Email Service (auto-provisions SPF, DKIM,
 * and return-path DNS records on the Cloudflare zone). Enabled when `CLOUDFLARE_EMAIL_SENDING_ENABLED=1`
 * and `CLOUDFLARE_API_TOKEN` includes `Zone -> Email Sending: Edit`.
 */
export const OptionalCloudflareEmailSending = Effect.gen(function* () {
  const flag = yield* Config.withDefault(Config.String("CLOUDFLARE_EMAIL_SENDING_ENABLED"), "");
  const enabled = flag === "1" || flag.toLowerCase() === "true";
  if (!enabled) return undefined;

  const { baseDomain, attachLiveDomains } = yield* StageSettings;
  if (!attachLiveDomains) {
    return { domain: `mail.${baseDomain}`, managedByThisStage: false as const };
  }

  const zone = yield* TurboStartZone;
  const subdomain = yield* Cloudflare.Email.SendingSubdomain("MailSendingSubdomain", {
    zoneId: zone.zoneId,
    name: `mail.${baseDomain}`,
    previewEnabled: false,
  }).pipe(adopt(true), retain());

  return {
    domain: subdomain.name,
    subdomainId: subdomain.subdomainId,
    enabled: subdomain.enabled,
    managedByThisStage: true as const,
  };
});

/**
 * Proxied wildcard placeholder + Worker Route so every `https://<handle>.turbostart.dev`
 * hits the edge router with Cloudflare Universal SSL and full WebSocket support.
 */
export const WildcardEdgeRouting = (workerName: Input<string>) =>
  Effect.gen(function* () {
    const { baseDomain, wildcardPattern } = yield* StageSettings;
    const zone = yield* TurboStartZone;

    const dnsRecord = yield* Cloudflare.DNS.Record("WildcardEdgeRecord", {
      zoneId: zone.zoneId,
      name: `*.${baseDomain}`,
      type: "AAAA",
      content: "100::",
      proxied: true,
      comment: "turbostart wildcard edge proxy placeholder (managed by Alchemy)",
    }).pipe(adopt(true));

    const route = yield* Cloudflare.Workers.WorkerRoute("WildcardEdgeRoute", {
      zoneId: zone.zoneId,
      pattern: wildcardPattern,
      script: workerName,
    }).pipe(adopt(true));

    return { zone, dnsRecord, route };
  });

/**
 * Exact-host Worker Routes for staging (`canary.<baseDomain>/*` and `api-canary.<baseDomain>/*`)
 * so they cleanly take precedence over production's `*.<baseDomain>/*` wildcard Worker Route.
 */
export const CanaryEdgeRoutes = (webWorkerName: Input<string>, routerWorkerName: Input<string>) =>
  Effect.gen(function* () {
    const { webDomain, apiDomain } = yield* StageSettings;
    if (!webDomain || !apiDomain) return undefined;
    const zone = yield* TurboStartZone;

    const webRoute = yield* Cloudflare.Workers.WorkerRoute("CanaryWebRoute", {
      zoneId: zone.zoneId,
      pattern: `${webDomain}/*`,
      script: webWorkerName,
    }).pipe(adopt(true));

    const apiRoute = yield* Cloudflare.Workers.WorkerRoute("CanaryApiRoute", {
      zoneId: zone.zoneId,
      pattern: `${apiDomain}/*`,
      script: routerWorkerName,
    }).pipe(adopt(true));

    return { webRoute, apiRoute };
  });

/**
 * Simple v1 Stripe catalog: one Starter monthly plan ($9/mo) + webhook endpoint.
 * Skipped cleanly until `STRIPE_API_KEY` is provided so Cloudflare-only deploys work immediately.
 */
export const OptionalStripeBilling = (webhookBaseUrl: Input<string | undefined>) =>
  Effect.gen(function* () {
    const apiKey = yield* Config.option(Config.Redacted("STRIPE_API_KEY"));
    const rawKey = Option.isSome(apiKey) ? Redacted.value(apiKey.value).trim() : "";
    if (rawKey.length === 0) {
      return undefined;
    }

    const { production, stage } = yield* StageSettings;
    const isTestKey = rawKey.startsWith("rk_test_") || rawKey.startsWith("sk_test_");
    // Never attach test-mode Stripe resources to prod, or live-mode Stripe keys to non-prod stages.
    if (production && isTestKey) {
      return undefined;
    }
    if (!production && !isTestKey) {
      return undefined;
    }

    const suffix = production ? "" : ` (${stage})`;

    const product = yield* Stripe.Product("StarterProduct", {
      name: `turbostart Hosted T3 Code${suffix}`,
      description:
        "Unofficial managed cloud hosting for official T3 Code on Fly.io Sprites by Clutchd, LLC.",
      unitLabel: "server",
      statementDescriptor: "turbostart.dev",
      metadata: {
        tier: "starter",
        provider: "fly-sprite",
      },
    });

    const monthlyPrice = yield* Stripe.Price("StarterMonthlyPrice", {
      product,
      currency: "usd",
      unitAmount: MACHINE_TIER_SPECS.starter.monthlyPriceUsdCents,
      recurring: {
        interval: "month",
        usageType: "licensed",
      },
      metadata: {
        tier: "starter",
      },
    });

    const webhook = yield* Stripe.WebhookEndpoint("BillingWebhook", {
      url: Output.interpolate`${webhookBaseUrl}/api/webhooks/stripe`,
      description: `turbostart billing lifecycle webhook (${stage})`,
      enabledEvents: [
        "checkout.session.completed",
        "customer.subscription.created",
        "customer.subscription.updated",
        "customer.subscription.deleted",
        "invoice.payment_failed",
      ],
    });

    return {
      productId: product.id,
      monthlyPriceId: monthlyPrice.id,
      webhookId: webhook.id,
      webhookSecret: webhook.secret,
    };
  });
