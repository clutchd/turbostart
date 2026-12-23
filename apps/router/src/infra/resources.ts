import * as NodeURL from "node:url";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Stripe from "@alchemy.run/stripe";
import { MACHINE_TIER_SPECS, type MachineTier } from "@turbostart/core";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import type { Input } from "alchemy/Input";
import * as Output from "alchemy/Output";
import { retain } from "alchemy/RemovalPolicy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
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

/** Independent stable key per stage. Losing the state makes stored workspace credentials unreadable. */
export const WorkspaceEncryptionKey = Alchemy.makeRandom("WorkspaceEncryptionKey", { bytes: 32 });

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

    // Status stays independent of the application Worker and its database.
    const history = yield* Cloudflare.KV.Namespace("StatusHistory", {
      title: "turbostart-status-history",
    }).pipe(retain());
    const status = yield* Cloudflare.Worker("Status", {
      name: "turbostart-status",
      main: "./apps/router/src/status-worker.ts",
      assets: "./status",
      compatibility: { date: "2026-05-22", flags: ["global_fetch_strictly_public"] },
      env: { HISTORY: history, DOMAIN: baseDomain },
      crons: ["*/5 * * * *"],
    });
    yield* Cloudflare.Workers.WorkerRoute("StatusRoute", {
      zoneId: zone.zoneId,
      pattern: `status.${baseDomain}/*`,
      script: status.workerName,
    });
    yield* Cloudflare.DNS.Record("StatusPageDns", {
      zoneId: zone.zoneId,
      name: `status.${baseDomain}`,
      type: "CNAME",
      content: baseDomain,
      proxied: true,
      comment: "TurboStart service status",
    });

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

