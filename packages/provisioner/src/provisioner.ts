import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  InvalidHandleError,
  T3_ADD_ENVIRONMENT_URL,
  T3_RELEASE,
  OFFICIAL_MOBILE_APPS,
  buildDirectPairUrl,
  type MachineTier,
  TEAM_SLUG_PATTERN,
  spriteNameForHandle,
  validateManagedHandle,
} from "@turbostart/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RouterClient, type RouterClientError } from "./router-client.ts";
import { type SpriteCheckpoint, SpritesApiError, SpritesClient } from "./sprites.ts";
import {
  T3_HEALTH_PATH,
  T3_SERVICE_NAME,
  T3_SERVICE_PORT,
  type T3ConnectRequestResult,
  type T3OutputParseError,
  parseConnectRequestJson,
  parsePairingJson,
  shellQuote,
} from "./t3.ts";

const BLUEPRINT_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../blueprints/t3code",
);
const SETUP_SCRIPT_LOCAL = resolve(BLUEPRINT_DIR, "setup.sh");
const DEFAULT_AGENTS_MD_LOCAL = resolve(BLUEPRINT_DIR, "skills-template/AGENTS.md");
const REMOTE_SETUP_PATH = "/home/sprite/.turbostart/setup.sh";

export class ProvisionerExecError extends Schema.TaggedError<ProvisionerExecError>()(
  "Provisioner.ExecError",
  {
    step: Schema.String,
    spriteName: Schema.String,
    exitCode: Schema.Number,
    stderr: Schema.String,
  },
) {}

export interface ProvisionRequest {
  readonly handle: string;
  readonly displayName: string;
  readonly userEmail: string;
  readonly orgSlug?: string;
  readonly machineTier?: MachineTier;
  readonly baseDomain?: string;
  readonly skillsRepo?: string;
  readonly installExecutor?: boolean;
  readonly requestT3Connect?: boolean;
  readonly pairingTtl?: string;
  readonly registerInOrg?: boolean;
  readonly bypassBilling?: boolean;
}

export interface ProvisionResult {
  readonly handle: string;
  readonly orgSlug: string;
  readonly spriteName: string;
  readonly spriteUrl: string;
  readonly publicUrl: string;
  readonly baselineCheckpointId: string;
  readonly t3Version: string;
  readonly pairing: {
    readonly pairUrl: string;
    readonly mobileAppLink: string;
    readonly expiresAt: string;
    readonly credentialId: string;
  };
  readonly t3Connect?: T3ConnectRequestResult;
  readonly apps: typeof OFFICIAL_MOBILE_APPS;
}

export interface HealthReport {
  readonly handle: string;
  readonly spriteName: string;
  readonly spriteStatus: "cold" | "warm" | "running" | "missing";
  readonly t3Healthy: boolean;
  readonly latencyMs: number;
  readonly detail?: string;
}

export type ProvisionerError =
  | InvalidHandleError
  | SpritesApiError
  | RouterClientError
  | ProvisionerExecError
  | T3OutputParseError;

const resolveValidHandle = (rawHandle: string, { existing = true } = {}) =>
  Effect.suspend(() => {
    const check = validateManagedHandle(rawHandle, { existing });
    return check.ok
      ? Effect.succeed(check.handle)
      : Effect.fail(new InvalidHandleError({ handle: rawHandle, reason: check.reason }));
  });

const runCheckedExec = (input: {
  readonly step: string;
  readonly spriteName: string;
  readonly cmd: ReadonlyArray<string>;
  readonly env?: ReadonlyArray<string>;
}) =>
  Effect.gen(function* () {
    const sprites = yield* SpritesClient;
    const result = yield* sprites.exec({
      name: input.spriteName,
      cmd: input.cmd,
      env: input.env,
    });
    if (result.exitCode !== 0) {
      return yield* new ProvisionerExecError({
        step: input.step,
        spriteName: input.spriteName,
        exitCode: result.exitCode,
        stderr: result.stderr || result.stdout,
      });
    }
    return result.stdout.trim();
  });

