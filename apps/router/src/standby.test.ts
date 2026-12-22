import { test, expect } from "bun:test";
import { sprites2NameForSession } from "@turbostart/core";
import { Schema } from "effect";
import { STANDBY_RELAY_GO } from "./standby-relay-source.ts";
import {
  backgroundReport,
  interactionWindow,
  invalidatesConfigCache,
  isCacheableConfigRead,
  isConfigSubscription,
  isT3Socket,
  isValidRelayHost,
  parseStandbyHost,
  pendingRequest,
  readStandbyRelayHost,
  rpc,
  standbyEligible,
} from "./standby.ts";
import { T3_BUSY_SQL } from "./work-status.ts";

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

test("standby accepts any private server matching its stage and relay hostname, and requires a T3 v2 handshake", () => {
  const prodRelayHost = "idle--ts-josh-72c2bd37--default--turbostart-578.sprites.app";
  const canaryRelayHost = "idle--ts-canary-clutchd-123--default--turbostart-578.sprites.app";
  const prodRoute = {
    handle: "josh",
    orgSlug: "acme",
    spriteName: "ts-josh-72c2bd37",
    spriteUrl: "https://example.invalid",
    originSecret: "test",
    updatedAt: "",
    status: "active" as const,
  };
  const canaryRoute = {
    handle: "clutchd",
    orgSlug: "test",
    spriteName: "ts-canary-clutchd-123",
    spriteUrl: "https://example.invalid",
    originSecret: "test",
    updatedAt: "",
    status: "active" as const,
  };
  expect(standbyEligible(prodRoute, true, prodRelayHost)).toBe(true);
  expect(standbyEligible(prodRoute, false, prodRelayHost)).toBe(false);
  expect(standbyEligible(canaryRoute, false, canaryRelayHost)).toBe(true);
  expect(standbyEligible(canaryRoute, true, canaryRelayHost)).toBe(false);
  for (const patch of [
    { publicDemo: true },
    { status: "suspended" as const },
    { spriteName: "ts-studio" },
    { spriteName: "ts-golden-t3code" },
    { handle: "studio" },
    { originSecret: "" },
  ]) {
    expect(standbyEligible({ ...prodRoute, ...patch }, true, prodRelayHost)).toBe(false);
  }
  for (const badHost of [
    undefined,
    "idle--ts-other-123--default--turbostart-578.sprites.app",
    "http--ts-josh-72c2bd37--default--turbostart-578.sprites.app",
    "idle--ts-josh-72c2bd37--default--evil.example.com",
  ]) {
    expect(standbyEligible(prodRoute, true, badHost)).toBe(false);
  }
  // Enforce RFC 1035 63-octet DNS label limit and verify generated Sprites 2 names stay in budget.
  const overlongSprite = "ts-canary-abcdefghijklmnopqrstuvwxyz12-12345678";
  expect(
    isValidRelayHost(`idle--${overlongSprite}--default--org.sprites.app`, overlongSprite),
  ).toBe(false);
  const budgetedCanary = sprites2NameForSession(
    "abcdefghijklmnopqrstuvwxyz123456",
    "12345678",
    true,
  );
  const budgetedProd = sprites2NameForSession(
    "abcdefghijklmnopqrstuvwxyz123456",
    "12345678",
    false,
  );
  expect(budgetedCanary.length).toBeLessThanOrEqual(30);
  expect(budgetedProd.length).toBeLessThanOrEqual(30);
  expect(
    isValidRelayHost(
      `idle--${budgetedCanary}--default--turbostart-578.sprites.app`,
      budgetedCanary,
    ),
  ).toBe(true);
  expect(
    isValidRelayHost(`idle--${budgetedProd}--default--turbostart-578.sprites.app`, budgetedProd),
  ).toBe(true);
  expect(isValidRelayHost(prodRelayHost, prodRoute.spriteName)).toBe(true);
  expect(isValidRelayHost("idle--ts-other--default--org.sprites.app", prodRoute.spriteName)).toBe(
    false,
  );
  expect(parseStandbyHost("josh.turbostart.dev", "turbostart.dev")).toEqual({
    handle: "josh",
    host: "josh.turbostart.dev",
  });
  expect(parseStandbyHost("clutchd.canary.turbostart.dev", "canary.turbostart.dev")).toEqual({
    handle: "clutchd",
    host: "clutchd.canary.turbostart.dev",
  });
  for (const bad of [
    null,
    "",
    "studio.turbostart.dev",
    "clutchd.canary.turbostart.dev",
    "josh.turbostart.dev:443",
    "-bad.turbostart.dev",
    "a.b.turbostart.dev",
    "josh.other.dev",
  ]) {
    expect(parseStandbyHost(bad, "turbostart.dev")).toBeUndefined();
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

test("embedded Go standby relay source stays byte-for-byte in sync with relay/guest.go and T3_BUSY_SQL", async () => {
  const onDisk = await Bun.file(new URL("../relay/guest.go", import.meta.url)).text();
  expect(STANDBY_RELAY_GO).toBe(onDisk);
  expect(STANDBY_RELAY_GO).toContain(T3_BUSY_SQL);
});

test("readStandbyRelayHost degrades cleanly to direct path on malformed or failing KV reads", async () => {
  const route = {
    handle: "alpha",
    orgSlug: "acme",
    spriteName: "ts-alpha-111",
    spriteUrl: "https://ts-alpha-111.sprites.app",
    originSecret: "origin-secret-0123456789abcdef0123456789abcdef",
    updatedAt: "",
    status: "active" as const,
  };
  const brokenKv = {
    async get() {
      throw new SyntaxError("Unexpected end of JSON input");
    },
  };
  // SAFETY: readStandbyRelayHost only invokes kv.get(key, "json").
  expect(
    await readStandbyRelayHost(brokenKv as Parameters<typeof readStandbyRelayHost>[0], route, true),
  ).toBeUndefined();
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

test("warm server.getConfig cache classification stays strict", () => {
  const req = (id: string, tag: string) => RpcActivityRequest.make({ id, tag, payload: {} });
  expect(isCacheableConfigRead(req("1", "server.getConfig"))).toBe(true);
  expect(isCacheableConfigRead(req("2", "orchestration.loadShellSnapshot"))).toBe(false);
  expect(isCacheableConfigRead(req("3", "server.updateSettings"))).toBe(false);
  expect(isConfigSubscription(req("4", "subscribeServerConfig"))).toBe(true);
  expect(isConfigSubscription(req("5", "orchestration.subscribeShell"))).toBe(false);
  expect(invalidatesConfigCache(req("6", "server.updateSettings"))).toBe(true);
  expect(invalidatesConfigCache(req("7", "provider.update"))).toBe(true);
  expect(invalidatesConfigCache(req("8", "server.getConfig"))).toBe(false);
  expect(invalidatesConfigCache(req("9", "orchestration.dispatchCommand"))).toBe(false);
});
