import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { routeKeyForHandle, spriteNameForStageHandle } from "@turbostart/core";
import { databaseFields } from "@turbostart/core/fields";
import {
  healthEvents,
  instances,
  launchRequests,
  onboardingSessions,
  signupCounts,
  subscriptionCheckouts,
  warmSprites,
} from "@turbostart/core/schema";
import { and, count, desc, eq, gte, like, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SpritesClient, SpritesClientLive } from "./sprites.ts";
import { T3_HEALTH_PATH, T3_SERVICE_NAME, T3_SERVICE_PORT } from "./t3.ts";

const CF_API = "https://api.cloudflare.com/client/v4";
const BLUEPRINT_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../blueprints/t3code",
);

const D1ListResponse = Schema.Struct({
  result: Schema.optional(
    Schema.Array(Schema.Struct({ uuid: Schema.String, name: Schema.String })),
  ),
});

const KvListResponse = Schema.Struct({
  result: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String }))),
});

const D1Rows = Schema.mutable(Schema.Array(Schema.mutable(Schema.Array(Schema.Json))));
const D1QueryPayload = Schema.Struct({
  success: Schema.Boolean,
  result: Schema.optional(
    Schema.Array(
      Schema.Struct({
        success: Schema.Boolean,
        results: Schema.optional(Schema.Struct({ rows: D1Rows })),
      }),
    ),
  ),
});

