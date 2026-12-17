import {
  DEFAULT_SPRITE_IDLE_TIMEOUT_MS,
  type InventorySprite,
  MACHINE_TIER_SPECS,
  MachineTier,
  hostingBudget,
  readSpriteInventory,
  readSpriteUsage,
} from "@turbostart/core";
import * as Schema from "effect/Schema";
import { queryD1, resolveCfEnv } from "./ops.ts";

const Registration = Schema.Struct({
  name: Schema.String,
  tier: Schema.NullOr(MachineTier),
  kind: Schema.Literals([
    "paid",
    "nonbillable",
    "unpaid",
    "setup",
    "failed",
    "deleting",
    "template",
  ]),
});
interface Registration extends Schema.Schema.Type<typeof Registration> {}

async function registrations(stage: string) {
  return queryD1(
    resolveCfEnv(stage),
    `
    SELECT i.sprite_name name, i.machine_tier tier,
      CASE WHEN s.promo_code IS NOT NULL THEN 'nonbillable'
           WHEN o.subscription_status IN ('active','trialing') AND o.stripe_subscription_id IS NOT NULL THEN 'paid'
           ELSE 'unpaid' END kind
    FROM instances i JOIN organizations o ON i.org_id = o.id
    LEFT JOIN onboarding_sessions s ON i.handle = s.handle
    WHERE i.provider = 'fly-sprite-v2' AND i.status != 'deleted'
    UNION ALL
    SELECT sprite_name, machine_tier, CASE WHEN status IN ('failed','deleting') THEN status ELSE 'setup' END
    FROM onboarding_sessions WHERE status != 'ready' AND sprite_name IS NOT NULL
    UNION ALL SELECT sprite_name, NULL, 'template' FROM golden_checkpoints`,
    [],
    Registration,
  );
}

const hour = 3600_000;
const usd = (amount: number) => Math.round(amount * 100) / 100;
type Spend = ReadonlyMap<string, { readonly costUsd: number }>;
const total = (report: Spend) =>
  usd(Array.from(report.values()).reduce((sum, v) => sum + v.costUsd, 0));

export function auditUsage(
  now: Date,
  inventory: readonly InventorySprite[],
  registered: readonly Registration[],
  day: Spend,
  month: Spend,
) {
  const owners = new Map(registered.map((row) => [row.name, row]));
  const present = new Set(inventory.map((vm) => vm.name));
  const alerts: string[] = [];
  const servers = inventory.map((vm) => {
    const row = owners.get(vm.name);
    const kind = vm.name === "ts-studio" ? "demo" : (row?.kind ?? "untracked");
    const running = vm.status === "running";
    const started = vm.last_start?.at_ms;
    const hours = running && started ? (now.getTime() - started) / hour : 0;
    const { auto_idle, idle_timeout_ms, max_cpus, max_ram_gb } = vm.config;
    const today = day.get(vm.name)?.costUsd ?? 0;
    const spent = month.get(vm.name)?.costUsd ?? 0;
    const flag = (issue: string) => alerts.push(vm.name + ": " + issue);
    if (kind === "demo") {
      if (!running) flag("the public demo is offline");
      if (today > 1.5) flag("demo cost exceeded $1.50 over 24 hours");
    } else {
      if (kind === "untracked") flag("no registration in production or canary");
      if (kind === "unpaid" && running) flag("running without a subscription or billing exemption");
      if (kind === "failed" || kind === "deleting") flag("incomplete server cleanup");
      if (auto_idle !== "suspend" || !idle_timeout_ms) {
        flag("idle suspension is disabled or missing");
      } else if (idle_timeout_ms > DEFAULT_SPRITE_IDLE_TIMEOUT_MS) {
        flag(
          "idle suspension set to " +
            idle_timeout_ms / 1000 +
            "s, target " +
            DEFAULT_SPRITE_IDLE_TIMEOUT_MS / 1000 +
            "s",
        );
      }
      if (hours >= (kind === "setup" || kind === "template" ? 0.5 : 6)) {
        flag("continuously running for " + hours.toFixed(1) + " hours");
      }
      if (row?.tier) {
        const spec = MACHINE_TIER_SPECS[row.tier];
        if (max_cpus !== spec.maxCpus || max_ram_gb !== spec.maxRamGb)
          flag("size differs from plan");
        const { targetCost } = hostingBudget(row.tier);
        if (spent >= targetCost) flag("monthly hosting budget reached");
        else if (today * 30 > targetCost) flag("24-hour spend is above the plan's daily budget");
      }
    }
    return {
      name: vm.name,
      kind,
      status: vm.status,
      idleSeconds: auto_idle === "suspend" && idle_timeout_ms ? idle_timeout_ms / 1000 : null,
      cost24hUsd: usd(today),
      costMonthToDateUsd: usd(spent),
    };
  });
  for (const row of owners.values()) {
    if (
      !present.has(row.name) &&
      (row.kind === "paid" || row.kind === "nonbillable" || row.kind === "template")
    ) {
      alerts.push(row.name + ": registered VM missing from Fly");
    }
  }
  if (!present.has("ts-studio")) alerts.push("ts-studio: demo missing from Fly");
  const removed = [...day].reduce(
    (sum, [name, usage]) => (present.has(name) ? sum : sum + usage.costUsd),
    0,
  );
  if (removed >= 1) alerts.push("Removed servers cost $" + usd(removed) + " over 24 hours");
  return {
    observedAt: now.toISOString(),
    running: servers.filter((s) => s.status === "running").length,
    total: servers.length,
    cost24hUsd: total(day),
    costMonthToDateUsd: total(month),
    alerts,
    servers,
  };
}

export async function checkUsage() {
  const token = process.env.SPRITES2_API_TOKEN?.trim();
  if (!token) throw new Error("Missing SPRITES2_API_TOKEN");
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const [inventory, prod, canary, day, month] = await Promise.all([
    readSpriteInventory(token),
    registrations("prod"),
    registrations("canary"),
    readSpriteUsage(token, new Date(now.getTime() - 24 * hour), now),
    readSpriteUsage(token, monthStart, now),
  ]);
  return {
    ...auditUsage(now, inventory, [...prod, ...canary], day.byName, month.byName),
    provisional: day.partial || month.partial,
  };
}
