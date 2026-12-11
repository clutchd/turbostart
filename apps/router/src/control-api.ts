import type * as cf from "@cloudflare/workers-types";
import {
  HealthEventInput,
  MachineTier,
  OrganizationKind,
  SubscriptionStatus,
  TenantRouteRecord,
  canOrgProvisionAnotherInstance,
  isSubscriptionEntitled,
  normalizeHandle,
  routeKeyForHandle,
  spriteNameForHandle,
  validateHandle,
} from "@turbostart/core";
import * as Schema from "effect/Schema";

export interface ControlPlaneDeps {
  readonly kv: cf.KVNamespace;
  readonly db: cf.D1Database;
  readonly adminToken: string;
  readonly stripeWebhookSecret?: string;
  readonly stage: string;
  readonly baseDomain: string;
}

const CreateOrgPayload = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
  kind: Schema.optional(OrganizationKind),
  ownerEmail: Schema.String,
  subscriptionStatus: Schema.optional(SubscriptionStatus),
  maxInstances: Schema.optional(Schema.NullOr(Schema.Number)),
  defaultMachineTier: Schema.optional(MachineTier),
  defaultSkillsRepo: Schema.optional(Schema.NullOr(Schema.String)),
  stripeCustomerId: Schema.optional(Schema.NullOr(Schema.String)),
});

const PatchOrgPayload = Schema.Struct({
  subscriptionStatus: Schema.optional(SubscriptionStatus),
  maxInstances: Schema.optional(Schema.NullOr(Schema.Number)),
  defaultMachineTier: Schema.optional(MachineTier),
  defaultSkillsRepo: Schema.optional(Schema.NullOr(Schema.String)),
  stripeCustomerId: Schema.optional(Schema.NullOr(Schema.String)),
  stripeSubscriptionId: Schema.optional(Schema.NullOr(Schema.String)),
});

const RegisterInstancePayload = Schema.Struct({
  handle: Schema.String,
  displayName: Schema.String,
  ownerEmail: Schema.String,
  spriteName: Schema.optional(Schema.String),
  spriteUrl: Schema.String,
  machineTier: Schema.optional(MachineTier),
  lastCheckpointId: Schema.optional(Schema.NullOr(Schema.String)),
  t3Version: Schema.optional(Schema.NullOr(Schema.String)),
  bypassBilling: Schema.optional(Schema.Boolean),
});

const PutRoutePayload = Schema.Struct({
  orgSlug: Schema.optional(Schema.String),
  spriteName: Schema.String,
  spriteUrl: Schema.String,
  status: Schema.optional(Schema.Literals(["active", "suspended"])),
});

