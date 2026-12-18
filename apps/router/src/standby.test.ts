import { test, expect } from "bun:test";
import { Schema } from "effect";
import {
  backgroundReport,
  cacheableReadDomain,
  interactionWindow,
  invalidatedCacheDomain,
  isT3Socket,
  pendingRequest,
  resolveLocationHint,
  rpc,
  standbyEligible,
  subscriptionDomain,
} from "./standby.ts";

const RpcActivityRequest = Schema.TaggedStruct("Request", {
  id: Schema.String,
  tag: Schema.String,
  payload: Schema.Struct({
    visible: Schema.optional(Schema.Boolean),
    focused: Schema.optional(Schema.Boolean),
    recentlyInteracted: Schema.optional(Schema.Boolean),
    clientId: Schema.optional(Schema.String),
    ttlMs: Schema.optional(Schema.Number),
    appState: Schema.optional(Schema.String),
  }),
});

test("standby requires the dedicated private Canary server and a T3 v2 handshake", () => {
  const route = {
    handle: "clutchd",
    orgSlug: "test",
    spriteName: "ts-canary-clutchd-123",
    spriteUrl: "https://example.invalid",
    originSecret: "test",
    updatedAt: "",
    status: "active" as const,
  };
  expect(standbyEligible(route, true)).toBe(true);
  expect(standbyEligible(route, false)).toBe(false);
  for (const patch of [
    { publicDemo: true },
    { status: "suspended" as const },
    { spriteName: "ts-clutchd-123" },
    { handle: "studio" },
    { originSecret: "" },
  ]) {
    expect(standbyEligible({ ...route, ...patch }, true)).toBe(false);
  }
  const check = (path: string) =>
    isT3Socket(
      new Request("https://example.invalid" + path, { headers: { upgrade: "websocket" } }),
    );
  expect(check("/ws?orchestrationProtocol=2&wsTicket=test")).toBe(true);
  expect(check("/ws?wsTicket=test")).toBe(false);
  expect(check("/terminal?orchestrationProtocol=2&wsTicket=test")).toBe(false);
  expect(check("/ws?orchestrationProtocol=2")).toBe(false);
  const browser = (origin: string, cookie = "t3_session_abc=0123456789abcdef") =>
    isT3Socket(
      new Request("https://example.invalid/ws?orchestrationProtocol=2", {
        headers: { upgrade: "websocket", origin, cookie },
      }),
    );
  expect(browser("https://example.invalid")).toBe(true);
  expect(browser("https://other.invalid")).toBe(false);
  expect(browser("https://example.invalid", "CF_Authorization=0123456789abcdef")).toBe(false);
});

test("only explicit hidden activity reports can be renewed while the machine sleeps", () => {
  const payload = {
    visible: false,
    focused: false,
    recentlyInteracted: true,
    clientId: "web",
    appState: "background",
  };
  const input = RpcActivityRequest.make({
    id: "3",
    tag: "server.reportClientActivity",
    payload,
  });
  expect(backgroundReport(rpc(JSON.stringify(input)))).toBe(true);
  for (const patch of [
    { focused: true },
    { visible: true },
    { visible: undefined },
    { appState: "active" },
    { clientId: "" },
  ]) {
    expect(backgroundReport({ ...input, payload: { ...payload, ...patch } })).toBe(false);
  }
  expect(backgroundReport(rpc("bad frame"))).toBe(false);
  expect(backgroundReport(rpc(new ArrayBuffer(1)))).toBe(false);
  expect(backgroundReport({ ...input, tag: "server.updateSettings" })).toBe(false);
  expect(pendingRequest({ ...input, tag: "server.updateSettings" })).toBe(true);
  expect(pendingRequest({ ...input, tag: "orchestration.subscribeShell" })).toBe(false);
  expect(pendingRequest({ ...input, tag: "subscribeServerConfig" })).toBe(false);
});

test("only an actively used foreground client earns a bounded return window", () => {
  const payload = {
    clientId: "app",
    visible: true,
    focused: true,
    recentlyInteracted: true,
    appState: "active",
    ttlMs: 120_000,
  };
  const message = RpcActivityRequest.make({ id: "2", tag: "server.reportClientActivity", payload });
  expect(interactionWindow(message)).toBe(120_000);
  expect(interactionWindow({ ...message, payload: { ...payload, ttlMs: 30_000 } })).toBe(30_000);
  expect(interactionWindow({ ...message, payload: { ...payload, ttlMs: 86_400_000 } })).toBe(
    120_000,
  );
  for (const patch of [
    { recentlyInteracted: false },
    { focused: false },
    { visible: false },
    { appState: "background" },
    { ttlMs: undefined },
    { ttlMs: -1 },
    { ttlMs: Infinity },
  ]) {
    expect(interactionWindow({ ...message, payload: { ...payload, ...patch } })).toBe(0);
  }
  expect(interactionWindow({ ...message, tag: "server.getConfig" })).toBe(0);
});

test("edge cache classification and DO location hint parsing stay strict", () => {
  const req = (id: string, tag: string) => RpcActivityRequest.make({ id, tag, payload: {} });
  expect(cacheableReadDomain(req("1", "server.getConfig"))).toBe("config");
  expect(cacheableReadDomain(req("2", "orchestration.loadShellSnapshot"))).toBe("shell");
  expect(cacheableReadDomain(req("3", "server.updateSettings"))).toBe(undefined);
  expect(subscriptionDomain(req("4", "subscribeServerConfig"))).toBe("config");
  expect(subscriptionDomain(req("5", "orchestration.subscribeShell"))).toBe("shell");
  expect(invalidatedCacheDomain(req("6", "server.updateSettings"))).toBe("config");
  expect(invalidatedCacheDomain(req("7", "orchestration.dispatchCommand"))).toBe("shell");
  expect(invalidatedCacheDomain(req("8", "server.getConfig"))).toBe(undefined);
  expect(resolveLocationHint(undefined)).toBe("enam");
  expect(resolveLocationHint("WNAM")).toBe("wnam");
  expect(resolveLocationHint("invalid-region")).toBe("enam");
});
