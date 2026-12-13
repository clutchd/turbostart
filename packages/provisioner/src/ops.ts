import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { routeKeyForHandle, spriteNameForHandle } from "@turbostart/core";
import * as Effect from "effect/Effect";
import { SpritesClient, SpritesClientLive } from "./sprites.ts";
import { T3_HEALTH_PATH, T3_SERVICE_NAME, T3_SERVICE_PORT } from "./t3.ts";

const CF_API = "https://api.cloudflare.com/client/v4";
const BLUEPRINT_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../blueprints/t3code",
);

interface CfEnv {
  readonly accountId: string;
  readonly apiToken: string;
  readonly stage: string;
  readonly baseDomain: string;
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
  return { accountId, apiToken, stage, baseDomain, apiBaseUrl };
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
  const data = (await res.json()) as {
    readonly result?: ReadonlyArray<{ readonly uuid: string; readonly name: string }>;
  };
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
  const data = (await res.json()) as {
    readonly result?: ReadonlyArray<{ readonly id: string; readonly title: string }>;
  };
  const found = data.result?.find((ns) => ns.title === expectedTitle);
  if (!found) {
    throw new Error(`KV namespace '${expectedTitle}' not found`);
  }
  return found.id;
}

export async function queryD1<T = Record<string, unknown>>(
  env: CfEnv,
  sql: string,
  params: ReadonlyArray<string | number | null> = [],
): Promise<ReadonlyArray<T>> {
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
  const payload = (await res.json()) as {
    readonly success: boolean;
    readonly result?: ReadonlyArray<{ readonly results?: ReadonlyArray<T> }>;
    readonly errors?: ReadonlyArray<{ readonly message?: string }>;
  };
  if (!payload.success) {
    throw new Error(payload.errors?.[0]?.message ?? "D1 query failed");
  }
  return payload.result?.[0]?.results ?? [];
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
  const rows = await queryD1<{
    readonly sprite_name: string;
    readonly package: string;
    readonly sprite_url: string;
    readonly t3_version: string;
    readonly baseline_checkpoint_id: string;
    readonly status: string;
    readonly claimed_by_handle: string | null;
    readonly created_at: string;
  }>(env, "SELECT * FROM warm_sprites ORDER BY created_at DESC LIMIT 50");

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

export async function createPromoCode(input: {
  readonly stage: string;
  readonly code: string;
  readonly percentOff: number;
  readonly maxRedemptions: number;
  readonly note: string | null;
  readonly dryRun?: boolean;
}) {
  const code = input.code.trim().toUpperCase();
  if (!/^[A-Z0-9_-]{3,}$/.test(code)) {
    throw new Error("Use at least three letters, numbers, hyphens, or underscores for --code.");
  }
  if (!Number.isSafeInteger(input.percentOff) || input.percentOff < 1 || input.percentOff > 100) {
    throw new Error("--percent-off must be an integer from 1 to 100.");
  }
  if (!Number.isSafeInteger(input.maxRedemptions) || input.maxRedemptions < 1) {
    throw new Error("--max-redemptions must be a positive integer.");
  }
  if (input.dryRun) return { ...input, code };
  const env = resolveCfEnv(input.stage);
  const now = new Date().toISOString();
  await queryD1(
    env,
    `INSERT INTO promo_codes
      (code, percent_off, max_redemptions, redeemed_count, note, created_at)
     VALUES (?, ?, ?, 0, ?, ?)
     ON CONFLICT(code) DO UPDATE SET
      percent_off = excluded.percent_off,
      max_redemptions = excluded.max_redemptions,
      note = excluded.note`,
    [code, input.percentOff, input.maxRedemptions, input.note, now],
  );
  const rows = await queryD1(env, "SELECT * FROM promo_codes WHERE code = ?", [code]);
  return rows[0];
}

export async function listPromoCodes(stage = "prod") {
  const env = resolveCfEnv(stage);
  return queryD1(env, "SELECT * FROM promo_codes ORDER BY created_at DESC LIMIT 50");
}

/**
 * Mints a real 6-digit passwordless login code directly in D1 so operators can sign into
 * `/dashboard` immediately from the CLI even before Resend email delivery is configured.
 */
export async function mintCliLoginCode(input: { readonly email: string; readonly stage: string }) {
  const env = resolveCfEnv(input.stage);
  const email = input.email.trim().toLowerCase();
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  const code = String((buf[0] ?? 0) % 1_000_000).padStart(6, "0");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${email}:${code}`),
  );
  const codeHash = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 10 * 60 * 1000).toISOString();

  await queryD1(
    env,
    `INSERT INTO login_codes (id, email, code_hash, attempts, expires_at, created_at)
     VALUES (?, ?, ?, 0, ?, ?)`,
    [crypto.randomUUID(), email, codeHash, expiresAt, now.toISOString()],
  );

  return { stage: input.stage, email, code, expiresAt };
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
    queryD1<{ readonly sprite_name: string }>(
      env,
      "SELECT sprite_name FROM instances WHERE handle = ?",
      [handle],
    ),
    queryD1<{ readonly sprite_name: string | null }>(
      env,
      "SELECT sprite_name FROM onboarding_sessions WHERE handle = ?",
      [handle],
    ),
    queryD1<{ readonly sprite_name: string }>(
      env,
      "SELECT sprite_name FROM warm_sprites WHERE claimed_by_handle = ?",
      [handle],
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
  await queryD1(env, "DELETE FROM organizations WHERE slug = ?", [handle]);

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

export async function runSignupBenchmark(input: {
  readonly stage: string;
  readonly keep?: boolean;
}) {
  const env = resolveCfEnv(input.stage);
  const headers = new Headers({ "content-type": "application/json" });
  if (input.stage === "staging" || input.stage === "canary") {
    const jwt = process.env.TURBOSTART_CF_ACCESS_TOKEN?.trim();
    if (!jwt || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(jwt))
      throw new Error("Set TURBOSTART_CF_ACCESS_TOKEN for the Canary API.");
    headers.set("cookie", "CF_Authorization=" + jwt);
  }
  const suffix = Math.random().toString(36).slice(2, 7);
  const handle = `bench${suffix}`;
  const code = `BENCH-${suffix.toUpperCase()}`;

  await createPromoCode({
    stage: input.stage,
    code,
    percentOff: 100,
    maxRedemptions: 1,
    note: "CLI end-to-end latency benchmark",
  });

  const t0 = Date.now();
  let spriteName: string | undefined;
  let onboardingId: string | undefined;

  try {
    const signupRes = await fetch(`${env.apiBaseUrl}/api/public/signup`, {
      method: "POST",
      headers,
      redirect: "error",
      body: JSON.stringify({
        handle,
        email: `bench-${suffix}@turbostart.dev`,
        displayName: handle,
        plan: "personal",
        promoCode: code,
        returnOrigin: `https://${env.baseDomain}`,
      }),
    });
    const signupJson = (await signupRes.json()) as {
      readonly onboardingId?: string;
      readonly accessToken?: string;
      readonly error?: string;
    };
    if (!signupRes.ok || !signupJson.onboardingId || !signupJson.accessToken) {
      throw new Error(`Signup failed (${signupRes.status}): ${signupJson.error ?? "unknown"}`);
    }
    const signupMs = Date.now() - t0;
    onboardingId = signupJson.onboardingId;

    let readySession:
      | {
          readonly status: string;
          readonly spriteName: string | null;
          readonly publicUrl: string;
          readonly t3Version: string | null;
          readonly baselineCheckpointId: string | null;
          readonly pairing: { readonly pairUrl: string } | null;
          readonly errorDetail: string | null;
        }
      | undefined;

    while (Date.now() - t0 < 60_000) {
      const pollRes = await fetch(
        `${env.apiBaseUrl}/api/public/onboarding/${encodeURIComponent(signupJson.onboardingId)}?token=${encodeURIComponent(signupJson.accessToken)}`,
        { headers, redirect: "error" },
      );
      const pollJson = (await pollRes.json()) as { readonly session?: typeof readySession };
      const s = pollJson.session;
      if (s?.spriteName) spriteName = s.spriteName;
      if (s?.status === "ready") {
        readySession = s;
        break;
      }
      if (s?.status === "failed") {
        throw new Error(`Provisioning failed: ${s.errorDetail ?? "unknown"}`);
      }
      await new Promise((r) => setTimeout(r, 400));
    }

    if (!readySession) {
      throw new Error("Timed out waiting 60s for onboarding session to reach ready");
    }
    const readyMs = Date.now() - t0;

    let edgeStatus = 0;
    let edgeMs = 0;
    let edgeLabel: string | null = null;
    if (input.stage === "prod") {
      const edgeStart = Date.now();
      const edgeRes = await fetch(`${readySession.publicUrl}${T3_HEALTH_PATH}`);
      edgeStatus = edgeRes.status;
      if (edgeRes.ok) {
        const edgeJson = (await edgeRes.json().catch(() => null)) as {
          readonly label?: string;
        } | null;
        edgeLabel = edgeJson?.label ?? null;
      }
      edgeMs = Date.now() - edgeStart;
    }

    return {
      ok: true,
      stage: input.stage,
      handle,
      spriteName: readySession.spriteName,
      publicUrl: readySession.publicUrl,
      t3Version: readySession.t3Version,
      baselineCheckpointId: readySession.baselineCheckpointId,
      hasPairingUrl: Boolean(readySession.pairing?.pairUrl),
      timingsMs: {
        signup: signupMs,
        ready: readyMs,
        edgeProbe: edgeMs,
        total: Date.now() - t0,
      },
      edgeStatus,
      edgeLabel,
      underTenSeconds: readyMs <= 10_000,
    };
  } finally {
    if (!input.keep) {
      if (spriteName) {
        await deleteSpriteAnyBackend(spriteName);
      }
      await deleteKvKey(env, routeKeyForHandle(handle)).catch(() => undefined);
      await queryD1(env, "DELETE FROM instances WHERE handle = ?", [handle]).catch(() => undefined);
      if (onboardingId) {
        await queryD1(env, "DELETE FROM onboarding_sessions WHERE id = ?", [onboardingId]).catch(
          () => undefined,
        );
      }
      await queryD1(env, "DELETE FROM organizations WHERE slug = ?", [handle]).catch(
        () => undefined,
      );
      if (spriteName) {
        await queryD1(env, "DELETE FROM warm_sprites WHERE sprite_name = ?", [spriteName]).catch(
          () => undefined,
        );
      }
      await queryD1(env, "DELETE FROM promo_codes WHERE code = ?", [code]).catch(() => undefined);
      await queryD1(env, "DELETE FROM accounts WHERE email = ?", [
        `bench-${suffix}@turbostart.dev`,
      ]).catch(() => undefined);
    }
  }
}