interface OrgRow {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly kind: string;
  readonly owner_email: string;
  readonly stripe_customer_id: string | null;
  readonly stripe_subscription_id: string | null;
  readonly subscription_status: SubscriptionStatus;
  readonly max_instances: number | null;
  readonly default_machine_tier: string;
  readonly default_skills_repo: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface InstanceRow {
  readonly id: string;
  readonly org_id: string;
  readonly owner_email: string;
  readonly handle: string;
  readonly display_name: string;
  readonly provider: string;
  readonly machine_tier: string;
  readonly sprite_name: string;
  readonly sprite_url: string;
  readonly public_url: string;
  readonly status: string;
  readonly last_checkpoint_id: string | null;
  readonly t3_version: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

export const constantTimeEqual = (a: string, b: string): boolean => {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
};

export const verifyBearerToken = (request: Request, expectedToken: string): boolean => {
  const header = request.headers.get("authorization");
  if (!header || !header.startsWith("Bearer ")) return false;
  const presented = header.slice("Bearer ".length).trim();
  return presented.length > 0 && constantTimeEqual(presented, expectedToken);
};

const toHex = (buffer: ArrayBuffer): string =>
  Array.from(new Uint8Array(buffer))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/** Verify Stripe `Stripe-Signature` header (`t=<unix>,v1=<hex>`) with WebCrypto HMAC-SHA256. */
export const verifyStripeSignature = async (
  payload: string,
  signatureHeader: string | null,
  secret: string,
  nowMs = Date.now(),
): Promise<boolean> => {
  if (!signatureHeader || secret.length === 0) return false;
  let timestamp: string | undefined;
  const signatures: string[] = [];

  for (const part of signatureHeader.split(",")) {
    const [rawKey, rawValue] = part.split("=", 2);
    const key = rawKey?.trim();
    const value = rawValue?.trim();
    if (!key || !value) continue;
    if (key === "t") timestamp = value;
    if (key === "v1") signatures.push(value);
  }

  if (!timestamp || signatures.length === 0) return false;
  const parsedTs = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(parsedTs)) return false;
  if (Math.abs(Math.floor(nowMs / 1000) - parsedTs) > 300) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${timestamp}.${payload}`),
  );
  const expected = toHex(digest);

  return signatures.some((sig) => constantTimeEqual(sig, expected));
};

const decodeJson = async <A>(
  request: Request,
  schema: Schema.Decoder<A>,
): Promise<
  { readonly ok: true; readonly value: A } | { readonly ok: false; readonly response: Response }
> => {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return { ok: false, response: json({ error: "Invalid JSON body" }, 400) };
  }
  try {
    const value = Schema.decodeUnknownSync(schema)(raw);
    return { ok: true, value };
  } catch (error) {
    return {
      ok: false,
      response: json(
        {
          error: "Validation failed",
          detail: error instanceof Error ? error.message : String(error),
        },
        400,
      ),
    };
  }
};

const mapStripeStatus = (raw: string | undefined): SubscriptionStatus => {
  switch (raw) {
    case "active":
      return "active";
    case "trialing":
      return "trialing";
    case "past_due":
    case "unpaid":
      return "past_due";
    case "canceled":
    case "incomplete_expired":
      return "canceled";
    default:
      return "inactive";
  }
};

const syncOrgRouteStatus = async (
  deps: ControlPlaneDeps,
  orgId: string,
  orgSlug: string,
  status: SubscriptionStatus,
): Promise<void> => {
  const entitled = isSubscriptionEntitled(status);
  const rows = await deps.db
    .prepare(
      "SELECT handle, sprite_name, sprite_url FROM instances WHERE org_id = ? AND status != 'deleted'",
    )
    .bind(orgId)
    .all<{ handle: string; sprite_name: string; sprite_url: string }>();

  const now = new Date().toISOString();
  const routeStatus = entitled ? "active" : "suspended";
  for (const row of rows.results ?? []) {
    const record: TenantRouteRecord = {
      handle: row.handle,
      orgSlug,
      spriteName: row.sprite_name,
      spriteUrl: row.sprite_url,
      status: routeStatus,
      updatedAt: now,
    };
    await deps.kv.put(routeKeyForHandle(row.handle), JSON.stringify(record));
  }
};

export const handleControlRequest = async (
  request: Request,
  deps: ControlPlaneDeps,
): Promise<Response> => {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method.toUpperCase();

  if (method === "GET" && (pathname === "/" || pathname === "/api/health")) {
    return new Response(
      JSON.stringify({
        ok: true,
        service: "turbostart-router",
        stage: deps.stage,
        domain: deps.baseDomain,
        notice:
          "Unofficial managed hosting infrastructure for official T3 Code by Clutchd, LLC. Not affiliated with T3 Tools, Inc.",
      }),
      {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "access-control-allow-origin": "*",
        },
      },
    );
  }

  // Stripe billing webhook (authenticated via Stripe-Signature HMAC, not admin bearer).
  if (method === "POST" && pathname === "/api/webhooks/stripe") {
    const rawBody = await request.text();
    const secret = deps.stripeWebhookSecret ?? "";
    const valid = await verifyStripeSignature(
      rawBody,
      request.headers.get("stripe-signature"),
      secret,
    );
    if (!valid) {
      return json({ error: "Invalid Stripe signature" }, 401);
    }

    let event: {
      readonly type?: string;
      readonly data?: {
        readonly object?: {
          readonly id?: string;
          readonly customer?: string;
          readonly subscription?: string;
          readonly status?: string;
          readonly metadata?: Record<string, string>;
        };
      };
    };
    try {
      event = JSON.parse(rawBody) as typeof event;
    } catch {
      return json({ error: "Malformed Stripe payload" }, 400);
    }

    const obj = event.data?.object;
    const customerId = obj?.customer;
    const orgSlugFromMeta = obj?.metadata?.orgSlug;
    const now = new Date().toISOString();

    let nextStatus: SubscriptionStatus | undefined;
    if (event.type === "checkout.session.completed") {
      nextStatus = "active";
    } else if (
      event.type === "customer.subscription.created" ||
      event.type === "customer.subscription.updated"
    ) {
      nextStatus = mapStripeStatus(obj?.status);
    } else if (event.type === "customer.subscription.deleted") {
      nextStatus = "canceled";
    } else if (event.type === "invoice.payment_failed") {
      nextStatus = "past_due";
    }

    if (nextStatus && (customerId || orgSlugFromMeta)) {
      const org = orgSlugFromMeta
        ? await deps.db
            .prepare("SELECT * FROM organizations WHERE slug = ?")
            .bind(normalizeHandle(orgSlugFromMeta))
            .first<OrgRow>()
        : await deps.db
            .prepare("SELECT * FROM organizations WHERE stripe_customer_id = ?")
            .bind(customerId ?? "")
            .first<OrgRow>();

      if (org) {
        const subId = event.type?.startsWith("customer.subscription.")
          ? (obj?.id ?? org.stripe_subscription_id)
          : (obj?.subscription ?? org.stripe_subscription_id);

        await deps.db
          .prepare(
            "UPDATE organizations SET subscription_status = ?, stripe_customer_id = COALESCE(?, stripe_customer_id), stripe_subscription_id = COALESCE(?, stripe_subscription_id), updated_at = ? WHERE id = ?",
          )
          .bind(nextStatus, customerId ?? null, subId ?? null, now, org.id)
          .run();

        await syncOrgRouteStatus(deps, org.id, org.slug, nextStatus);
      }
    }

    return json({ received: true, type: event.type ?? "unknown" });
  }

  // Everything else under /api/* requires the internal admin bearer token.
  if (!pathname.startsWith("/api/")) {
    return json({ error: "Not found" }, 404);
  }
  if (!verifyBearerToken(request, deps.adminToken)) {
    return json({ error: "Unauthorized" }, 401);
  }

  // --- Organizations ---
  if (pathname === "/api/orgs" && method === "GET") {
    const rows = await deps.db
      .prepare("SELECT * FROM organizations ORDER BY created_at DESC LIMIT 200")
      .all<OrgRow>();
    return json({ organizations: rows.results ?? [] });
  }

  if (pathname === "/api/orgs" && method === "POST") {
    const parsed = await decodeJson(request, CreateOrgPayload);
    if (!parsed.ok) return parsed.response;

    const slug = normalizeHandle(parsed.value.slug);
    if (slug.length < 2) {
      return json({ error: "Organization slug must be at least 2 characters" }, 400);
    }

    const kind = parsed.value.kind ?? "personal";
    const maxInstances =
      parsed.value.maxInstances !== undefined
        ? parsed.value.maxInstances
        : kind === "business"
          ? null
          : 1;
    const now = new Date().toISOString();
    const id = crypto.randomUUID();

    await deps.db
      .prepare(
        `INSERT INTO organizations
          (id, slug, name, kind, owner_email, stripe_customer_id, subscription_status, max_instances, default_machine_tier, default_skills_repo, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(slug) DO UPDATE SET
          name = excluded.name,
          kind = excluded.kind,
          subscription_status = excluded.subscription_status,
          max_instances = excluded.max_instances,
          default_machine_tier = excluded.default_machine_tier,
          default_skills_repo = excluded.default_skills_repo,
          updated_at = excluded.updated_at`,
      )
      .bind(
        id,
        slug,
        parsed.value.name,
        kind,
        parsed.value.ownerEmail,
        parsed.value.stripeCustomerId ?? null,
        parsed.value.subscriptionStatus ?? "inactive",
        maxInstances,
        parsed.value.defaultMachineTier ?? "starter",
        parsed.value.defaultSkillsRepo ?? null,
        now,
        now,
      )
      .run();

    const org = await deps.db
      .prepare("SELECT * FROM organizations WHERE slug = ?")
      .bind(slug)
      .first<OrgRow>();

    return json({ organization: org }, 201);
  }

  const orgMatch = /^\/api\/orgs\/([a-z0-9-]+)$/.exec(pathname);
  if (orgMatch && method === "PATCH") {
    const slug = orgMatch[1]!;
    const parsed = await decodeJson(request, PatchOrgPayload);
    if (!parsed.ok) return parsed.response;

    const existing = await deps.db
      .prepare("SELECT * FROM organizations WHERE slug = ?")
      .bind(slug)
      .first<OrgRow>();
    if (!existing) return json({ error: "Organization not found" }, 404);

    const nextStatus = parsed.value.subscriptionStatus ?? existing.subscription_status;
    const nextMax =
      parsed.value.maxInstances !== undefined ? parsed.value.maxInstances : existing.max_instances;
    const nextTier = parsed.value.defaultMachineTier ?? existing.default_machine_tier;
    const nextSkills =
      parsed.value.defaultSkillsRepo !== undefined
        ? parsed.value.defaultSkillsRepo
        : existing.default_skills_repo;
    const nextCustomer =
      parsed.value.stripeCustomerId !== undefined
        ? parsed.value.stripeCustomerId
        : existing.stripe_customer_id;
    const nextSub =
      parsed.value.stripeSubscriptionId !== undefined
        ? parsed.value.stripeSubscriptionId
        : existing.stripe_subscription_id;
    const now = new Date().toISOString();

    await deps.db
      .prepare(
        `UPDATE organizations
         SET subscription_status = ?, max_instances = ?, default_machine_tier = ?,
             default_skills_repo = ?, stripe_customer_id = ?, stripe_subscription_id = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(nextStatus, nextMax, nextTier, nextSkills, nextCustomer, nextSub, now, existing.id)
      .run();

    if (nextStatus !== existing.subscription_status) {
      await syncOrgRouteStatus(deps, existing.id, existing.slug, nextStatus);
    }

    const updated = await deps.db
      .prepare("SELECT * FROM organizations WHERE id = ?")
      .bind(existing.id)
      .first<OrgRow>();
    return json({ organization: updated });
  }

  // --- Org instances ---
  const orgInstancesMatch = /^\/api\/orgs\/([a-z0-9-]+)\/instances$/.exec(pathname);
  if (orgInstancesMatch && method === "GET") {
    const slug = orgInstancesMatch[1]!;
    const org = await deps.db
      .prepare("SELECT id FROM organizations WHERE slug = ?")
      .bind(slug)
      .first<{ id: string }>();
    if (!org) return json({ error: "Organization not found" }, 404);

    const rows = await deps.db
      .prepare(
        "SELECT * FROM instances WHERE org_id = ? AND status != 'deleted' ORDER BY created_at DESC",
      )
      .bind(org.id)
      .all<InstanceRow>();
    return json({ instances: rows.results ?? [] });
  }

  if (orgInstancesMatch && method === "POST") {
    const slug = orgInstancesMatch[1]!;
    const parsed = await decodeJson(request, RegisterInstancePayload);
    if (!parsed.ok) return parsed.response;

    const handleCheck = validateHandle(parsed.value.handle);
    if (!handleCheck.ok) {
      return json({ error: handleCheck.reason }, 400);
    }

    const org = await deps.db
      .prepare("SELECT * FROM organizations WHERE slug = ?")
      .bind(slug)
      .first<OrgRow>();
    if (!org) return json({ error: "Organization not found" }, 404);

    const countRow = await deps.db
      .prepare(
        "SELECT COUNT(*) as total FROM instances WHERE org_id = ? AND status != 'deleted' AND handle != ?",
      )
      .bind(org.id, handleCheck.handle)
      .first<{ total: number }>();

    const check = canOrgProvisionAnotherInstance(
      { subscriptionStatus: org.subscription_status, maxInstances: org.max_instances },
      countRow?.total ?? 0,
      { bypassBilling: parsed.value.bypassBilling },
    );
    if (!check.allowed) {
      return json({ error: check.reason }, 403);
    }

    const now = new Date().toISOString();
    const spriteName = parsed.value.spriteName ?? spriteNameForHandle(handleCheck.handle);
    const publicUrl = `https://${handleCheck.handle}.${deps.baseDomain}`;

    await deps.db
      .prepare(
        `INSERT INTO instances
          (id, org_id, owner_email, handle, display_name, provider, machine_tier, sprite_name, sprite_url, public_url, status, last_checkpoint_id, t3_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'fly-sprite', ?, ?, ?, ?, 'running', ?, ?, ?, ?)
         ON CONFLICT(handle) DO UPDATE SET
          display_name = excluded.display_name,
          machine_tier = excluded.machine_tier,
          sprite_name = excluded.sprite_name,
          sprite_url = excluded.sprite_url,
          status = 'running',
          last_checkpoint_id = COALESCE(excluded.last_checkpoint_id, instances.last_checkpoint_id),
          t3_version = COALESCE(excluded.t3_version, instances.t3_version),
          updated_at = excluded.updated_at`,
      )
      .bind(
        crypto.randomUUID(),
        org.id,
        parsed.value.ownerEmail,
        handleCheck.handle,
        parsed.value.displayName,
        parsed.value.machineTier ?? org.default_machine_tier,
        spriteName,
        parsed.value.spriteUrl,
        publicUrl,
        parsed.value.lastCheckpointId ?? null,
        parsed.value.t3Version ?? null,
        now,
        now,
      )
      .run();

    const routeRecord: TenantRouteRecord = {
      handle: handleCheck.handle,
      orgSlug: org.slug,
      spriteName,
      spriteUrl: parsed.value.spriteUrl,
      status: "active",
      updatedAt: now,
    };
    await deps.kv.put(routeKeyForHandle(handleCheck.handle), JSON.stringify(routeRecord));

    const instance = await deps.db
      .prepare("SELECT * FROM instances WHERE handle = ?")
      .bind(handleCheck.handle)
      .first<InstanceRow>();

    return json({ instance, route: routeRecord }, 201);
  }

  const orgInstanceDeleteMatch = /^\/api\/orgs\/([a-z0-9-]+)\/instances\/([a-z0-9-]+)$/.exec(
    pathname,
  );
  if (orgInstanceDeleteMatch && method === "DELETE") {
    const [, slug, handle] = orgInstanceDeleteMatch;
    const org = await deps.db
      .prepare("SELECT id FROM organizations WHERE slug = ?")
      .bind(slug!)
      .first<{ id: string }>();
    if (!org) return json({ error: "Organization not found" }, 404);

    await deps.db
      .prepare(
        "UPDATE instances SET status = 'deleted', updated_at = ? WHERE org_id = ? AND handle = ?",
      )
      .bind(new Date().toISOString(), org.id, handle!)
      .run();
    await deps.kv.delete(routeKeyForHandle(handle!));
    return json({ deleted: true, handle });
  }

  // --- Direct KV routes (for fast CLI/provisioner sync) ---
  const routeMatch = /^\/api\/routes\/([a-z0-9-]+)$/.exec(pathname);
  if (routeMatch) {
    const rawHandle = routeMatch[1]!;
    const handleCheck = validateHandle(rawHandle);
    if (!handleCheck.ok) {
      return json({ error: handleCheck.reason }, 400);
    }

    if (method === "GET") {
      const value = await deps.kv.get(routeKeyForHandle(handleCheck.handle), "json");
      if (!value) return json({ error: "Route not found" }, 404);
      return json({ route: value });
    }

    if (method === "PUT") {
      const parsed = await decodeJson(request, PutRoutePayload);
      if (!parsed.ok) return parsed.response;
      const record: TenantRouteRecord = {
        handle: handleCheck.handle,
        orgSlug: parsed.value.orgSlug ?? "default",
        spriteName: parsed.value.spriteName,
        spriteUrl: parsed.value.spriteUrl,
        status: parsed.value.status ?? "active",
        updatedAt: new Date().toISOString(),
      };
      await deps.kv.put(routeKeyForHandle(handleCheck.handle), JSON.stringify(record));
      return json({ route: record });
    }

    if (method === "DELETE") {
      await deps.kv.delete(routeKeyForHandle(handleCheck.handle));
      return json({ deleted: true, handle: handleCheck.handle });
    }
  }

  // --- Operational analytics / health events ---
  const eventsMatch = /^\/api\/instances\/([a-z0-9-]+)\/events$/.exec(pathname);
  if (eventsMatch) {
    const handle = normalizeHandle(eventsMatch[1]!);

    if (method === "POST") {
      const parsed = await decodeJson(request, HealthEventInput);
      if (!parsed.ok) return parsed.response;

      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      await deps.db
        .prepare(
          `INSERT INTO health_events (id, instance_handle, event_type, status_code, latency_ms, detail, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          handle,
          parsed.value.eventType,
          parsed.value.statusCode ?? null,
          parsed.value.latencyMs ?? null,
          parsed.value.detail ?? null,
          now,
        )
        .run();
      return json({ id, handle, createdAt: now }, 201);
    }

    if (method === "GET") {
      const rows = await deps.db
        .prepare(
          "SELECT * FROM health_events WHERE instance_handle = ? ORDER BY created_at DESC LIMIT 50",
        )
        .bind(handle)
        .all();
      return json({ events: rows.results ?? [] });
    }
  }

  return json({ error: "Not found" }, 404);
};
