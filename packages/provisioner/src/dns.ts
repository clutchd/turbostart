import { Context, Effect, Layer, Schema } from "effect";

const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";

export class DnsApiError extends Schema.TaggedError<DnsApiError>()("Dns.ApiError", {
  operation: Schema.String,
  status: Schema.Number,
  detail: Schema.String,
}) {}

export interface DnsClientInterface {
  readonly enabled: boolean;
  readonly upsertExeCname: (input: {
    readonly fqdn: string;
    readonly targetExeHost: string;
  }) => Effect.Effect<{ readonly recordId: string; readonly fqdn: string }, DnsApiError>;
  readonly deleteCname: (fqdn: string) => Effect.Effect<void, DnsApiError>;
}

export class DnsClient extends Context.Service<DnsClient, DnsClientInterface>()(
  "@turbostart/provisioner/DnsClient",
) {}

interface CloudflareRecordList {
  readonly success: boolean;
  readonly result?: readonly { readonly id: string; readonly name: string }[];
  readonly errors?: readonly { readonly message: string }[];
}

interface CloudflareRecordResponse {
  readonly success: boolean;
  readonly result?: { readonly id: string };
  readonly errors?: readonly { readonly message: string }[];
}

/**
 * Cloudflare DNS API client configured specifically for exe.dev custom domains:
 * ALWAYS creates DNS-only (`proxied: false`, grey cloud) CNAME records as required
 * by https://exe.dev/docs/cnames so exe.dev can inspect the Host header & serve TLS.
 */
export function makeCloudflareDnsLayer(config: {
  readonly apiToken: string;
  readonly zoneId: string;
  readonly fetchImpl?: typeof fetch;
}): Layer.Layer<DnsClient> {
  return Layer.sync(DnsClient, () => {
    const fetchImpl = config.fetchImpl ?? fetch;
    const base = `${CLOUDFLARE_API_BASE}/zones/${config.zoneId}/dns_records`;

    const headers = {
      Authorization: `Bearer ${config.apiToken}`,
      "Content-Type": "application/json",
    };

    const findRecordId = Effect.fn("DnsClient.findRecordId")(function* (fqdn: string) {
      const url = `${base}?type=CNAME&name=${encodeURIComponent(fqdn)}`;
      const res = yield* Effect.tryPromise({
        try: () => fetchImpl(url, { method: "GET", headers }),
        catch: (cause) =>
          new DnsApiError({
            operation: "findRecordId",
            status: 0,
            detail: cause instanceof Error ? cause.message : "Network error",
          }),
      });
      const data = (yield* Effect.tryPromise({
        try: () => res.json(),
        catch: (cause) =>
          new DnsApiError({
            operation: "findRecordId",
            status: res.status,
            detail: cause instanceof Error ? cause.message : "Invalid JSON",
          }),
      })) as CloudflareRecordList;

      if (!res.ok || !data.success) {
        return yield* new DnsApiError({
          operation: "findRecordId",
          status: res.status,
          detail: data.errors?.[0]?.message ?? `HTTP ${res.status}`,
        });
      }
      return data.result?.[0]?.id ?? null;
    });

    const upsertExeCname = Effect.fn("DnsClient.upsertExeCname")(function* (input: {
      readonly fqdn: string;
      readonly targetExeHost: string;
    }) {
      const existingId = yield* findRecordId(input.fqdn);
      const url = existingId ? `${base}/${existingId}` : base;
      const method = existingId ? "PUT" : "POST";

      const res = yield* Effect.tryPromise({
        try: () =>
          fetchImpl(url, {
            method,
            headers,
            body: JSON.stringify({
              type: "CNAME",
              name: input.fqdn,
              content: input.targetExeHost,
              ttl: 60,
              proxied: false,
            }),
          }),
        catch: (cause) =>
          new DnsApiError({
            operation: "upsertExeCname",
            status: 0,
            detail: cause instanceof Error ? cause.message : "Network error",
          }),
      });

      const data = (yield* Effect.tryPromise({
        try: () => res.json(),
        catch: (cause) =>
          new DnsApiError({
            operation: "upsertExeCname",
            status: res.status,
            detail: cause instanceof Error ? cause.message : "Invalid JSON",
          }),
      })) as CloudflareRecordResponse;

      if (!res.ok || !data.success || !data.result?.id) {
        return yield* new DnsApiError({
          operation: "upsertExeCname",
          status: res.status,
          detail: data.errors?.[0]?.message ?? `HTTP ${res.status}`,
        });
      }

      return { recordId: data.result.id, fqdn: input.fqdn };
    });

    const deleteCname = Effect.fn("DnsClient.deleteCname")(function* (fqdn: string) {
      const existingId = yield* findRecordId(fqdn);
      if (!existingId) return;

      const res = yield* Effect.tryPromise({
        try: () => fetchImpl(`${base}/${existingId}`, { method: "DELETE", headers }),
        catch: (cause) =>
          new DnsApiError({
            operation: "deleteCname",
            status: 0,
            detail: cause instanceof Error ? cause.message : "Network error",
          }),
      });
      if (!res.ok) {
        return yield* new DnsApiError({
          operation: "deleteCname",
          status: res.status,
          detail: `Cloudflare DELETE returned HTTP ${res.status}`,
        });
      }
    });

    return DnsClient.of({
      enabled: true,
      upsertExeCname,
      deleteCname,
    });
  });
}

export function makeDnsNoopLayer(sink?: string[]): Layer.Layer<DnsClient> {
  return Layer.sync(DnsClient, () =>
    DnsClient.of({
      enabled: false,
      upsertExeCname: ({ fqdn, targetExeHost }) =>
        Effect.sync(() => {
          sink?.push(`dns upsert CNAME ${fqdn} -> ${targetExeHost} (proxied:false)`);
          return { recordId: "noop", fqdn };
        }),
      deleteCname: (fqdn) =>
        Effect.sync(() => {
          sink?.push(`dns delete CNAME ${fqdn}`);
        }),
    }),
  );
}
