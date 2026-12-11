import { CredentialsFromEnv } from "@distilled.cloud/fly-io";
import * as sprites from "@distilled.cloud/fly-io/sprites";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

export class SpritesApiError extends Schema.TaggedError<SpritesApiError>()("Sprites.ApiError", {
  operation: Schema.String,
  spriteName: Schema.String,
  detail: Schema.String,
}) {}

export interface SpriteInfo {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly status: "cold" | "warm" | "running";
  readonly labels: ReadonlyArray<string>;
}

export interface SpriteExecOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface SpriteCheckpoint {
  readonly id: string;
  readonly comment?: string;
  readonly createTime?: string;
}

export interface SpritesClientService {
  readonly ensureSprite: (input: {
    readonly name: string;
    readonly labels: ReadonlyArray<string>;
  }) => Effect.Effect<SpriteInfo, SpritesApiError>;
  readonly getSprite: (name: string) => Effect.Effect<SpriteInfo | undefined, SpritesApiError>;
  readonly deleteSprite: (name: string) => Effect.Effect<void, SpritesApiError>;
  readonly writeFile: (input: {
    readonly name: string;
    readonly path: string;
    readonly content: string;
    readonly mode?: string;
  }) => Effect.Effect<void, SpritesApiError>;
  readonly exec: (input: {
    readonly name: string;
    readonly cmd: ReadonlyArray<string>;
    readonly env?: ReadonlyArray<string>;
    readonly dir?: string;
  }) => Effect.Effect<SpriteExecOutput, SpritesApiError>;
  readonly putService: (input: {
    readonly name: string;
    readonly serviceName: string;
    readonly cmd: string;
    readonly args: ReadonlyArray<string>;
    readonly dir?: string;
    readonly httpPort: number;
  }) => Effect.Effect<void, SpritesApiError>;
  readonly restartService: (input: {
    readonly name: string;
    readonly serviceName: string;
  }) => Effect.Effect<void, SpritesApiError>;
  readonly createCheckpoint: (input: {
    readonly name: string;
    readonly comment?: string;
  }) => Effect.Effect<SpriteCheckpoint, SpritesApiError>;
  readonly listCheckpoints: (
    name: string,
  ) => Effect.Effect<ReadonlyArray<SpriteCheckpoint>, SpritesApiError>;
  readonly restoreCheckpoint: (input: {
    readonly name: string;
    readonly checkpointId: string;
  }) => Effect.Effect<void, SpritesApiError>;
}

export class SpritesClient extends Context.Service<SpritesClient, SpritesClientService>()(
  "@turbostart/provisioner/SpritesClient",
) {}

const toSpriteInfo = (raw: sprites.SpriteResponse): SpriteInfo => ({
  id: raw.id,
  name: raw.name,
  url: raw.url,
  status: raw.status,
  labels: raw.labels ?? [],
});

const mapSpritesError =
  (operation: string, spriteName: string) =>
  (cause: unknown): SpritesApiError =>
    new SpritesApiError({
      operation,
      spriteName,
      detail: cause instanceof Error ? cause.message : String(cause),
    });

/**
 * Live Fly.io Sprites client backed by `@distilled.cloud/fly-io/sprites`.
 * Reads `FLY_API_TOKEN` from the environment and automatically mints & caches the Sprites bearer.
 */
