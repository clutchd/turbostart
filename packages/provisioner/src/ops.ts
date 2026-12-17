import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { routeKeyForHandle, spriteNameForHandle } from "@turbostart/core";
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

const D1QueryPayload = Schema.Struct({
  success: Schema.Boolean,
  result: Schema.optional(
    Schema.Array(
      Schema.Struct({
        results: Schema.optional(Schema.Array(Schema.JsonObject)),
      }),
    ),
  ),
  errors: Schema.optional(Schema.Array(Schema.Struct({ message: Schema.optional(Schema.String) }))),
});

const WarmSpriteRow = Schema.Struct({
  sprite_name: Schema.String,
  package: Schema.String,
  sprite_url: Schema.String,
  t3_version: Schema.String,
  baseline_checkpoint_id: Schema.String,
  status: Schema.String,
  claimed_by_handle: Schema.NullOr(Schema.String),
  created_at: Schema.String,
});

const SpriteNameRow = Schema.Struct({ sprite_name: Schema.String });
const NullableSpriteNameRow = Schema.Struct({ sprite_name: Schema.NullOr(Schema.String) });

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

async function resolveD1DatabaseId(env: CfEnv): Promise<string> {
  const expectedName =
    env.stage === "prod" ? "turbostart-control-plane" : `turbostart-control-plane-${env.stage}`;
  const res = await fetch(`${CF_API}/accounts/${env.accountId}/d1/database?per_page=50`, {
    headers: { authorization: `Bearer ${env.apiToken}` },
  });
  if (!res.ok) {
    throw new Error(`Cloudflare D1 list failed (${res.status})`);
  }
  const data = Schema.decodeUnknownSync(D1ListResponse)(await res.json());
  const found = data.result?.find((db) => db.name === expectedName);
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

export async function queryD1(
  env: CfEnv,
  sql: string,
  params?: ReadonlyArray<string | number | null>,
): Promise<ReadonlyArray<Schema.JsonObject>>;
export async function queryD1<A>(
  env: CfEnv,
  sql: string,
  params: ReadonlyArray<string | number | null>,
  rowSchema: Schema.Decoder<A>,
): Promise<ReadonlyArray<A>>;
export async function queryD1<A>(
  env: CfEnv,
  sql: string,
  params: ReadonlyArray<string | number | null> = [],
  rowSchema?: Schema.Decoder<A>,
): Promise<ReadonlyArray<A> | ReadonlyArray<Schema.JsonObject>> {
  const dbId = await resolveD1DatabaseId(env);
  const res = await fetch(`${CF_API}/accounts/${env.accountId}/d1/database/${dbId}/query`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.apiToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ sql, params }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`D1 query failed (${res.status}): ${text.slice(0, 240)}`);
  }
  const payload = Schema.decodeUnknownSync(D1QueryPayload)(await res.json());
  if (!payload.success) {
    throw new Error(payload.errors?.[0]?.message ?? "D1 query failed");
  }
  const rows = payload.result?.[0]?.results ?? [];
  return rowSchema ? Schema.decodeUnknownSync(Schema.Array(rowSchema))(rows) : rows;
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
  const [report] = await queryD1(
    env,
    `SELECT
    (SELECT coalesce(sum(total),0) FROM signup_counts WHERE day >= ?1 AND event = 'visit') homeLoads,
    (SELECT coalesce(sum(total),0) FROM signup_counts WHERE day >= ?1 AND event = 'demo') demoClicks,
    (SELECT coalesce(sum(total),0) FROM signup_counts WHERE day >= ?1 AND event = 'signup') signupOpens,
    (SELECT coalesce(sum(total),0) FROM signup_counts WHERE day >= ?1 AND event = 'verify') emailCodesRequested,
    (SELECT count(*) FROM launch_requests WHERE created_at >= ?1) launchRequests,
    count(*) checkouts, count(paid_at) paid, count(ready_at) ready,
    count(connected_at) connected, count(expired_at) expired,
    round(100.0 * count(paid_at) / nullif(count(*),0), 1) checkoutToPaidPercent,
    round(100.0 * count(connected_at) / nullif(count(paid_at),0), 1) paidToConnectedPercent
    FROM subscription_checkouts WHERE created_at >= ?1`,
    [since],
  );
  const signIns = await queryD1(
    env,
    `SELECT substr(event, instr(substr(event, 6), ':') + 6) AS method,
      sum(CASE WHEN event LIKE 'auth:started:%' THEN total ELSE 0 END) AS started,
      sum(CASE WHEN event LIKE 'auth:completed:%' THEN total ELSE 0 END) AS completed
     FROM signup_counts WHERE day >= ?1 AND event LIKE 'auth:%' GROUP BY method ORDER BY started DESC`,
    [since],
  );
  return { stage, sinceUtc: since, ...report, signIns };
}