const installT3SpriteService = (spriteName: string) =>
  Effect.gen(function* () {
    const sprites = yield* SpritesClient;
    yield* sprites.putService({
      name: spriteName,
      serviceName: T3_SERVICE_NAME,
      cmd: "bash",
      args: [
        "-lc",
        `export HOME=/home/sprite PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/bin:$PATH"; exec t3 serve --host 0.0.0.0 --port ${T3_SERVICE_PORT}`,
      ],
      dir: "/home/sprite/workspace",
      httpPort: T3_SERVICE_PORT,
    });
  });

/**
 * Provision an isolated Fly.io Sprite running official T3 Code, take a baseline
 * recovery checkpoint, register its `<handle>.turbostart.dev` edge route, and
 * mint pairing credentials for the official T3 Code mobile/desktop app.
 */
export const provisionInstance = Effect.fn("Provisioner.provisionInstance")(function* (
  req: ProvisionRequest,
) {
  const startedAt = Date.now();
  const handle = yield* resolveValidHandle(req.handle, { existing: false });
  const orgSlug = req.orgSlug ?? handle;
  if (!TEAM_SLUG_PATTERN.test(orgSlug)) {
    return yield* new InvalidHandleError({ handle: orgSlug, reason: "Invalid team slug." });
  }
  const machineTier = req.machineTier ?? "starter";
  const baseDomain = req.baseDomain ?? "turbostart.dev";
  const spriteName = spriteNameForHandle(handle);
  const publicUrl = `https://${handle}.${baseDomain}`;

  const sprites = yield* SpritesClient;
  const router = yield* RouterClient;

  // 1. Create or adopt the Fly Sprite with org + handle ownership labels.
  const sprite = yield* sprites.ensureSprite({
    name: spriteName,
    labels: [
      "managed-by=turbostart",
      `turbostart.org=${orgSlug}`,
      `turbostart.handle=${handle}`,
      `turbostart.tier=${machineTier}`,
    ],
  });

  // 2. Upload blueprint setup script and friendly default AGENTS.md.
  const [setupScript, agentsMd] = yield* Effect.all(
    [
      Effect.tryPromise({
        try: () => readFile(SETUP_SCRIPT_LOCAL, "utf8"),
        catch: (cause) =>
          new SpritesApiError({
            operation: "readSetupScript",
            spriteName,
            detail: cause instanceof Error ? cause.message : String(cause),
          }),
      }),
      req.skillsRepo
        ? Effect.succeed("")
        : Effect.tryPromise({
            try: () => readFile(DEFAULT_AGENTS_MD_LOCAL, "utf8"),
            catch: () => "",
          }).pipe(Effect.orElseSucceed(() => "")),
    ],
    { concurrency: "unbounded" },
  );

  const uploads = [
    sprites.writeFile({
      name: sprite.name,
      path: REMOTE_SETUP_PATH,
      content: setupScript,
      mode: "0755",
    }),
  ];
  if (agentsMd.length > 0) {
    uploads.push(
      sprites.writeFile({
        name: sprite.name,
        path: "/home/sprite/workspace/AGENTS.md",
        content: agentsMd,
        mode: "0644",
      }),
    );
  }
  yield* Effect.all(uploads, { concurrency: "unbounded" });

  // 3. Run idempotent official T3 Code bootstrap inside the Sprite.
  const t3Version = yield* runCheckedExec({
    step: "bootstrap-t3code",
    spriteName: sprite.name,
    cmd: ["bash", REMOTE_SETUP_PATH],
    env: [
      `DISPLAY_NAME=${req.displayName}`,
      `PUBLIC_URL=${publicUrl}`,
      `GIT_USER_NAME=${req.displayName}`,
      `GIT_USER_EMAIL=${req.userEmail}`,
      `SKILLS_REPO=${req.skillsRepo ?? ""}`,
      `INSTALL_EXECUTOR=${req.installExecutor ? "1" : "0"}`,
      `T3_PORT=${T3_SERVICE_PORT}`,
    ],
  });

  // 4. Register official `t3 serve` as a Fly Sprite HTTP service on port 3773.
  yield* installT3SpriteService(sprite.name);

  // 5. Wait for T3 Code to answer its local health endpoint.
  yield* runCheckedExec({
    step: "wait-for-t3-health",
    spriteName: sprite.name,
    cmd: [
      "bash",
      "-lc",
      `for _ in $(seq 1 150); do curl -fsS http://127.0.0.1:${T3_SERVICE_PORT}${T3_HEALTH_PATH} >/dev/null && exit 0; sleep 0.2; done; exit 1`,
    ],
  });

  // 6. Snapshot a clean 300ms baseline checkpoint so the user can always roll back.
  const checkpoint = yield* sprites.createCheckpoint({
    name: sprite.name,
    comment: `baseline (${t3Version || "t3"})`,
  });

  // 7. Register the <handle>.turbostart.dev route in Cloudflare KV (and D1 when org-backed).
  if (req.registerInOrg) {
    yield* router.registerOrgInstance({
      orgSlug,
      handle,
      displayName: req.displayName,
      ownerEmail: req.userEmail,
      spriteName: sprite.name,
      spriteUrl: sprite.url,
      machineTier,
      lastCheckpointId: checkpoint.id,
      t3Version,
      bypassBilling: req.bypassBilling,
    });
  } else {
    yield* router.upsertRoute({
      handle,
      orgSlug,
      spriteName: sprite.name,
      spriteUrl: sprite.url,
      status: "active",
    });
  }

  // 8. Mint pairing link for the official T3 Code iOS/Android/Desktop app.
  const pairing = yield* createPairing({
    handle,
    baseDomain,
    ttl: req.pairingTtl,
    label: "turbostart onboarding",
    userEmail: req.requestT3Connect ? req.userEmail : undefined,
  });

  yield* router
    .recordHealthEvent(handle, {
      eventType: "provision",
      statusCode: 200,
      latencyMs: Date.now() - startedAt,
      detail: `tier=${machineTier} checkpoint=${checkpoint.id}`,
    })
    .pipe(Effect.ignore);

  return {
    handle,
    orgSlug,
    spriteName: sprite.name,
    spriteUrl: sprite.url,
    publicUrl,
    baselineCheckpointId: checkpoint.id,
    t3Version,
    pairing: pairing.pairing,
    t3Connect: pairing.t3Connect,
    apps: OFFICIAL_MOBILE_APPS,
  } satisfies ProvisionResult;
});

