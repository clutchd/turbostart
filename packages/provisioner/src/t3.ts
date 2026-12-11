import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const T3_SERVICE_NAME = "t3code";
export const T3_SERVICE_PORT = 3773;
export const T3_HEALTH_PATH = "/.well-known/t3/environment";

export class T3OutputParseError extends Schema.TaggedError<T3OutputParseError>()(
  "T3.OutputParseError",
  {
    command: Schema.String,
    detail: Schema.String,
  },
) {}

export interface T3PairingCredential {
  readonly id: string;
  readonly credential: string;
  readonly label?: string;
  readonly scopes: ReadonlyArray<string>;
  readonly expiresAt: string;
  readonly pairUrl?: string;
}

export const T3PairingCredential = Schema.Struct({
  id: Schema.String,
  credential: Schema.String,
  label: Schema.optional(Schema.String),
  scopes: Schema.Array(Schema.String),
  expiresAt: Schema.String,
  pairUrl: Schema.optional(Schema.String),
});

export interface T3ConnectRequestResult {
  readonly requestId?: string;
  readonly status: string;
  readonly code?: string;
  readonly for?: string;
  readonly expiresAt?: string;
  readonly message?: string;
}

export const T3ConnectRequestResult = Schema.Struct({
  requestId: Schema.optional(Schema.String),
  status: Schema.String,
  code: Schema.optional(Schema.String),
  for: Schema.optional(Schema.String),
  expiresAt: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
});

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildMobileAppPairLink(pairUrl: string): string {
  return `t3code://pair?${new URLSearchParams([["pairingUrl", pairUrl]]).toString()}`;
}

export function buildDirectPairUrl(baseUrl: string, token: string): string {
  const url = new URL("/pair", baseUrl);
  url.searchParams.delete("token");
  url.hash = new URLSearchParams([["token", token]]).toString();
  return url.toString();
}

export const parsePairingJson = Effect.fn("T3.parsePairingJson")(function* (raw: string) {
  const parsed = yield* Effect.try({
    try: () => JSON.parse(raw) as unknown,
    catch: (cause) =>
      new T3OutputParseError({
        command: "t3 auth pairing create --json",
        detail: cause instanceof Error ? cause.message : "Invalid JSON",
      }),
  });
  return yield* Schema.decodeUnknownEffect(T3PairingCredential)(parsed).pipe(
    Effect.mapError(
      (err) =>
        new T3OutputParseError({
          command: "t3 auth pairing create --json",
          detail: String(err),
        }),
    ),
  );
});

export const parseConnectRequestJson = Effect.fn("T3.parseConnectRequestJson")(function* (
  raw: string,
) {
  const parsed = yield* Effect.try({
    try: () => JSON.parse(raw) as unknown,
    catch: (cause) =>
      new T3OutputParseError({
        command: "t3 connect --for --json",
        detail: cause instanceof Error ? cause.message : "Invalid JSON",
      }),
  });
  return yield* Schema.decodeUnknownEffect(T3ConnectRequestResult)(parsed).pipe(
    Effect.mapError(
      (err) =>
        new T3OutputParseError({
          command: "t3 connect --for --json",
          detail: String(err),
        }),
    ),
  );
});

export const OFFICIAL_MOBILE_APPS = {
  ios: "https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824",
  android: "https://play.google.com/store/apps/details?id=com.t3tools.t3code",
} as const;