export async function getPoolStatus(stage = "prod") {
  const env = resolveCfEnv(stage);
  const rows = await queryD1(
    env,
    "SELECT * FROM warm_sprites ORDER BY created_at DESC LIMIT 50",
    [],
    WarmSpriteRow,
  );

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
  const setupScript = await readFile(resolve(BLUEPRINT_DIR, "setup.sh"), "utf8");
  const agentsMd = await readFile(resolve(BLUEPRINT_DIR, "skills-template/AGENTS.md"), "utf8");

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

        yield* sprites.writeFile({
          name: sprite.name,
          path: "/home/sprite/.turbostart/setup.sh",
          content: setupScript,
          mode: "0755",
        });
        yield* sprites.writeFile({
          name: sprite.name,
          path: "/home/sprite/workspace/AGENTS.md",
          content: agentsMd,
          mode: "0644",
        });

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
            `export HOME=/home/sprite PATH="$HOME/.local/bin:$PATH"; for _ in $(seq 1 20); do curl -fsS --max-time 2 http://127.0.0.1:${T3_SERVICE_PORT}${T3_HEALTH_PATH} >/dev/null && t3 --version && exit 0; sleep 0.5; done; exit 1`,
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
    await queryD1(
      env,
      `INSERT INTO warm_sprites
        (sprite_name, package, sprite_url, t3_version, baseline_checkpoint_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'ready', ?)`,
      [result.sprite.name, pkg, result.sprite.url, result.t3Version, result.checkpointId, now],
    );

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

export async function hardenOriginHandle(input: {
  readonly handle: string;
  readonly stage: string;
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
  if (s2Token) {
    await fetch(`https://api.sprites.dev/v1/sprites/${encodeURIComponent(spriteName)}`, {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${s2Token}`,
        "Sprites-Api-Beta": "2026-12-01",
      },
    }).catch(() => undefined);
  }
  if (process.env.FLY_API_TOKEN?.trim()) {
    await Effect.runPromise(
      SpritesClient.pipe(
        Effect.flatMap((c) => c.deleteSprite(spriteName)),
        Effect.provide(SpritesClientLive),
        Effect.ignore,
      ),
    );
  }
}

/**
 * Completely deprovisions a handle across Fly.io Sprites, Cloudflare KV, and D1.
 * Looks up every Sprite attached to the handle (including warm-pool sprites).
 */
export async function deprovisionHandle(input: {
  readonly handle: string;
  readonly stage: string;
}) {
  const env = resolveCfEnv(input.stage);
  const handle = input.handle.trim().toLowerCase();

  const [instanceRows, sessionRows, warmRows] = await Promise.all([
    queryD1(env, "SELECT sprite_name FROM instances WHERE handle = ?", [handle], SpriteNameRow),
    queryD1(
      env,
      "SELECT sprite_name FROM onboarding_sessions WHERE handle = ?",
      [handle],
      NullableSpriteNameRow,
    ),
    queryD1(
      env,
      "SELECT sprite_name FROM warm_sprites WHERE claimed_by_handle = ?",
      [handle],
      SpriteNameRow,
    ),
  ]);

  const spriteNames = Array.from(
    new Set(
      [
        spriteNameForHandle(handle),
        ...instanceRows.map((r) => r.sprite_name),
        ...sessionRows.map((r) => r.sprite_name).filter((s): s is string => Boolean(s)),
        ...warmRows.map((r) => r.sprite_name),
      ].filter(Boolean),
    ),
  );

  for (const spriteName of spriteNames) {
    await deleteSpriteAnyBackend(spriteName);
  }

  await deleteKvKey(env, routeKeyForHandle(handle));
  await queryD1(env, "DELETE FROM instances WHERE handle = ?", [handle]);
  await queryD1(env, "DELETE FROM onboarding_sessions WHERE handle = ?", [handle]);
  await queryD1(env, "DELETE FROM warm_sprites WHERE claimed_by_handle = ?", [handle]);
  await queryD1(env, "DELETE FROM health_events WHERE instance_handle = ?", [handle]);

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