/** Mint a fresh pairing QR link (and optional `t3 connect` code) for an existing instance. */
export const createPairing = Effect.fn("Provisioner.createPairing")(function* (input: {
  readonly handle: string;
  readonly baseDomain?: string;
  readonly ttl?: string;
  readonly label?: string;
  readonly userEmail?: string;
}) {
  const handle = yield* resolveValidHandle(input.handle);
  const spriteName = spriteNameForHandle(handle);
  const publicUrl = `https://${handle}.${input.baseDomain ?? "turbostart.dev"}`;
  const ttl = input.ttl ?? "30m";
  const label = input.label ?? "turbostart device pairing";

  const pairingExec = runCheckedExec({
    step: "mint-pairing-token",
    spriteName,
    cmd: [
      "bash",
      "-lc",
      `export PATH="$HOME/.local/bin:$PATH"; t3 auth pairing create --base-url ${shellQuote(publicUrl)} --ttl ${shellQuote(ttl)} --label ${shellQuote(label)} --json`,
    ],
  });

  const [pairingStdout, connectStdout] = yield* Effect.all(
    [
      pairingExec,
      input.userEmail
        ? runCheckedExec({
            step: "request-t3-connect",
            spriteName,
            cmd: [
              "bash",
              "-lc",
              `export PATH="$HOME/.local/bin:$PATH"; t3 connect --for ${shellQuote(input.userEmail)} --json`,
            ],
          })
        : Effect.succeed(undefined),
    ],
    { concurrency: "unbounded" },
  );
  const credential = yield* parsePairingJson(pairingStdout);
  const pairUrl = credential.pairUrl ?? buildDirectPairUrl(publicUrl, credential.credential);
  const t3Connect: T3ConnectRequestResult | undefined =
    connectStdout !== undefined ? yield* parseConnectRequestJson(connectStdout) : undefined;

  return {
    handle,
    spriteName,
    publicUrl,
    pairing: {
      pairUrl,
      mobileAppLink: T3_ADD_ENVIRONMENT_URL,
      expiresAt: credential.expiresAt,
      credentialId: credential.id,
    },
    t3Connect,
    apps: OFFICIAL_MOBILE_APPS,
  };
});