const HardenOriginBody = Schema.StructWithRest(
  Schema.Struct({
    error: Schema.optional(Schema.Json),
    detail: Schema.optional(Schema.Json),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
);

interface CfEnv {
  readonly accountId: string;
  readonly apiToken: string;
  readonly stage: string;
  readonly apiBaseUrl: string;
}

export function resolveCfEnv(stage = "prod"): CfEnv {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (!accountId || !apiToken) {
    throw new Error("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN must be set in .env");
  }
  const baseDomain = process.env.TURBOSTART_DOMAIN?.trim() || "turbostart.dev";
  const apiBaseUrl =
    stage === "prod"
      ? `https://api.${baseDomain}`
      : stage === "staging" || stage === "canary"
        ? `https://api.canary.${baseDomain}`
        : `https://turbostart-router-${stage}.clutchd-llc-da9.workers.dev`;
  // Canary keeps the D1 and KV names it was provisioned with.
  return { accountId, apiToken, stage: stage === "canary" ? "staging" : stage, apiBaseUrl };
}

const d1ListCache = new WeakMap<
  typeof fetch,
  Map<string, Promise<ReadonlyArray<{ readonly uuid: string; readonly name: string }>>>
>();

function accountCacheKey(env: CfEnv): string {
  return `${env.accountId}\0${env.apiToken}`;
}

function listD1Databases(env: CfEnv) {
  const fetcher = globalThis.fetch;
  let perAccount = d1ListCache.get(fetcher);
  if (!perAccount) {
    perAccount = new Map();
    d1ListCache.set(fetcher, perAccount);
  }
  const key = accountCacheKey(env);
  const existing = perAccount.get(key);
  if (existing) return existing;

  const pending = (async () => {
    const res = await fetcher(`${CF_API}/accounts/${env.accountId}/d1/database?per_page=50`, {
      headers: { authorization: `Bearer ${env.apiToken}` },
    });
    if (!res.ok) {
      throw new Error(`Cloudflare D1 list failed (${res.status})`);
    }
    const data = Schema.decodeUnknownSync(D1ListResponse)(await res.json());
    return data.result ?? [];
  })();
  perAccount.set(key, pending);
  pending.catch(() => {
    if (perAccount.get(key) === pending) perAccount.delete(key);
  });
  return pending;
}

async function resolveD1DatabaseId(env: CfEnv): Promise<string> {
  const expectedName =
    env.stage === "prod" ? "turbostart-control-plane" : `turbostart-control-plane-${env.stage}`;
  const databases = await listD1Databases(env);
  const found = databases.find((db) => db.name === expectedName);
  if (!found) {
    throw new Error(`D1 database '${expectedName}' not found`);
  }
  return found.uuid;
}

async function resolveKvNamespaceId(env: CfEnv): Promise<string> {
  const expectedTitle =
    env.stage === "prod" ? "turbostart-tenant-routes" : `turbostart-tenant-routes-${env.stage}`;
  const res = await fetch(
    `${CF_API}/accounts/${env.accountId}/storage/kv/namespaces?per_page=100`,
    { headers: { authorization: `Bearer ${env.apiToken}` } },
  );
  if (!res.ok) {
    throw new Error(`Cloudflare KV list failed (${res.status})`);
  }
  const data = Schema.decodeUnknownSync(KvListResponse)(await res.json());
  const found = data.result?.find((ns) => ns.title === expectedTitle);
  if (!found) {
    throw new Error(`KV namespace '${expectedTitle}' not found`);
  }
  return found.id;
}

// CLI commands run outside Workers. D1's raw endpoint preserves column order
// for Drizzle, including repeated column names in joins.
export async function remoteDatabase(env: CfEnv) {
  const id = await resolveD1DatabaseId(env);
  const endpoint = `${CF_API}/accounts/${env.accountId}/d1/database/${id}/raw`;
  return drizzle(async (sql, params, method) => {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${env.apiToken}`, "content-type": "application/json" },
      body: JSON.stringify({ sql, params }),
    });
    if (!response.ok) throw new Error(`D1 query failed (${response.status})`);
    const payload = Schema.decodeUnknownSync(D1QueryPayload)(await response.json());
    const statement = payload.result?.[0];
    if (!payload.success || !statement?.success) throw new Error("D1 query failed");
    const rows = statement.results?.rows ?? [];
    if (!statement.results?.rows && method !== "run") throw new Error("D1 did not return rows");
    // Drizzle expects a single array for get and undefined when no row matched.
    return { rows: method === "get" ? rows[0]! : rows };
  });
}

async function deleteKvKey(env: CfEnv, key: string): Promise<void> {
  const nsId = await resolveKvNamespaceId(env);
  await fetch(
    `${CF_API}/accounts/${env.accountId}/storage/kv/namespaces/${nsId}/values/${encodeURIComponent(key)}`,
    {
      method: "DELETE",
      headers: { authorization: `Bearer ${env.apiToken}` },
    },
  );
}

export async function signupFunnel(stage = "prod") {
  const env = resolveCfEnv(stage);
  const since = new Date(Date.now() - 6 * 86_400_000).toISOString().slice(0, 10);
  const db = await remoteDatabase(env);
  const eventTotal = (event: string) =>
    sql<number>`(${db
      .select({ total: sql`coalesce(sum(${signupCounts.total}),0)` })
      .from(signupCounts)
      .where(and(gte(signupCounts.day, since), eq(signupCounts.event, event)))})`;
  const paid = count(subscriptionCheckouts.paidAt);
  const connected = count(subscriptionCheckouts.connectedAt);
  const method = sql<string>`substr(${signupCounts.event},instr(substr(${signupCounts.event},6),':')+6)`;
  const signInTotal = (action: "started" | "completed") =>
    sql<number>`sum(case when ${signupCounts.event} like ${"auth:" + action + ":%"} then ${signupCounts.total} else 0 end)`;
  const started = signInTotal("started");
  const [report, signIns] = await Promise.all([
    db
      .select({
        homeLoads: eventTotal("visit"),
        demoClicks: eventTotal("demo"),
        signupOpens: eventTotal("signup"),
        emailCodesRequested: eventTotal("verify"),
        launchRequests: db.$count(launchRequests, gte(launchRequests.createdAt, since)),
        checkouts: count(),
        paid,
        ready: count(subscriptionCheckouts.readyAt),
        connected,
        expired: count(subscriptionCheckouts.expiredAt),
        checkoutToPaidPercent: sql<number | null>`round(100.0 * ${paid} / nullif(count(*),0),1)`,
        paidToConnectedPercent: sql<
          number | null
        >`round(100.0 * ${connected} / nullif(${paid},0),1)`,
      })
      .from(subscriptionCheckouts)
      .where(gte(subscriptionCheckouts.createdAt, since))
      .get(),
    db
      .select({ method, started, completed: signInTotal("completed") })
      .from(signupCounts)
      .where(and(gte(signupCounts.day, since), like(signupCounts.event, "auth:%")))
      .groupBy(method)
      .orderBy(desc(started)),
  ]);
  return { stage, sinceUtc: since, ...report, signIns };
}

export async function getPoolStatus(stage = "prod") {
  const env = resolveCfEnv(stage);
  const db = await remoteDatabase(env);
  const rows = await db
    .select(databaseFields(warmSprites))
    .from(warmSprites)
    .orderBy(desc(warmSprites.createdAt))
    .limit(50);

  return {
    stage,
    readyCount: rows.filter((r) => r.status === "ready").length,
    claimedCount: rows.filter((r) => r.status === "claimed").length,
    sprites: rows,
  };
}

function randomPoolName(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return `ts-pool-${Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")}`;
}

export async function warmPoolSprites(input: {
  readonly stage: string;
  readonly count: number;
  readonly pkg?: string;
}) {
  const env = resolveCfEnv(input.stage);
  const pkg = input.pkg ?? "t3code";
  const [setupScript, agentsMd, db] = await Promise.all([
    readFile(resolve(BLUEPRINT_DIR, "setup.sh"), "utf8"),
    readFile(resolve(BLUEPRINT_DIR, "skills-template/AGENTS.md"), "utf8"),
    remoteDatabase(env),
  ]);
  const warmOne = async () => {
    const startedAt = Date.now();
    const spriteName = randomPoolName();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const sprites = yield* SpritesClient;
        const sprite = yield* sprites.ensureSprite({
          name: spriteName,
          labels: [
            "managed-by=turbostart",
            "turbostart.pool=standby",
            `turbostart.package=${pkg}`,
            "turbostart.tier=starter",
          ],
        });

        yield* Effect.all(
          [
            sprites.writeFile({
              name: sprite.name,
              path: "/home/sprite/.turbostart/setup.sh",
              content: setupScript,
              mode: "0755",
            }),
            sprites.writeFile({
              name: sprite.name,
              path: "/home/sprite/workspace/AGENTS.md",
              content: agentsMd,
              mode: "0644",
            }),
          ],
          { concurrency: "unbounded" },
        );

        const boot = yield* sprites.exec({
          name: sprite.name,
          cmd: ["bash", "/home/sprite/.turbostart/setup.sh"],
          env: [
            "DISPLAY_NAME=turbostart",
            "GIT_USER_NAME=turbostart",
            "GIT_USER_EMAIL=workspace@turbostart.dev",
            `T3_PORT=${T3_SERVICE_PORT}`,
          ],
        });
        if (boot.exitCode !== 0) {
          throw new Error(`setup.sh failed (${boot.exitCode}): ${boot.stderr || boot.stdout}`);
        }

        yield* sprites.putService({
          name: sprite.name,
          serviceName: T3_SERVICE_NAME,
          cmd: "bash",
          args: [
            "-c",
            `export HOME=/home/sprite PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/bin:$PATH"; exec t3 serve --host 0.0.0.0 --port ${T3_SERVICE_PORT}`,
          ],
          dir: "/home/sprite/workspace",
          httpPort: T3_SERVICE_PORT,
        });

        const health = yield* sprites.exec({
          name: sprite.name,
          cmd: [
            "bash",
            "-c",
            `export HOME=/home/sprite PATH="$HOME/.local/bin:$PATH"; deadline=$((SECONDS + 10)); while [ "$SECONDS" -lt "$deadline" ]; do curl -fsS --max-time 2 http://127.0.0.1:${T3_SERVICE_PORT}${T3_HEALTH_PATH} >/dev/null && t3 --version && exit 0; sleep 0.2; done; exit 1`,
          ],
        });
        if (health.exitCode !== 0) {
          throw new Error(`T3 health check failed on ${sprite.name}`);
        }
        const t3Version = health.stdout.trim().split("\n").at(-1)?.trim() || "t3";

        const checkpoint = yield* sprites.createCheckpoint({
          name: sprite.name,
          comment: `baseline (${t3Version})`,
        });

        return { sprite, t3Version, checkpointId: checkpoint.id };
      }).pipe(Effect.provide(SpritesClientLive)),
    );

    const now = new Date().toISOString();
    await db.insert(warmSprites).values({
      spriteName: result.sprite.name,
      package: pkg,
      spriteUrl: result.sprite.url,
      t3Version: result.t3Version,
      baselineCheckpointId: result.checkpointId,
      status: "ready",
      createdAt: now,
    });

    return {
      spriteName: result.sprite.name,
      spriteUrl: result.sprite.url,
      t3Version: result.t3Version,
      checkpointId: result.checkpointId,
      elapsedMs: Date.now() - startedAt,
    };
  };

  return Promise.all(Array.from({ length: input.count }, () => warmOne()));
}

export type DestructiveStage = "canary" | "prod";

const WARM_POOL_SPRITE_PATTERN = /^ts-pool-[0-9a-f]{8}$/;

export function isDestructiveStage(stage: string | undefined): stage is DestructiveStage {
  return stage === "canary" || stage === "prod";
}

function spriteBelongsToStage(spriteName: string, stage: DestructiveStage): boolean {
  if (spriteName === "ts-studio" || spriteName.startsWith("ts-golden-")) return false;
  if (stage === "prod") return !spriteName.startsWith("ts-canary-");
  return spriteName.startsWith("ts-canary-") || WARM_POOL_SPRITE_PATTERN.test(spriteName);
}

export async function hardenOriginHandle(input: {
  readonly handle: string;
  readonly stage: DestructiveStage;
}) {
  const { apiBaseUrl } = resolveCfEnv(input.stage);
  const adminToken = process.env.ROUTER_ADMIN_TOKEN?.trim();
  if (!adminToken) {
    throw new Error("ROUTER_ADMIN_TOKEN must be set in .env");
  }
  const handle = input.handle.trim().toLowerCase();
  const res = await fetch(
    `${apiBaseUrl}/api/instances/${encodeURIComponent(handle)}/harden-origin`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
    },
  );
  const rawBody: unknown = await res.json().catch(() => ({}));
  const decodedBody = Schema.decodeUnknownOption(HardenOriginBody)(rawBody);
  const body = Option.isSome(decodedBody) ? decodedBody.value : {};
  if (!res.ok) {
    throw new Error(
      `harden-origin(${handle}) failed (${res.status}): ${String(body.error ?? body.detail ?? res.statusText)}`,
    );
  }
  return { stage: input.stage, ...body };
}

export async function requestLoginEmail(input: { readonly email: string; readonly stage: string }) {
  const { apiBaseUrl } = resolveCfEnv(input.stage);
  const response = await fetch(apiBaseUrl + "/api/auth/request-code", {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: input.email }),
  });
  if (!response.ok) throw new Error(`Email sign-in unavailable (${response.status}).`);
  return { stage: input.stage, sent: true };
}