// The connector is installed on the private router. Discover its public DNS
// target at deployment without copying a connector token into Worker bindings.
const nativeCanaryTunnel = Effect.gen(function* () {
  const account = yield* Config.String("CLOUDFLARE_ACCOUNT_ID");
  const token = yield* Config.Redacted("CLOUDFLARE_API_TOKEN");
  return yield* Effect.promise(async () => {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${account}/cfd_tunnel?is_deleted=false&per_page=100`,
      {
        headers: { authorization: `Bearer ${Redacted.value(token)}` },
        redirect: "error",
      },
    );
    if (!response.ok) throw new Error("Cannot read native Canary tunnels.");
    const { result } = Schema.decodeUnknownSync(
      Schema.Struct({
        result: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
      }),
    )(await response.json());
    const matches = result.filter((t) => /^turbostart-native-canary-[a-f0-9]{8}$/.test(t.name));
    const id = matches[0]?.id;
    if (matches.length !== 1 || !id || !/^[a-f0-9-]{36}$/.test(id))
      throw new Error("Expected one native Canary tunnel.");
    return `${id}.cfargotunnel.com`;
  });
});
/**
 * Exact-host Worker Routes for Canary (`canary.<baseDomain>/*` and `api.canary.<baseDomain>/*`)
 * so they cleanly take precedence over production's `*.<baseDomain>/*` wildcard Worker Route.
 */
export const CanaryEdgeRoutes = (webWorkerName: Input<string>, routerWorkerName: Input<string>) =>
  Effect.gen(function* () {
    const { webDomain, apiDomain, legacyApiDomain, canaryServers } = yield* StageSettings;
    if (!webDomain || !apiDomain || !legacyApiDomain) return undefined;
    const zone = yield* TurboStartZone;

    const webRoute = yield* Cloudflare.Workers.WorkerRoute("CanaryWebRoute", {
      zoneId: zone.zoneId,
      pattern: `${webDomain}/*`,
      script: webWorkerName,
    }).pipe(adopt(true));

    yield* Cloudflare.Workers.WorkerRoute("CanaryApiRoute", {
      zoneId: zone.zoneId,
      pattern: `${legacyApiDomain}/*`,
      script: routerWorkerName,
    }).pipe(adopt(true));
    const apiRoute = yield* Cloudflare.Workers.WorkerRoute("CanaryNestedApiRoute", {
      zoneId: zone.zoneId,
      pattern: `${apiDomain}/*`,
      script: routerWorkerName,
    }).pipe(adopt(true));

    // A route without a script overrides the parent production wildcard.
    // Cloudflare terminates TLS and forwards directly to the private connector.
    const tunnel = yield* nativeCanaryTunnel;
    const aliases = [
      ["CanaryTenant", `*.${webDomain}`],
      ["CanaryCallback", legacyApiDomain],
      ...canaryServers.map(({ handle, hostname }) => [`CanaryServer-${handle}`, hostname] as const),
    ] as const;
    for (const [id, name] of aliases) {
      yield* Cloudflare.DNS.Record(id + "Dns", {
        zoneId: zone.zoneId,
        name,
        type: "CNAME",
        content: tunnel,
        proxied: true,
        comment: "Turbostart native Canary",
      }).pipe(adopt(true));
    }
    for (const [id, pattern] of [
      ["CanaryTenantRoute", `*.${webDomain}/*`],
      ["BloodCanaryRoute", `blood.${webDomain}/*`],
      ["BloodWake", `${legacyApiDomain}/api/hosting/next-wake`],
      ["BloodTestWebhook", `${legacyApiDomain}/api/webhooks/stripe`],
      ...canaryServers.map(
        ({ handle, hostname }) => [`CanaryServerRoute-${handle}`, `${hostname}/*`] as const,
      ),
    ] as const) {
      yield* Cloudflare.Workers.WorkerRoute(id, { zoneId: zone.zoneId, pattern }).pipe(adopt(true));
    }
    return { webRoute, apiRoute };
  });

/** Each server size has the same price for personal and business use, with separate tax codes. */
export const OptionalStripeBilling = (webhookBaseUrl: Input<string | undefined>) =>
  Effect.gen(function* () {
    const apiKey = yield* Config.option(Config.Redacted("STRIPE_API_KEY"));
    const { production, stage, attachCustomDomains } = yield* StageSettings;
    if (!attachCustomDomains) return undefined;
    const mode = Option.isSome(apiKey)
      ? Redacted.value(apiKey.value)
          .trim()
          .match(/^[rs]k_(live|test)_\w+$/)?.[1]
      : undefined;
    if (production && mode !== "live") {
      return yield* Effect.die(
        new Error(
          "Production deploys require a live STRIPE_API_KEY to preserve billing resources.",
        ),
      );
    }
    if (Option.isNone(apiKey) || (!production && mode !== "test")) return undefined;

    const suffix = production ? "" : ` (${stage})`;

    const createPlan = (tier: MachineTier, id: string, team: boolean) =>
      Effect.gen(function* () {
        const spec = MACHINE_TIER_SPECS[tier];
        const product = yield* Stripe.Product(id + "Product", {
          name: `Turbostart ${spec.label}${team ? " for teams" : ""}${suffix}`,
          description: `Managed T3 Code hosting · Up to ${spec.maxCpus} vCPUs and ${spec.maxRamGb} GB RAM per server. AI usage is separate.`,
          unitLabel: "server",
          taxCode: team ? "txcd_10101000" : "txcd_10010001",
          statementDescriptor: "turbostart.dev",
          metadata: { tier, provider: "fly-sprite" },
        });
        const price = yield* Stripe.Price(`${id}MonthlyPrice${spec.monthlyPriceUsdCents}`, {
          product,
          currency: "usd",
          unitAmount: spec.monthlyPriceUsdCents,
          recurring: { interval: "month", usageType: "licensed" },
          metadata: { tier },
        });
        return { productId: product.id, priceId: price.id };
      });

    const starter = yield* createPlan("starter", "Starter", false);
    const teamStarter = yield* createPlan("starter", "Team", true);
    const developer = yield* createPlan("standard", "Developer", false);
    const teamDeveloper = yield* createPlan("standard", "TeamDeveloper", true);
    const power = yield* createPlan("pro", "Power", false);
    const teamPower = yield* createPlan("pro", "TeamPower", true);

    const portal = yield* Stripe.BillingPortalConfiguration("BillingPortal", {
      name: `turbostart${suffix}`,
      features: {
        invoiceHistory: { enabled: true },
        paymentMethodUpdate: { enabled: true },
        subscriptionCancel: { enabled: true, mode: "at_period_end" },
      },
    });

    const webhook = yield* Stripe.WebhookEndpoint("BillingWebhook", {
      url: Output.interpolate`${webhookBaseUrl}/api/webhooks/stripe`,
      description: `turbostart billing lifecycle webhook (${stage})`,
      enabledEvents: [
        "checkout.session.completed",
        "checkout.session.async_payment_succeeded",
        "checkout.session.async_payment_failed",
        "checkout.session.expired",
        "customer.subscription.updated",
        "customer.subscription.deleted",
        "invoice.paid",
        "invoice.payment_failed",
      ],
    });

    return {
      apiKey: apiKey.value,
      productId: starter.productId,
      monthlyPriceId: starter.priceId,
      teamPriceId: teamStarter.priceId,
      developerPriceId: developer.priceId,
      teamDeveloperPriceId: teamDeveloper.priceId,
      powerPriceId: power.priceId,
      teamPowerPriceId: teamPower.priceId,
      portalId: portal.id,
      webhookId: webhook.id,
      webhookSecret: webhook.secret,
    };
  });
