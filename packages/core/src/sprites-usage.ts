import * as Schema from "effect/Schema";
import { MACHINE_TIER_SPECS, type MachineTier } from "./domain.ts";

export const SPRITES2_BETA_HEADER = "2026-12-01";
export const DEFAULT_SPRITE_IDLE_TIMEOUT_MS = 60_000;
const GiB = 1024 ** 3;

export function normalizeSpriteStatus(status: string): "running" | "suspended" | "cold" {
  if (status === "running") return "running";
  if (status === "suspended" || status === "warm" || status === "warm_stopped") return "suspended";
  return "cold";
}

export function hostingBudget(tier: MachineTier) {
  const cents = MACHINE_TIER_SPECS[tier].monthlyPriceUsdCents;
  const fees = (Math.round(cents * 0.029) + Math.round(cents * 0.007) + 30) / 100;
  return { fees, targetCost: (cents * 0.6) / 100 - fees };
}

const InventorySprite = Schema.Struct({
  name: Schema.NonEmptyString,
  status: Schema.NonEmptyString,
  last_start: Schema.optional(Schema.NullOr(Schema.Struct({ at_ms: Schema.Number }))),
  config: Schema.Struct({
    auto_idle: Schema.optional(Schema.Union([Schema.String, Schema.Boolean])),
    idle_timeout_ms: Schema.optional(Schema.Number),
    max_cpus: Schema.optional(Schema.Number),
    max_ram_gb: Schema.optional(Schema.Number),
  }),
});

export interface InventorySprite extends Schema.Schema.Type<typeof InventorySprite> {}

const inventoryPage = Schema.Struct({
  sprites: Schema.optionalKey(Schema.Array(InventorySprite)),
  data: Schema.optionalKey(Schema.Array(InventorySprite)),
  pagination: Schema.optional(
    Schema.Struct({ next_page_token: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
  has_more: Schema.optional(Schema.Boolean),
  next_continuation_token: Schema.optional(Schema.NullOr(Schema.String)),
});

const usageReport = Schema.Struct({
  partial: Schema.optional(Schema.Boolean),
  usage: Schema.Array(
    Schema.Struct({
      sprite_ref: Schema.NonEmptyString,
      cpu_time_sec: Schema.Number,
      reserved_memory_byte_sec: Schema.Number,
      hot_storage_byte_sec: Schema.Number,
      storage_byte_sec: Schema.Number,
      storage_write_requests: Schema.optional(Schema.Number),
    }),
  ),
});

// Only use the organization endpoints. Connecting to an individual VM can wake it.
async function readReport<A>(token: string, path: string, reportSchema: Schema.Decoder<A>) {
  const res = await fetch("https://api.sprites.dev/v1/" + path, {
    headers: { authorization: "Bearer " + token, "Sprites-Api-Beta": SPRITES2_BETA_HEADER },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Sprites report failed (${res.status})`);
  const data: unknown = await res.json();
  if (!Schema.is(reportSchema)(data)) throw new Error("Invalid Sprites report");
  return data;
}

export async function readSpriteInventory(token: string) {
  const sprites: InventorySprite[] = [];
  const seen = new Set<string>();
  let path = "sprites";
  while (true) {
    const page = await readReport(token, path, inventoryPage);
    const items = page.sprites ?? page.data;
    if (!items) throw new Error("Invalid Sprites report");
    sprites.push(...items);
    const next = page.pagination?.next_page_token ?? page.next_continuation_token;
    if (!next && !page.has_more) return sprites;
    if (!next || seen.has(next)) throw new Error("Incomplete Sprites inventory");
    seen.add(next);
    path = "sprites?page_token=" + encodeURIComponent(next);
  }
}

export async function readSpriteUsage(token: string, start: Date, end: Date) {
  const params = new URLSearchParams({
    start: start.toISOString(),
    end: end.toISOString(),
    group_by: "sprite",
  });
  const report = await readReport(token, "usage?" + params, usageReport);
  const elapsedSec = Math.max(1, (end.getTime() - start.getTime()) / 1000);
  const byName = new Map<
    string,
    { cpuSeconds: number; ramGbHours: number; storageGbAvg: number; costUsd: number }
  >();
  for (const bucket of report.usage) {
    const name = bucket.sprite_ref.split("/").at(-1);
    if (!name) throw new Error("Missing Sprite name in usage report");
    const totals = byName.get(name) ?? {
      cpuSeconds: 0,
      ramGbHours: 0,
      storageGbAvg: 0,
      costUsd: 0,
    };
    const memory = bucket.reserved_memory_byte_sec / (GiB * 3600);
    totals.cpuSeconds += bucket.cpu_time_sec;
    totals.ramGbHours += memory;
    totals.storageGbAvg += bucket.storage_byte_sec / (GiB * elapsedSec);
    // Fly charges hot storage while awake and retained storage across the entire interval.
    totals.costUsd +=
      (bucket.cpu_time_sec / 3600) * 0.0385 +
      memory * 0.021875 +
      ((bucket.storage_write_requests ?? 0) / 1000) * 0.005 +
      (bucket.hot_storage_byte_sec * 0.000683 + bucket.storage_byte_sec * 0.000027) / (GiB * 3600);
    byName.set(name, totals);
  }
  return { partial: report.partial ?? false, byName };
}
