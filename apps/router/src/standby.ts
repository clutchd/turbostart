import type { KVNamespace } from "@cloudflare/workers-types";
import { StandbyRelayRecord, standbyKeyForSprite, type TenantRouteRecord } from "@turbostart/core";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { SESSION_COOKIE_PATTERN, isPublicDemoHandle } from "./routing.ts";

const RELAY_HOST_PATTERN = /^idle--[a-z0-9-]+--default--[a-z0-9-]+\.sprites\.app$/;
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const STANDBY_HANDLE_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isValidRelayHost(
  relayHost: string | undefined,
  spriteName: string,
): relayHost is string {
  if (
    !Predicate.isString(relayHost) ||
    relayHost.length > 253 ||
    !RELAY_HOST_PATTERN.test(relayHost) ||
    !relayHost.startsWith(`idle--${spriteName}--default--`)
  ) {
    return false;
  }
  return relayHost.split(".").every((label) => DNS_LABEL_PATTERN.test(label));
}

export function parseStandbyHost(
  rawHost: string | null,
  tenantDomain: string,
): { readonly handle: string; readonly host: string } | undefined {
  if (!rawHost) return undefined;
  const host = rawHost.trim().toLowerCase();
  const domain = tenantDomain.trim().toLowerCase();
  const suffix = `.${domain}`;
  if (!domain || !host.endsWith(suffix)) return undefined;
  const handle = host.slice(0, -suffix.length);
  if (!STANDBY_HANDLE_PATTERN.test(handle) || isPublicDemoHandle(handle)) {
    return undefined;
  }
  return { handle, host };
}

export function standbyRouteEligible(route: TenantRouteRecord, production: boolean) {
  const name = route.spriteName;
  return (
    route.status === "active" &&
    Boolean(route.originSecret) &&
    !route.publicDemo &&
    !isPublicDemoHandle(route.handle) &&
    name.startsWith("ts-") &&
    name !== "ts-studio" &&
    !name.startsWith("ts-golden-") &&
    name.startsWith("ts-canary-") !== production
  );
}

export function standbyEligible(route: TenantRouteRecord, production: boolean, relayHost?: string) {
  return standbyRouteEligible(route, production) && isValidRelayHost(relayHost, route.spriteName);
}

export async function readStandbyRelayHost(
  kv: Pick<KVNamespace, "get">,
  route: TenantRouteRecord,
  production: boolean,
): Promise<string | undefined> {
  if (!standbyRouteEligible(route, production)) return undefined;
  let raw: unknown;
  try {
    raw = await kv.get(standbyKeyForSprite(route.spriteName), "json");
  } catch {
    return undefined;
  }
  const decoded = Schema.decodeUnknownOption(StandbyRelayRecord)(raw);
  if (Option.isNone(decoded) || decoded.value.spriteName !== route.spriteName) {
    return undefined;
  }
  return isValidRelayHost(decoded.value.relayHost, route.spriteName)
    ? decoded.value.relayHost
    : undefined;
}

export function isT3Socket(request: Request) {
  const url = new URL(request.url);
  return (
    request.method === "GET" &&
    request.headers.get("upgrade")?.toLowerCase() === "websocket" &&
    url.pathname === "/ws" &&
    url.searchParams.get("orchestrationProtocol") === "2" &&
    (!!url.searchParams.get("wsTicket") ||
      (request.headers.get("origin") === url.origin &&
        SESSION_COOKIE_PATTERN.test(request.headers.get("cookie") ?? "")))
  );
}

export const ping = '{"_tag":"Ping"}';
export const pong = '{"_tag":"Pong"}';
export const graceMs = 15_000;

interface Message {
  _tag?: string;
  tag?: string;
  id?: string;
  requestId?: string;
  payload?: {
    visible?: boolean;
    focused?: boolean;
    appState?: string;
    clientId?: string;
    recentlyInteracted?: boolean;
    ttlMs?: number;
  };
}

export function rpc(data: string | ArrayBuffer): Message {
  if (Predicate.isString(data)) {
    try {
      return JSON.parse(data) ?? {};
    } catch {
      return {};
    }
  }
  return {};
}

const RpcRequestFrame = Schema.TaggedStruct("Request", {
  id: Schema.String,
  tag: Schema.optionalKey(Schema.String),
});

