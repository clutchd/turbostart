import { Context, Effect, Layer, Schema } from "effect";

const EXE_EXEC_URL = "https://exe.dev/exec";

export class ExeAuthError extends Schema.TaggedError<ExeAuthError>()("Exe.AuthError", {
  message: Schema.String,
}) {}

export class ExeApiError extends Schema.TaggedError<ExeApiError>()("Exe.ApiError", {
  command: Schema.String,
  status: Schema.Number,
  body: Schema.String,
}) {}

export class ExeRemoteCommandError extends Schema.TaggedError<ExeRemoteCommandError>()(
  "Exe.RemoteCommandError",
  {
    vmName: Schema.String,
    exitCode: Schema.Number,
    stdout: Schema.String,
    stderr: Schema.String,
  },
) {}

export class ExeParseError extends Schema.TaggedError<ExeParseError>()("Exe.ParseError", {
  detail: Schema.String,
}) {}

export type ExeError = ExeAuthError | ExeApiError | ExeRemoteCommandError | ExeParseError;

export interface ExeCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

const NdjsonFrame = Schema.Struct({
  stdout: Schema.optionalKey(Schema.String),
  stderr: Schema.optionalKey(Schema.String),
  exit_code: Schema.optionalKey(Schema.Number),
  error: Schema.optionalKey(Schema.String),
});

/**
 * Parses exe.dev's `Accept: application/x-ndjson` response for `ssh <vm> ...`.
 * Blank lines (30s keepalive heartbeats) are skipped cleanly.
 */
export const parseNdjsonOutput = Effect.fn("Exe.parseNdjsonOutput")(function* (raw: string) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let exitCode: number | undefined;
  let streamError: string | undefined;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;

    const json = yield* Effect.try({
      try: () => JSON.parse(trimmed),
      catch: (cause) =>
        new ExeParseError({
          detail: cause instanceof Error ? cause.message : "Invalid NDJSON line",
        }),
    });

    const frame = yield* Schema.decodeUnknownEffect(NdjsonFrame)(json).pipe(
      Effect.mapError((err) => new ExeParseError({ detail: String(err) })),
    );

    if (frame.stdout !== undefined) {
      stdout.push(Buffer.from(frame.stdout, "base64").toString("utf8"));
    }
    if (frame.stderr !== undefined) {
      stderr.push(Buffer.from(frame.stderr, "base64").toString("utf8"));
    }
    if (frame.exit_code !== undefined) {
      exitCode = frame.exit_code;
    }
    if (frame.error !== undefined) {
      streamError = frame.error;
    }
  }

  if (streamError !== undefined) {
    return yield* new ExeParseError({ detail: `exe.dev stream error: ${streamError}` });
  }
  if (exitCode === undefined) {
    return yield* new ExeParseError({ detail: "exe.dev NDJSON response ended without exit_code." });
  }

  return {
    stdout: stdout.join(""),
    stderr: stderr.join(""),
    exitCode,
  } satisfies ExeCommandResult;
});

/** Safely transports arbitrary multi-line bash scripts across exe.dev's two-layer shell parser. */
export function encodeRemoteBash(vmName: string, script: string): string {
  const b64 = Buffer.from(script, "utf8").toString("base64");
  return `ssh ${vmName} "echo ${b64} | base64 -d | bash -euo pipefail"`;
}

export interface ExeClientInterface {
  readonly mode: "live" | "dry-run";
  readonly execControl: (command: string) => Effect.Effect<string, ExeError>;
  readonly execVmBash: (
    vmName: string,
    script: string,
  ) => Effect.Effect<ExeCommandResult, ExeError>;
}

export class ExeClient extends Context.Service<ExeClient, ExeClientInterface>()(
  "@turbostart/provisioner/ExeClient",
) {}