async function deleteSpriteAnyBackend(spriteName: string): Promise<void> {
  const s2Token = process.env.SPRITES2_API_TOKEN?.trim();
  const flyToken = process.env.FLY_API_TOKEN?.trim();
  const tasks: Array<Promise<void>> = [];
  if (s2Token) {
    tasks.push(
      (async () => {
        const res = await fetch(
          `https://api.sprites.dev/v1/sprites/${encodeURIComponent(spriteName)}`,
          {
            method: "DELETE",
            headers: {
              authorization: `Bearer ${s2Token}`,
              "Sprites-Api-Beta": "2026-12-01",
            },
          },
        );
        if (res.status !== 404 && !res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(
            `Sprites 2 delete(${spriteName}) failed (${res.status}): ${text.slice(0, 200)}`,
          );
        }
      })(),
    );
  }
  if (flyToken) {
    tasks.push(
      Effect.runPromise(
        SpritesClient.pipe(
          Effect.flatMap((c) => c.deleteSprite(spriteName)),
          Effect.provide(SpritesClientLive),
        ),
      ),
    );
  }
  await Promise.all(tasks);
}

/**
 * Completely deprovisions a handle across Fly.io Sprites, Cloudflare KV, and D1.
 * Looks up every Sprite attached to the handle (including warm-pool sprites).
 */