const RpcClientActivityRequest = Schema.TaggedStruct("Request", {
  id: Schema.String,
  tag: Schema.Literal("server.reportClientActivity"),
  payload: Schema.Struct({
    visible: Schema.Literal(false),
    focused: Schema.Literal(false),
    clientId: Schema.NonEmptyString,
    appState: Schema.optional(Schema.Unknown),
  }),
});

export const isClientActivityReport = Schema.is(
  Schema.TaggedStruct("Request", {
    tag: Schema.Literal("server.reportClientActivity"),
  }),
);

export const RpcResponseFrame = Schema.Union([
  Schema.TaggedStruct("Exit", { requestId: Schema.NonEmptyString }),
  Schema.TaggedStruct("Chunk", { requestId: Schema.NonEmptyString }),
]);

// Only an explicit background report can put a client to sleep. A missing
// report (including an older client) and an unfocused visible window stay live.
export function backgroundReport(message: Message) {
  const decoded = Schema.decodeUnknownOption(RpcClientActivityRequest)(message);
  return Option.isSome(decoded) && decoded.value.payload.appState !== "active";
}

const RpcRecentInteraction = Schema.TaggedStruct("Request", {
  id: Schema.String,
  tag: Schema.Literal("server.reportClientActivity"),
  payload: Schema.Struct({
    clientId: Schema.NonEmptyString,
    visible: Schema.Literal(true),
    focused: Schema.Literal(true),
    recentlyInteracted: Schema.Literal(true),
    appState: Schema.optional(Schema.String),
    ttlMs: Schema.Int,
  }),
});

// Only a recently used foreground client can extend the window.
export function interactionWindow(message: Message) {
  const decoded = Schema.decodeUnknownOption(RpcRecentInteraction)(message);
  if (Option.isNone(decoded)) return 0;
  const { appState, ttlMs } = decoded.value.payload;
  if (appState === "background" || appState === "inactive") return 0;
  return Math.max(0, Math.min(ttlMs, 120_000));
}

// Some T3 subscriptions wait indefinitely for the next event. Keeping the
// local socket open preserves them without counting them as unfinished edits.
export function pendingRequest(message: Message) {
  const decoded = Schema.decodeUnknownOption(RpcRequestFrame)(message);
  return Option.isSome(decoded) && !/(?:^|\.)subscribe(?:[A-Z]|$)/.test(decoded.value.tag ?? "");
}

export function isCacheableConfigRead(message: Message): boolean {
  const decoded = Schema.decodeUnknownOption(RpcRequestFrame)(message);
  return (
    Option.isSome(decoded) && Boolean(decoded.value.id) && decoded.value.tag === "server.getConfig"
  );
}

export function isConfigSubscription(message: Message): boolean {
  const decoded = Schema.decodeUnknownOption(RpcRequestFrame)(message);
  return (
    Option.isSome(decoded) &&
    Boolean(decoded.value.id) &&
    decoded.value.tag === "subscribeServerConfig"
  );
}

// Conservative invalidation: any non-read server.*, project.*, or provider.* request clears cached config.
const READ_ONLY_SERVER_TAGS = new Set([
  "server.getConfig",
  "server.getSettings",
  "server.reportClientActivity",
  "server.probe",
  "server.getHostResources",
  "server.getUsageSummary",
  "server.getDatabaseStorage",
  "server.getProcessDiagnostics",
  "server.getResourceTelemetryHistory",
  "server.getTraceDiagnostics",
  "server.getNpmRelease",
  "server.getProviderRuntimeModeLimits",
]);

export function invalidatesConfigCache(message: Message): boolean {
  const decoded = Schema.decodeUnknownOption(RpcRequestFrame)(message);
  if (Option.isNone(decoded) || !decoded.value.tag) return false;
  const tag = decoded.value.tag;
  if (tag.startsWith("server.") && !READ_ONLY_SERVER_TAGS.has(tag)) return true;
  return tag.startsWith("project.") || tag.startsWith("provider.");
}

export interface StandbyService {
  fetch(request: Request): Promise<Response>;
}

export async function notifyStandby(standby: StandbyService, host: string) {
  await standby
    .fetch(
      new Request("https://standby.internal/wake", {
        method: "POST",
        headers: { "x-turbostart-host": host },
      }),
    )
    .catch(() => undefined);
}
