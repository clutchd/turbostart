import { expect, test } from "bun:test";
import { Schema } from "effect";
import { MachineRelay } from "./standby-worker.ts";
import { mockFetch, testKv } from "./test-database.ts";

// Start at the point Cloudflare rehydrates two hibernating clients. One of
// their private WebSocket upgrades hasn't returned when a command arrives.
test("a slow second device cannot delay or reorder the returning client's RPCs", async () => {
  const sprite = "ts-canary-clutchd-test";
  const client = (id: string) =>
    // SAFETY: The relay only reads the saved attachment from these hibernating sockets.
    ({ deserializeAttachment: () => ({ id, sprite }) }) as WebSocket;
  const first = client("first"),
    second = client("other");
  const work: Promise<unknown>[] = [];
  const ctx = {
    acceptWebSocket() {},
    getWebSockets: () => [first, second],
    setWebSocketAutoResponse() {},
    waitUntil(p: Promise<unknown>) {
      work.push(p);
    },
    storage: { setAlarm: async () => {} },
  };
  const { kv, store } = testKv();
  store.set(
    "route:clutchd",
    JSON.stringify({
      handle: "clutchd",
      status: "active",
      spriteName: sprite,
      originSecret: "test",
    }),
  );
  // SAFETY: Resuming a link only uses the route and relay settings. No D1 audit runs until T3 replies.
  const env = {
    ROUTES: kv,
    RELAY_TOKEN: "test",
    RELAY_HOST: "idle--" + sprite + "--default--test.sprites.app",
    TENANT_HOST: "test.invalid",
  } as ConstructorParameters<typeof MachineRelay>[1];
  const send: string[] = [];
  let unblock!: () => void;
  const stalled = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const fetch = globalThis.fetch;
  const pair = Object.getOwnPropertyDescriptor(globalThis, "WebSocketRequestResponsePair");
  Object.defineProperty(globalThis, "WebSocketRequestResponsePair", {
    configurable: true,
    value: class {},
  });
  const attempts: string[] = [];
  try {
    globalThis.fetch = mockFetch(
      async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const id = new Headers(init?.headers).get("x-turbostart-link")!;
        attempts.push(id);
        if (id === "other") await stalled;
        const webSocket = {
          accept() {},
          addEventListener() {},
          send(raw: string) {
            send.push(id + ":" + raw);
          },
        };
        return Object.assign(new Response(), { webSocket });
      },
    );
    const relay = new MachineRelay(ctx, env);
    const RpcRequest = Schema.TaggedStruct("Request", {
      id: Schema.String,
      tag: Schema.String,
      payload: Schema.Struct({}),
    });
    const rpc = (id: string) =>
      JSON.stringify(RpcRequest.make({ id, tag: "server.getConfig", payload: {} }));
    const messages = [
      relay.webSocketMessage(first, rpc("1")),
      relay.webSocketMessage(first, rpc("2")),
    ];
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(attempts.sort()).toEqual(["first", "other"]);
    expect(send).toEqual(["first:0" + rpc("1"), "first:0" + rpc("2")]);
    unblock();
    await Promise.all([...messages, ...work]);
    expect(send.length).toBe(2);
  } finally {
    unblock();
    globalThis.fetch = fetch;
    if (pair) Object.defineProperty(globalThis, "WebSocketRequestResponsePair", pair);
    else Reflect.deleteProperty(globalThis, "WebSocketRequestResponsePair");
  }
});
