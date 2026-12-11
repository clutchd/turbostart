import { Effect, Schema } from "effect";

export class T3OutputParseError extends Schema.TaggedError<T3OutputParseError>()(
  "T3.OutputParseError",
  {
    command: Schema.String,
    detail: Schema.String,
  },
) {}

export const T3PairingCredential = Schema.Struct({
  id: Schema.String,
  credential: Schema.String,
  label: Schema.optionalKey(Schema.String),
  scopes: Schema.Array(Schema.String),
  expiresAt: Schema.String,
  pairUrl: Schema.optionalKey(Schema.String),
});

export interface T3PairingCredential extends Schema.Schema.Type<typeof T3PairingCredential> {}

export const T3ConnectRequestResult = Schema.Struct({
  requestId: Schema.optionalKey(Schema.String),
  status: Schema.String,
  code: Schema.optionalKey(Schema.String),
  for: Schema.optionalKey(Schema.String),
  expiresAt: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
});

export interface T3ConnectRequestResult extends Schema.Schema.Type<typeof T3ConnectRequestResult> {}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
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
    try: () => JSON.parse(raw),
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
    try: () => JSON.parse(raw),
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
