import type { HealthEventInput, MachineTier, TenantRouteRecord } from "@turbostart/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class RouterClientError extends Schema.TaggedError<RouterClientError>()(
  "Router.ClientError",
  {
    operation: Schema.String,
    status: Schema.optional(Schema.Number),
    detail: Schema.String,
  },
) {}

export interface RouterClientService {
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

    const call = <T>(
      operation: string,
      path: string,
      init: RequestInit,
    ): Effect.Effect<T, RouterClientError> =>
      Effect.tryPromise({
        try: async () => {
          const headers = new Headers(init.headers);
          headers.set("authorization", `Bearer ${config.adminToken}`);
          headers.set("content-type", "application/json");
          const response = await fetch(`${baseUrl}${path}`, {
            ...init,
            headers,
          });
          const text = await response.text();
          if (!response.ok) {
            throw { status: response.status, detail: text || response.statusText };
          }
          return (text ? JSON.parse(text) : undefined) as T;
        },
        catch: (cause) => {
          if (typeof cause === "object" && cause !== null && "detail" in cause) {
            const err = cause as { status?: number; detail: string };
            return new RouterClientError({
              operation,
              status: err.status,
              detail: err.detail,
            });
          }
          return new RouterClientError({
            operation,
            detail: cause instanceof Error ? cause.message : String(cause),
          });
        },
      });

    return RouterClient.of({
      upsertRoute: ({ handle, orgSlug, spriteName, spriteUrl, status }) =>
        call<{ readonly route: TenantRouteRecord }>(
          "upsertRoute",
          `/api/routes/${encodeURIComponent(handle)}`,
          {
            method: "PUT",
            body: JSON.stringify({ orgSlug, spriteName, spriteUrl, status }),
          },
        ).pipe(Effect.map((res) => res.route)),

      deleteRoute: (handle) =>
        call<unknown>("deleteRoute", `/api/routes/${encodeURIComponent(handle)}`, {
          method: "DELETE",
        }).pipe(Effect.asVoid),

      registerOrgInstance: ({ orgSlug, ...payload }) =>
        call<unknown>("registerOrgInstance", `/api/orgs/${encodeURIComponent(orgSlug)}/instances`, {
          method: "POST",
          body: JSON.stringify(payload),
        }).pipe(Effect.asVoid),

      recordHealthEvent: (handle, event) =>
        call<unknown>("recordHealthEvent", `/api/instances/${encodeURIComponent(handle)}/events`, {
          method: "POST",
          body: JSON.stringify(event),
        }).pipe(Effect.asVoid),
    });
  });

export const RouterClientDryRun: Layer.Layer<RouterClient> = Layer.succeed(
  RouterClient,
  RouterClient.of({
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
