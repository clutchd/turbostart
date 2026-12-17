import type { TenantRouteRecord } from "@turbostart/core";
import { SESSION_COOKIE_PATTERN } from "./routing.ts";

export function standbyEligible(route: TenantRouteRecord, canary: boolean) {
  return (
    canary &&
    route.status === "active" &&
    !!route.originSecret &&
    !route.publicDemo &&
    route.handle === "clutchd" &&
    /^ts-canary-clutchd-[a-z0-9]+$/.test(route.spriteName)
  );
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
  payload?: { visible?: boolean; focused?: boolean; appState?: string; clientId?: string };
}

export function rpc(data: string | ArrayBuffer): Message {
  if (typeof data === "string") {
    try {
      return JSON.parse(data) ?? {};
    } catch {
      return {};
    }
  }
  return {};
}

// Only an explicit background report can put a client to sleep. A missing
// report (including an older client) and an unfocused visible window stay live.
export function backgroundReport(message: Message) {
  const p = message.payload;
  return (
    message._tag === "Request" &&
    message.tag === "server.reportClientActivity" &&
    typeof message.id === "string" &&
    typeof p?.clientId === "string" &&
    p.clientId.length > 0 &&
    p.appState !== "active" &&
    p.visible === false &&
    p.focused === false
  );
}

// Some T3 subscriptions wait indefinitely for the next event. Keeping the
// local socket open preserves them without counting them as unfinished edits.
export function pendingRequest(message: Message) {
  return (
    message._tag === "Request" &&
    typeof message.id === "string" &&
    !/(?:^|\.)subscribe(?:[A-Z]|$)/.test(message.tag ?? "")
  );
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