/** Check Sprite status and probe T3 Code's `/.well-known/t3/environment` health endpoint. */
export const healthCheck = Effect.fn("Provisioner.healthCheck")(function* (rawHandle: string) {
  const startedAt = Date.now();
  const handle = yield* resolveValidHandle(rawHandle);
  const spriteName = spriteNameForHandle(handle);
  const sprites = yield* SpritesClient;
  const router = yield* RouterClient;

  const sprite = yield* sprites.getSprite(spriteName);
  if (!sprite) {
    return {
      handle,
      spriteName,
      spriteStatus: "missing",
      t3Healthy: false,
      latencyMs: Date.now() - startedAt,
      detail: "Sprite not found on Fly.io",
    } satisfies HealthReport;
  }

  const probe = yield* sprites.exec({
    name: sprite.name,
    cmd: ["bash", "-lc", `curl -fsS http://127.0.0.1:${T3_SERVICE_PORT}${T3_HEALTH_PATH}`],
  });
  const latencyMs = Date.now() - startedAt;
  const t3Healthy = probe.exitCode === 0;

  yield* router
    .recordHealthEvent(handle, {
      eventType: "health_check",
      statusCode: t3Healthy ? 200 : 503,
      latencyMs,
      detail: `sprite=${sprite.status}`,
    })
    .pipe(Effect.ignore);

  return {
    handle,
    spriteName: sprite.name,
    spriteStatus: sprite.status,
    t3Healthy,
    latencyMs,
    detail: t3Healthy ? undefined : probe.stderr || "T3 Code did not answer health probe",
  } satisfies HealthReport;
});

/** Self-service recovery: restart the `t3code` process inside the Sprite and re-verify health. */
export const restartT3 = Effect.fn("Provisioner.restartT3")(function* (rawHandle: string) {
  const startedAt = Date.now();
  const handle = yield* resolveValidHandle(rawHandle);
  const spriteName = spriteNameForHandle(handle);
  const sprites = yield* SpritesClient;
  const router = yield* RouterClient;

  yield* sprites
    .restartService({ name: spriteName, serviceName: T3_SERVICE_NAME })
    .pipe(Effect.catch(() => installT3SpriteService(spriteName)));

  yield* router
    .recordHealthEvent(handle, {
      eventType: "restart",
      statusCode: 200,
      latencyMs: Date.now() - startedAt,
    })
    .pipe(Effect.ignore);

  return yield* healthCheck(handle);
});

