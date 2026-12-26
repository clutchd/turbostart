import { type HealthEventInput, type MachineTier, TenantRouteRecord } from "@turbostart/core";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const RouteResponseFromJson = Schema.fromJsonString(Schema.Struct({ route: TenantRouteRecord }));

export class RouterClientError extends Schema.TaggedError<RouterClientError>()(
  "Router.ClientError",
  {
    operation: Schema.String,
    status: Schema.optional(Schema.Number),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.status
      ? `Router ${this.operation} failed (${this.status}): ${this.detail}`
      : `Router ${this.operation} failed: ${this.detail}`;
  }
}

export interface RouterClientService {
  readonly getRoute: (
    handle: string,
  ) => Effect.Effect<TenantRouteRecord | undefined, RouterClientError>;
  readonly upsertRoute: (input: {
    readonly handle: string;
    readonly orgSlug: string;
    readonly spriteName: string;
    readonly spriteUrl: string;
    readonly status?: "active" | "suspended";
  }) => Effect.Effect<TenantRouteRecord, RouterClientError>;
  readonly deleteRoute: (handle: string) => Effect.Effect<void, RouterClientError>;
  readonly registerOrgInstance: (input: {
    readonly orgSlug: string;
    readonly handle: string;
    readonly displayName: string;
    readonly ownerEmail: string;
    readonly spriteName: string;
    readonly spriteUrl: string;
    readonly machineTier: MachineTier;
    readonly lastCheckpointId?: string;
    readonly t3Version?: string;
    readonly bypassBilling?: boolean;
  }) => Effect.Effect<void, RouterClientError>;
  readonly recordHealthEvent: (
    handle: string,
    event: HealthEventInput,
  ) => Effect.Effect<void, RouterClientError>;
}

export class RouterClient extends Context.Service<RouterClient, RouterClientService>()(
  "@turbostart/provisioner/RouterClient",
) {}

export interface RouterClientConfig {
  readonly apiUrl: string;
  readonly adminToken: string;
}

export const makeRouterClientLive = (config: RouterClientConfig): Layer.Layer<RouterClient> =>
  Layer.sync(RouterClient, () => {
    const baseUrl = config.apiUrl.replace(/\/+$/g, "");

    const requestResponse = (
      operation: string,
      path: string,
      init: RequestInit,
    ): Effect.Effect<{ readonly response: Response; readonly text: string }, RouterClientError> =>
      Effect.tryPromise({
        try: async () => {
          const headers = new Headers(init.headers);
          headers.set("authorization", `Bearer ${config.adminToken}`);
          if (init.body !== undefined) {
            headers.set("content-type", "application/json");
          }
          const response = await fetch(`${baseUrl}${path}`, {
            ...init,
            headers,
          });
          const text = await response.text();
          return { response, text };
        },
        catch: (cause) =>
          new RouterClientError({
            operation,
            detail: cause instanceof Error ? cause.message : String(cause),
          }),
      });

    const requestText = (
      operation: string,
      path: string,
      init: RequestInit,
    ): Effect.Effect<string, RouterClientError> =>
      Effect.gen(function* () {
        const { response, text } = yield* requestResponse(operation, path, init);
        if (!response.ok) {
          return yield* new RouterClientError({
            operation,
            status: response.status,
            detail: text || response.statusText,
          });
        }
        return text;
      });

    return RouterClient.of({
      getRoute: (handle) =>
        Effect.gen(function* () {
          const { response, text } = yield* requestResponse(
            "getRoute",
            `/api/routes/${encodeURIComponent(handle)}`,
            { method: "GET" },
          );
          if (response.status === 404) {
            return undefined;
          }
          if (!response.ok) {
            return yield* new RouterClientError({
              operation: "getRoute",
              status: response.status,
              detail: text || response.statusText,
            });
          }
          const decoded = yield* Schema.decodeUnknownEffect(RouteResponseFromJson)(text).pipe(
            Effect.mapError(
              (err) => new RouterClientError({ operation: "getRoute", detail: String(err) }),
            ),
          );
          return decoded.route;
        }),

      upsertRoute: ({ handle, orgSlug, spriteName, spriteUrl, status }) =>
        requestText("upsertRoute", `/api/routes/${encodeURIComponent(handle)}`, {
          method: "PUT",
          body: JSON.stringify({ orgSlug, spriteName, spriteUrl, status }),
        }).pipe(
          Effect.flatMap((text) =>
            Schema.decodeUnknownEffect(RouteResponseFromJson)(text).pipe(
              Effect.mapError(
                (err) => new RouterClientError({ operation: "upsertRoute", detail: String(err) }),
              ),
            ),
          ),
          Effect.map((res) => res.route),
        ),

      deleteRoute: (handle) =>
        requestText("deleteRoute", `/api/routes/${encodeURIComponent(handle)}`, {
          method: "DELETE",
        }).pipe(Effect.asVoid),

      registerOrgInstance: ({ orgSlug, ...payload }) =>
        requestText("registerOrgInstance", `/api/orgs/${encodeURIComponent(orgSlug)}/instances`, {
          method: "POST",
          body: JSON.stringify(payload),
        }).pipe(Effect.asVoid),

      recordHealthEvent: (handle, event) =>
        requestText("recordHealthEvent", `/api/instances/${encodeURIComponent(handle)}/events`, {
          method: "POST",
          body: JSON.stringify(event),
        }).pipe(Effect.asVoid),
    });
  });

export const RouterClientDryRun: Layer.Layer<RouterClient> = Layer.succeed(
  RouterClient,
  RouterClient.of({
    getRoute: () => Effect.succeed(undefined),
    upsertRoute: ({ handle, orgSlug, spriteName, spriteUrl, status }) =>
      Effect.succeed({
        handle,
        orgSlug,
        spriteName,
        spriteUrl,
        status: status ?? "active",
        updatedAt: new Date().toISOString(),
      }),
    deleteRoute: () => Effect.void,
    registerOrgInstance: () => Effect.void,
    recordHealthEvent: () => Effect.void,
  }),
);

export const RouterClientLive: Layer.Layer<RouterClient, RouterClientError> = Layer.unwrap(
  Effect.gen(function* () {
    const apiUrl = Option.getOrUndefined(
      yield* Config.option(Config.String("TURBOSTART_API_URL")).pipe(Effect.orDie),
    )?.trim();
    const adminToken = Option.getOrUndefined(
      yield* Config.option(Config.String("ROUTER_ADMIN_TOKEN")).pipe(Effect.orDie),
    )?.trim();
    if (!apiUrl || !adminToken) {
      return yield* new RouterClientError({
        operation: "config",
        detail:
          "Missing TURBOSTART_API_URL or ROUTER_ADMIN_TOKEN. Set both for live router calls or pass --dry-run.",
      });
    }
    return makeRouterClientLive({ apiUrl, adminToken });
  }),
);