export async function deprovisionHandle(input: {
  readonly handle: string;
  readonly stage: DestructiveStage;
}) {
  const s2Token = process.env.SPRITES2_API_TOKEN?.trim();
  const flyToken = process.env.FLY_API_TOKEN?.trim();
  if (!s2Token && !flyToken) {
    throw new Error(
      "Missing SPRITES2_API_TOKEN or FLY_API_TOKEN; refusing to erase DB/KV records without deleting Sprites.",
    );
  }
  const env = resolveCfEnv(input.stage);
  const handle = input.handle.trim().toLowerCase();

  const db = await remoteDatabase(env);
  const records = await db
    .select({
      name: sql<string | null>`${instances.spriteName}`,
      provider: sql<string | null>`${instances.provider}`,
    })
    .from(instances)
    .where(eq(instances.handle, handle))
    .unionAll(
      db
        .select({
          name: onboardingSessions.spriteName,
          provider: sql<string | null>`NULL`,
        })
        .from(onboardingSessions)
        .where(eq(onboardingSessions.handle, handle)),
    )
    .unionAll(
      db
        .select({
          name: warmSprites.spriteName,
          provider: sql<string | null>`NULL`,
        })
        .from(warmSprites)
        .where(eq(warmSprites.claimedByHandle, handle)),
    );
  for (const row of records) {
    if (row.provider === "fly-sprite-v2" && !s2Token) {
      throw new Error(
        "Missing SPRITES2_API_TOKEN for fly-sprite-v2 instance; refusing to erase DB/KV records.",
      );
    }
    if (row.provider === "fly-sprite" && !flyToken) {
      throw new Error(
        "Missing FLY_API_TOKEN for fly-sprite instance; refusing to erase DB/KV records.",
      );
    }
  }
  const spriteSet = new Set<string>();
  const fallbackSprite = spriteNameForStageHandle(handle, input.stage);
  if (spriteBelongsToStage(fallbackSprite, input.stage)) {
    spriteSet.add(fallbackSprite);
  }
  for (const row of records) {
    if (row.name && spriteBelongsToStage(row.name, input.stage)) {
      spriteSet.add(row.name);
    }
  }
  const spriteNames = [...spriteSet];

  await Promise.all(spriteNames.map(deleteSpriteAnyBackend));

  await Promise.all([
    deleteKvKey(env, routeKeyForHandle(handle)),
    db.delete(instances).where(eq(instances.handle, handle)),
    db.delete(onboardingSessions).where(eq(onboardingSessions.handle, handle)),
    db.delete(warmSprites).where(eq(warmSprites.claimedByHandle, handle)),
    db.delete(healthEvents).where(eq(healthEvents.instanceHandle, handle)),
  ]);

  return {
    ok: true,
    stage: input.stage,
    handle,
    deletedSprites: spriteNames,
    clearedKvKey: routeKeyForHandle(handle),
  };
}

/**
 * Resolves the stage's Cloudflare D1 database ID and launches Drizzle Studio locally
 * over `d1-http` using the existing `.env` Cloudflare credentials.
 */
export async function launchDrizzleStudio(input: {
  readonly stage: string;
  readonly port?: number;
}): Promise<number> {
  const env = resolveCfEnv(input.stage);
  const databaseId = await resolveD1DatabaseId(env);
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const port = input.port ?? 4983;

  console.log(
    `Launching Drizzle Studio for ${input.stage} D1 (${databaseId}) on https://local.drizzle.studio (port ${port})...`,
  );

  return new Promise<number>((resolveExit, rejectExit) => {
    const child = spawn("bunx", ["drizzle-kit", "studio", "--port", String(port)], {
      cwd: repoRoot,
      stdio: "inherit",
      env: {
        ...process.env,
        CLOUDFLARE_ACCOUNT_ID: env.accountId,
        CLOUDFLARE_API_TOKEN: env.apiToken,
        TURBOSTART_D1_DATABASE_ID: databaseId,
      },
    });
    child.on("error", rejectExit);
    child.on("exit", (code) => resolveExit(code ?? 0));
  });
}