/** Self-service update: run the pinned official update inside the Sprite and restart T3 Code. */
export const updateT3 = Effect.fn("Provisioner.updateT3")(function* (rawHandle: string) {
  const startedAt = Date.now();
  const handle = yield* resolveValidHandle(rawHandle);
  const spriteName = spriteNameForHandle(handle);
  const router = yield* RouterClient;

  const output = yield* runCheckedExec({
    step: "update-t3code",
    spriteName,
    cmd: [
      "bash",
      "-lc",
      `export PATH="$HOME/.local/bin:$PATH"; t3 update ${T3_RELEASE} --yes && t3 --version`,
    ],
  });

  const health = yield* restartT3(handle);

  yield* router
    .recordHealthEvent(handle, {
      eventType: "update",
      statusCode: health.t3Healthy ? 200 : 503,
      latencyMs: Date.now() - startedAt,
      detail: output.slice(0, 200),
    })
    .pipe(Effect.ignore);

  return { handle, spriteName, output, health };
});

/** Self-service snapshot: take a 300ms copy-on-write disk checkpoint before risky changes. */
export const createSnapshot = Effect.fn("Provisioner.createSnapshot")(function* (input: {
  readonly handle: string;
  readonly comment?: string;
}) {
  const handle = yield* resolveValidHandle(input.handle);
  const spriteName = spriteNameForHandle(handle);
  const sprites = yield* SpritesClient;
  const router = yield* RouterClient;

  const checkpoint = yield* sprites.createCheckpoint({
    name: spriteName,
    comment: input.comment ?? `manual snapshot ${new Date().toISOString()}`,
  });

  yield* router
    .recordHealthEvent(handle, {
      eventType: "checkpoint",
      statusCode: 200,
      detail: `checkpoint=${checkpoint.id}`,
    })
    .pipe(Effect.ignore);

  return { handle, spriteName, checkpoint };
});

/** List available recovery checkpoints for a customer instance. */
export const listSnapshots = Effect.fn("Provisioner.listSnapshots")(function* (rawHandle: string) {
  const handle = yield* resolveValidHandle(rawHandle);
  const spriteName = spriteNameForHandle(handle);
  const sprites = yield* SpritesClient;
  const checkpoints: ReadonlyArray<SpriteCheckpoint> = yield* sprites.listCheckpoints(spriteName);
  return { handle, spriteName, checkpoints };
});

/**
 * Self-service "unfuck yourself" rollback: rewind the Sprite disk to a known-good
 * checkpoint (e.g. `baseline`), restart T3 Code, and verify health.
 */
export const rollbackSnapshot = Effect.fn("Provisioner.rollbackSnapshot")(function* (input: {
  readonly handle: string;
  readonly checkpointId: string;
}) {
  const startedAt = Date.now();
  const handle = yield* resolveValidHandle(input.handle);
  const spriteName = spriteNameForHandle(handle);
  const sprites = yield* SpritesClient;
  const router = yield* RouterClient;

  yield* sprites.restoreCheckpoint({ name: spriteName, checkpointId: input.checkpointId });
  const health = yield* restartT3(handle);

  yield* router
    .recordHealthEvent(handle, {
      eventType: "rollback",
      statusCode: health.t3Healthy ? 200 : 503,
      latencyMs: Date.now() - startedAt,
      detail: `restored=${input.checkpointId}`,
    })
    .pipe(Effect.ignore);

  return { handle, spriteName, restoredCheckpointId: input.checkpointId, health };
});

/** Remove the edge route and permanently delete the Fly Sprite. */
export const teardownInstance = Effect.fn("Provisioner.teardownInstance")(function* (
  rawHandle: string,
) {
  const handle = yield* resolveValidHandle(rawHandle);
  const spriteName = spriteNameForHandle(handle);
  const sprites = yield* SpritesClient;
  const router = yield* RouterClient;

  yield* Effect.all(
    [router.deleteRoute(handle).pipe(Effect.ignore), sprites.deleteSprite(spriteName)],
    { concurrency: "unbounded" },
  );
  yield* router
    .recordHealthEvent(handle, {
      eventType: "teardown",
      statusCode: 200,
    })
    .pipe(Effect.ignore);

  return { handle, spriteName, deleted: true as const };
});