export const SpritesClientLive: Layer.Layer<SpritesClient> = Layer.sync(SpritesClient, () => {
  const sdkLayer = Layer.mergeAll(CredentialsFromEnv, FetchHttpClient.layer);
  const runSdk = <A, E>(
    operation: string,
    spriteName: string,
    effect: Effect.Effect<A, E, sprites.SpritesOpContext>,
  ): Effect.Effect<A, SpritesApiError> =>
    effect.pipe(Effect.provide(sdkLayer), Effect.mapError(mapSpritesError(operation, spriteName)));

  return SpritesClient.of({
    ensureSprite: ({ name, labels }) =>
      runSdk(
        "ensureSprite",
        name,
        Effect.gen(function* () {
          const existing = yield* sprites
            .getSprite({ name })
            .pipe(Effect.catchTag("NotFound", () => Effect.succeed(undefined)));
          if (existing) {
            return toSpriteInfo(existing);
          }
          const created = yield* sprites.createSprite({
            name,
            url_settings: { auth: "public" },
            labels: [...labels],
          });
          return toSpriteInfo(created);
        }),
      ),

    getSprite: (name) =>
      runSdk(
        "getSprite",
        name,
        sprites.getSprite({ name }).pipe(
          Effect.map((s) => toSpriteInfo(s)),
          Effect.catchTag("NotFound", () => Effect.succeed(undefined)),
        ),
      ),

    deleteSprite: (name) =>
      runSdk(
        "deleteSprite",
        name,
        sprites.deleteSprite({ name }).pipe(
          Effect.asVoid,
          Effect.catchTag("NotFound", () => Effect.void),
        ),
      ),

    writeFile: ({ name, path, content, mode }) =>
      runSdk(
        "writeFile",
        name,
        sprites
          .writeFile({
            name,
            path,
            workingDir: "/",
            mkdir: true,
            mode,
            body: new TextEncoder().encode(content),
          })
          .pipe(Effect.asVoid),
      ),

    exec: ({ name, cmd, env, dir }) =>
      runSdk(
        "exec",
        name,
        sprites
          .execCommand({
            name,
            cmd: [...cmd],
            env: env ? [...env] : undefined,
            dir,
          })
          .pipe(
            Effect.map((res) => ({
              stdout: res.stdout ?? "",
              stderr: res.stderr ?? "",
              exitCode: res.exit_code ?? 0,
            })),
          ),
      ),

    putService: ({ name, serviceName, cmd, args, dir, httpPort }) =>
      runSdk(
        "putService",
        name,
        sprites
          .putService({
            name,
            service_name: serviceName,
            cmd,
            args: [...args],
            dir,
            http_port: httpPort,
          })
          .pipe(Effect.asVoid),
      ),

    restartService: ({ name, serviceName }) =>
      runSdk(
        "restartService",
        name,
        sprites.restartService({ name, service_name: serviceName }).pipe(Effect.asVoid),
      ),

    createCheckpoint: ({ name, comment }) =>
      runSdk(
        "createCheckpoint",
        name,
        Effect.gen(function* () {
          yield* sprites.createCheckpoint({ name, comment });
          const listed = yield* sprites.listCheckpoints({ name });
          const latest = listed.find((item) => item.id !== "Current") ?? listed[0];
          return {
            id: latest?.id ?? "v1",
            comment: latest?.comment ?? comment,
            createTime: latest?.create_time,
          };
        }),
      ),

    listCheckpoints: (name) =>
      runSdk(
        "listCheckpoints",
        name,
        sprites.listCheckpoints({ name }).pipe(
          Effect.map((items) =>
            items.map((item) => ({
              id: item.id,
              comment: item.comment,
              createTime: item.create_time,
            })),
          ),
        ),
      ),

    restoreCheckpoint: ({ name, checkpointId }) =>
      runSdk(
        "restoreCheckpoint",
        name,
        sprites.restoreCheckpoint({ name, checkpoint_id: checkpointId }).pipe(Effect.asVoid),
      ),
  });
});

/** Dry-run Sprites client for local CLI verification and tests without hitting Fly.io. */
export const SpritesClientDryRun: Layer.Layer<SpritesClient> = Layer.sync(SpritesClient, () => {
  const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  return SpritesClient.of({
    ensureSprite: ({ name, labels }) =>
      Effect.succeed({
        id: `dry-${name}`,
        name,
        url: `https://${name}-dryrun.sprites.app`,
        status: "running",
        labels,
      }),
    getSprite: (name) =>
      Effect.succeed({
        id: `dry-${name}`,
        name,
        url: `https://${name}-dryrun.sprites.app`,
        status: "running",
        labels: [],
      }),
    deleteSprite: () => Effect.void,
    writeFile: () => Effect.void,
    exec: ({ cmd }) => {
      const joined = cmd.join(" ");
      if (joined.includes("t3 auth pairing create")) {
        return Effect.succeed({
          stdout: JSON.stringify({
            id: "dry-pair-id",
            credential: "dry-run-pairing-token",
            label: "turbostart onboarding",
            scopes: ["client"],
            expiresAt,
          }),
          stderr: "",
          exitCode: 0,
        });
      }
      if (joined.includes("t3 connect --for")) {
        return Effect.succeed({
          stdout: JSON.stringify({
            requestId: "dry-req-1",
            status: "pending",
            code: "DRY-1234",
            for: "user@example.com",
            expiresAt,
          }),
          stderr: "",
          exitCode: 0,
        });
      }
      if (joined.includes("t3 --version")) {
        return Effect.succeed({ stdout: "t3 0.0.0-dry-run\n", stderr: "", exitCode: 0 });
      }
      return Effect.succeed({ stdout: "ok\n", stderr: "", exitCode: 0 });
    },
    putService: () => Effect.void,
    restartService: () => Effect.void,
    createCheckpoint: ({ comment }) =>
      Effect.succeed({
        id: "v1-dryrun",
        comment,
        createTime: new Date().toISOString(),
      }),
    listCheckpoints: () =>
      Effect.succeed([
        {
          id: "v1-dryrun",
          comment: "baseline",
          createTime: new Date().toISOString(),
        },
      ]),
    restoreCheckpoint: () => Effect.void,
  });
});

export { Stream };
