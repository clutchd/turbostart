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

const T3PairingCredentialFromJson = Schema.fromJsonString(T3PairingCredential);
const T3ConnectRequestResultFromJson = Schema.fromJsonString(T3ConnectRequestResult);

export const parsePairingJson = Effect.fn("T3.parsePairingJson")(function* (raw: string) {
  return yield* Schema.decodeUnknownEffect(T3PairingCredentialFromJson)(raw).pipe(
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
  return yield* Schema.decodeUnknownEffect(T3ConnectRequestResultFromJson)(raw).pipe(
    Effect.mapError(
      (err) =>
        new T3OutputParseError({
          command: "t3 connect --for --json",
          detail: String(err),
        }),
    ),
  );
});