export function makeExeLiveLayer(config: {
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
}): Layer.Layer<ExeClient> {
  return Layer.sync(ExeClient, () => {
    const fetchImpl = config.fetchImpl ?? fetch;

    const requireToken = Effect.fn("ExeClient.requireToken")(function* () {
      const token = config.token.trim();
      if (token.length === 0) {
        return yield* new ExeAuthError({
          message: "EXE_TOKEN is not set. Generate one via `ssh exe.dev ssh-key generate-api-key`.",
        });
      }
      return token;
    });

    const execControl = Effect.fn("ExeClient.execControl")(function* (command: string) {
      const token = yield* requireToken();
      const response = yield* Effect.tryPromise({
        try: () =>
          fetchImpl(EXE_EXEC_URL, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "text/plain; charset=utf-8",
            },
            body: command,
          }),
        catch: (cause) =>
          new ExeApiError({
            command,
            status: 0,
            body: cause instanceof Error ? cause.message : "Network error",
          }),
      });

      const body = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: (cause) =>
          new ExeApiError({
            command,
            status: response.status,
            body: cause instanceof Error ? cause.message : "Failed to read body",
          }),
      });

      if (response.status === 401 || response.status === 403) {
        return yield* new ExeAuthError({
          message: `exe.dev rejected EXE_TOKEN (${response.status}): ${body.slice(0, 240)}`,
        });
      }
      if (!response.ok) {
        return yield* new ExeApiError({
          command,
          status: response.status,
          body: body.slice(0, 600),
        });
      }

      return body;
    });

    const execVmBash = Effect.fn("ExeClient.execVmBash")(function* (
      vmName: string,
      script: string,
    ) {
      const token = yield* requireToken();
      const bodyCmd = encodeRemoteBash(vmName, script);
      const response = yield* Effect.tryPromise({
        try: () =>
          fetchImpl(EXE_EXEC_URL, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: "application/x-ndjson",
              "Content-Type": "text/plain; charset=utf-8",
            },
            body: bodyCmd,
          }),
        catch: (cause) =>
          new ExeApiError({
            command: `ssh ${vmName} <script>`,
            status: 0,
            body: cause instanceof Error ? cause.message : "Network error",
          }),
      });

      const body = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: (cause) =>
          new ExeApiError({
            command: `ssh ${vmName} <script>`,
            status: response.status,
            body: cause instanceof Error ? cause.message : "Failed to read NDJSON body",
          }),
      });

      if (response.status === 401 || response.status === 403) {
        return yield* new ExeAuthError({
          message: `exe.dev rejected EXE_TOKEN (${response.status}): ${body.slice(0, 240)}`,
        });
      }
      if (!response.ok) {
        return yield* new ExeApiError({
          command: `ssh ${vmName} <script>`,
          status: response.status,
          body: body.slice(0, 600),
        });
      }

      const parsed = yield* parseNdjsonOutput(body);
      if (parsed.exitCode !== 0) {
        return yield* new ExeRemoteCommandError({
          vmName,
          exitCode: parsed.exitCode,
          stdout: parsed.stdout.slice(0, 600),
          stderr: parsed.stderr.slice(0, 1200),
        });
      }
      return parsed;
    });

    return ExeClient.of({
      mode: "live",
      execControl,
      execVmBash,
    });
  });
}

/** Dry-run layer that logs planned exe.dev control commands and returns valid mock outputs. */
export function makeExeDryRunLayer(sink?: string[]): Layer.Layer<ExeClient> {
  return Layer.sync(ExeClient, () =>
    ExeClient.of({
      mode: "dry-run",
      execControl: (command) =>
        Effect.sync(() => {
          sink?.push(command);
          return JSON.stringify({ dryRun: true, command });
        }),
      execVmBash: (vmName, script) =>
        Effect.sync(() => {
          sink?.push(`ssh ${vmName} <bash:${script.length}b>`);
          if (script.includes("t3 auth pairing create")) {
            const baseUrlMatch = script.match(/--base-url '([^']+)'/);
            const baseUrl = baseUrlMatch?.[1] ?? `https://${vmName}.exe.xyz`;
            const token = "dryrun_tok_123456";
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                id: "pair_dryrun_01",
                credential: token,
                label: "Phone",
                scopes: ["orchestration:operate", "terminal:operate"],
                expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
                pairUrl: `${baseUrl.replace(/\/$/, "")}/pair#token=${token}`,
              }),
            };
          }
          if (script.includes("t3 connect --for")) {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                requestId: "req_dryrun_01",
                status: "pending",
                code: "ABCD-EFGH",
                for: "u***@example.com",
                expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
              }),
            };
          }
          return { exitCode: 0, stdout: "0.1.15\n", stderr: "" };
        }),
    }),
  );
}
