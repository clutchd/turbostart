import { expect, test } from "bun:test";
import { Predicate, Schema } from "effect";
import { MachineRelay } from "./standby-worker.ts";
import { mockFetch, testKv } from "./test-database.ts";

const RpcPayload = Schema.Struct({
  clientId: Schema.optional(Schema.String),
  visible: Schema.optional(Schema.Boolean),
  focused: Schema.optional(Schema.Boolean),
  recentlyInteracted: Schema.optional(Schema.Boolean),
  appState: Schema.optional(Schema.String),
  ttlMs: Schema.optional(Schema.Number),
  patch: Schema.optional(Schema.Struct({ environmentName: Schema.String })),
});

const RpcRequest = Schema.TaggedStruct("Request", {
  id: Schema.String,
  tag: Schema.String,
  payload: RpcPayload,
});

function makeRpc(id: string, tag: string, payload: typeof RpcPayload.Type = {}) {
  return JSON.stringify(RpcRequest.make({ id, tag, payload }));
}

interface FakeClientSocket {
  ws: WebSocket;
  sent: Array<string | ArrayBuffer>;
  closed: number[];
}

function makeClientSocket(id: string, sprite: string): FakeClientSocket {
  const sent: Array<string | ArrayBuffer> = [];
  const closed: number[] = [];
  const stub = {
    readyState: 1,
    deserializeAttachment: () => ({ id, sprite }),
    send(data: string | ArrayBuffer) {
      sent.push(data);
    },
    close(code = 1000) {
      stub.readyState = 3;
      closed.push(code);
    },
  };
  // SAFETY: MachineRelay tests only use attachment, send, close, and readyState on client sockets.
  return { ws: stub as WebSocket, sent, closed };
}

interface FakeMuxSocket {
  ws: WebSocket;
  sent: Array<string | ArrayBuffer>;
  closed: number[];
  binaryTypeAtAccept?: string;
  emitMessage(data: string | ArrayBuffer): void;
  emitClose(): void;
}

function makeMuxSocket(
  onAccept?: (sock: FakeMuxSocket) => void,
  onSend?: (raw: string | ArrayBuffer, sock: FakeMuxSocket) => void,
): FakeMuxSocket {
  const listeners = new Map<
    string,
    Array<(event: { data: string | ArrayBuffer | undefined }) => void>
  >();
  const sent: Array<string | ArrayBuffer> = [];
  const closed: number[] = [];
  const stub = {
    readyState: 1,
    binaryType: "blob",
    accept() {
      api.binaryTypeAtAccept = stub.binaryType;
      onAccept?.(api);
    },
    addEventListener(
      type: string,
      fn: (event: { data: string | ArrayBuffer | undefined }) => void,
    ) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    send(raw: string | ArrayBuffer) {
      sent.push(raw);
      onSend?.(raw, api);
    },
    close(code = 1000) {
      stub.readyState = 3;
      closed.push(code);
    },
  };
  const api: FakeMuxSocket = {
    // SAFETY: MachineRelay tests only use accept, binaryType, addEventListener, send, close, and readyState on mux sockets.
    ws: stub as WebSocket,
    sent,
    closed,
    emitMessage(data: string | ArrayBuffer) {
      for (const fn of listeners.get("message") ?? []) fn({ data });
    },
    emitClose() {
      stub.readyState = 3;
      for (const fn of listeners.get("close") ?? []) fn({ data: undefined });
    },
  };
  return api;
}

function makeRelayEnv(sprite: string, clients: FakeClientSocket[]) {
  const work: Promise<unknown>[] = [];
  const storeMap = new Map<
    string,
    Parameters<NonNullable<ConstructorParameters<typeof MachineRelay>[0]["storage"]["put"]>>[1]
  >();
  const ctx: ConstructorParameters<typeof MachineRelay>[0] = {
    acceptWebSocket() {},
    getWebSockets: () => clients.map((c) => c.ws),
    setWebSocketAutoResponse() {},
    waitUntil(p: Promise<unknown>) {
      work.push(p);
    },
    storage: {
      setAlarm: async () => {},
      get: async (k) => storeMap.get(k),
      put: async (k, v) => {
        storeMap.set(k, v);
      },
      delete: async (k) => storeMap.delete(k),
    },
  };
  const { kv, store } = testKv();
  store.set(
    "route:clutchd",
    JSON.stringify({
      handle: "clutchd",
      status: "active",
      spriteName: sprite,
      originSecret: "origin-secret-0123456789abcdef0123456789abcdef",
    }),
  );
  // SAFETY: Relay tests exercise routing/mux/caching without D1 audit writes.
  const env = {
    ROUTES: kv,
    RELAY_TOKEN: "test",
    RELAY_HOST: "idle--" + sprite + "--default--test.sprites.app",
    TENANT_HOST: "clutchd.canary.turbostart.dev",
  } as ConstructorParameters<typeof MachineRelay>[1];
  return { ctx, env, work, storeMap, kvStore: store };
}

function withWsPairStub<T>(fn: () => Promise<T>): Promise<T> {
  const orig = Object.getOwnPropertyDescriptor(globalThis, "WebSocketRequestResponsePair");
  Object.defineProperty(globalThis, "WebSocketRequestResponsePair", {
    configurable: true,
    value: class {},
  });
  return fn().finally(() => {
    if (orig) Object.defineProperty(globalThis, "WebSocketRequestResponsePair", orig);
    else Reflect.deleteProperty(globalThis, "WebSocketRequestResponsePair");
  });
}

test("single multiplexed /mux tunnel reattaches live peers, drops revoked peers, and preserves RPC order", async () => {
  await withWsPairStub(async () => {
    const sprite = "ts-canary-clutchd-test";
    const id1 = "1".repeat(64);
    const id2 = "2".repeat(64);
    const first = makeClientSocket(id1, sprite);
    const revoked = makeClientSocket(id2, sprite);
    const { ctx, env, work } = makeRelayEnv(sprite, [first, revoked]);

    const origFetch = globalThis.fetch;
    let muxDials = 0;
    let lastMux: FakeMuxSocket | undefined;
    try {
      globalThis.fetch = mockFetch(async (input, init) => {
        muxDials++;
        const url = new URL(Predicate.isString(input) ? input : String(input));
        expect(url.pathname).toBe("/mux");
        const live = new Headers(init?.headers).get("x-turbostart-live") ?? "";
        expect(live.split(",").sort()).toEqual([id1, id2]);
        const sock = makeMuxSocket((s) => {
          queueMicrotask(() => {
            s.emitMessage(`C{"t":"attached","ids":["${id1}"],"gone":["${id2}"]}`);
          });
        });
        lastMux = sock;
        return Object.assign(new Response(), { webSocket: sock.ws });
      });

      const relay = new MachineRelay(ctx, env);
      const m1 = makeRpc("1", "server.getConfig");
      const m2 = makeRpc("2", "server.updateSettings", { patch: { environmentName: "fast" } });
      await Promise.all([
        relay.webSocketMessage(first.ws, m1),
        relay.webSocketMessage(first.ws, m2),
      ]);
      await Promise.all(work);

      expect(muxDials).toBe(1);
      expect(revoked.closed.length).toBe(1);
      expect(lastMux?.sent).toEqual([`D${id1}:${m1}`, `D${id1}:${m2}`]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test("duplicate background report during in-flight parking is answered locally without re-waking", async () => {
  await withWsPairStub(async () => {
    const sprite = "ts-canary-clutchd-test";
    const id1 = "a".repeat(64);
    const client = makeClientSocket(id1, sprite);
    const { ctx, env, work } = makeRelayEnv(sprite, [client]);

    const origFetch = globalThis.fetch;
    let muxDials = 0;
    let activeMux: FakeMuxSocket | undefined;
    let finishPark!: () => void;
    try {
      globalThis.fetch = mockFetch(async () => {
        muxDials++;
        const sock = makeMuxSocket(
          (s) => {
            queueMicrotask(() => {
              s.emitMessage(`C{"t":"attached","ids":["${id1}"],"gone":[]}`);
            });
          },
          (raw, s) => {
            if (raw === 'C{"t":"park"}') {
              finishPark = () => s.emitMessage('C{"t":"parked"}');
            }
          },
        );
        activeMux = sock;
        return Object.assign(new Response(), { webSocket: sock.ws });
      });

      const relay = new MachineRelay(ctx, env);
      const fg = makeRpc("1", "server.reportClientActivity", {
        clientId: "phone",
        visible: true,
        focused: true,
        recentlyInteracted: false,
        appState: "active",
      });
      await relay.webSocketMessage(client.ws, fg);
      activeMux!.emitMessage(
        `D${id1}:{"_tag":"Exit","requestId":"1","exit":{"_tag":"Success","value":null}}`,
      );

      const bg1 = makeRpc("2", "server.reportClientActivity", {
        clientId: "phone",
        visible: false,
        focused: false,
        appState: "background",
      });
      await relay.webSocketMessage(client.ws, bg1);
      activeMux!.emitMessage(
        `D${id1}:{"_tag":"Exit","requestId":"2","exit":{"_tag":"Success","value":null}}`,
      );

      const realNow = Date.now;
      Date.now = () => realNow() + 60_000;
      let alarmPromise: Promise<void>;
      try {
        alarmPromise = relay.alarm();
        await Promise.resolve();
        // Send duplicate background report WHILE park is waiting for guest "parked" reply.
        const bgDup = makeRpc("3", "server.reportClientActivity", {
          clientId: "phone",
          visible: false,
          focused: false,
          appState: "background",
        });
        await relay.webSocketMessage(client.ws, bgDup);
        expect(client.sent.at(-1)).toBe(
          '{"_tag":"Exit","requestId":"3","exit":{"_tag":"Success","value":null}}',
        );
        finishPark();
        await alarmPromise;
      } finally {
        Date.now = realNow;
      }

      await Promise.all(work);
      expect(muxDials).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test("warm per-peer config cache isolates peers, invalidates on push, and clears on park so revoked sessions never see stale config", async () => {
  await withWsPairStub(async () => {
    const sprite = "ts-canary-clutchd-test";
    const idA = "a".repeat(64);
    const idB = "b".repeat(64);
    const peerA = makeClientSocket(idA, sprite);
    const peerB = makeClientSocket(idB, sprite);
    const { ctx, env, work } = makeRelayEnv(sprite, [peerA, peerB]);

    const origFetch = globalThis.fetch;
    let muxDials = 0;
    let activeMux: FakeMuxSocket | undefined;
    try {
      globalThis.fetch = mockFetch(async () => {
        muxDials++;
        const dialNum = muxDials;
        const sock = makeMuxSocket(
          (s) => {
            queueMicrotask(() => {
              if (dialNum === 1) {
                s.emitMessage(`C{"t":"attached","ids":["${idA}","${idB}"],"gone":[]}`);
              } else {
                // On reattach after park, simulate peerA revoked ("gone").
                s.emitMessage(`C{"t":"attached","ids":["${idB}"],"gone":["${idA}"]}`);
              }
            });
          },
          (raw, s) => {
            if (raw === 'C{"t":"park"}') {
              queueMicrotask(() => s.emitMessage('C{"t":"parked"}'));
            }
          },
        );
        activeMux = sock;
        return Object.assign(new Response(), { webSocket: sock.ws });
      });

      const relay = new MachineRelay(ctx, env);
      await relay.webSocketMessage(peerA.ws, makeRpc("sub1", "subscribeServerConfig"));
      await relay.webSocketMessage(peerA.ws, makeRpc("cfg1", "server.getConfig"));
      activeMux!.emitMessage(
        `D${idA}:{"_tag":"Exit","requestId":"cfg1","exit":{"_tag":"Success","value":{"version":"0.1.16"}}}`,
      );
      expect(peerA.sent.length).toBe(1);

      // Warm cache hit on peerA while attached.
      const sentCountBefore = activeMux!.sent.length;
      await relay.webSocketMessage(peerA.ws, makeRpc("cfg2", "server.getConfig"));
      expect(activeMux!.sent.length).toBe(sentCountBefore);
      expect(peerA.sent.at(-1)).toBe(
        '{"_tag":"Exit","requestId":"cfg2","exit":{"_tag":"Success","value":{"version":"0.1.16"}}}',
      );

      // Peer isolation: peerB does NOT get peerA's cached config and must hit /mux.
      await relay.webSocketMessage(peerB.ws, makeRpc("cfgB1", "server.getConfig"));
      expect(activeMux!.sent.length).toBe(sentCountBefore + 1);
      expect(activeMux!.sent.at(-1)).toContain(`D${idB}:`);
      activeMux!.emitMessage(
        `D${idB}:{"_tag":"Exit","requestId":"cfgB1","exit":{"_tag":"Success","value":{"version":"0.1.16"}}}`,
      );

      // Push invalidation: a Chunk on peerA's subscribeServerConfig invalidates cached config.
      activeMux!.emitMessage(
        `D${idA}:{"_tag":"Chunk","requestId":"sub1","values":[{"type":"configUpdated"}]}`,
      );
      const sentBeforeInvalidated = activeMux!.sent.length;
      await relay.webSocketMessage(peerA.ws, makeRpc("cfg3", "server.getConfig"));
      expect(activeMux!.sent.length).toBe(sentBeforeInvalidated + 1);
      activeMux!.emitMessage(
        `D${idA}:{"_tag":"Exit","requestId":"cfg3","exit":{"_tag":"Success","value":{"version":"0.1.17"}}}`,
      );

      // Park the tunnel: cached config is cleared so a revoked peerA is closed instead of receiving stale config.
      await relay.webSocketMessage(
        peerA.ws,
        makeRpc("bgA", "server.reportClientActivity", {
          clientId: "desktop",
          visible: false,
          focused: false,
          appState: "background",
        }),
      );
      activeMux!.emitMessage(
        `D${idA}:{"_tag":"Exit","requestId":"bgA","exit":{"_tag":"Success","value":null}}`,
      );
      await relay.webSocketMessage(
        peerB.ws,
        makeRpc("bgB", "server.reportClientActivity", {
          clientId: "mobile",
          visible: false,
          focused: false,
          appState: "background",
        }),
      );
      activeMux!.emitMessage(
        `D${idB}:{"_tag":"Exit","requestId":"bgB","exit":{"_tag":"Success","value":null}}`,
      );
      const realNow = Date.now;
      Date.now = () => realNow() + 60_000;
      try {
        await relay.alarm();
      } finally {
        Date.now = realNow;
      }
      expect(muxDials).toBe(1);

      const sentBeforeWake = peerA.sent.length;
      await relay.webSocketMessage(peerA.ws, makeRpc("cfg4", "server.getConfig"));
      await Promise.all(work);
      expect(muxDials).toBe(2);
      // Revoked peerA must NOT receive a cached response and must be closed with 1012.
      expect(peerA.sent.length).toBe(sentBeforeWake);
      expect(peerA.closed).toContain(1012);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test("mux sets binaryType=arraybuffer before accept and forwards binary frames bidirectionally", async () => {
  await withWsPairStub(async () => {
    const sprite = "ts-canary-clutchd-test";
    const idA = "e".repeat(64);
    const peerA = makeClientSocket(idA, sprite);
    const { ctx, env, work } = makeRelayEnv(sprite, [peerA]);

    const origFetch = globalThis.fetch;
    let activeMux: FakeMuxSocket | undefined;
    try {
      globalThis.fetch = mockFetch(async () => {
        const sock = makeMuxSocket((s) => {
          queueMicrotask(() => {
            s.emitMessage(`C{"t":"attached","ids":["${idA}"],"gone":[]}`);
          });
        });
        activeMux = sock;
        return Object.assign(new Response(), { webSocket: sock.ws });
      });

      const relay = new MachineRelay(ctx, env);
      const clientPayload = new Uint8Array([1, 2, 3, 4]).buffer;
      await relay.webSocketMessage(peerA.ws, clientPayload);
      expect(activeMux!.binaryTypeAtAccept).toBe("arraybuffer");

      const sentToMux = activeMux!.sent.at(-1);
      if (!(sentToMux instanceof ArrayBuffer)) {
        throw new Error("Expected ArrayBuffer forwarded to mux");
      }
      const muxBytes = new Uint8Array(sentToMux);
      expect(new TextDecoder().decode(muxBytes.slice(0, 64))).toBe(idA);
      expect(Array.from(muxBytes.slice(64))).toEqual([1, 2, 3, 4]);

      const guestFrame = new Uint8Array(64 + 3);
      guestFrame.set(new TextEncoder().encode(idA), 0);
      guestFrame.set([9, 8, 7], 64);
      activeMux!.emitMessage(guestFrame.buffer);

      const delivered = peerA.sent.at(-1);
      if (!(delivered instanceof ArrayBuffer)) {
        throw new Error("Expected ArrayBuffer delivered to client");
      }
      expect(Array.from(new Uint8Array(delivered))).toEqual([9, 8, 7]);
      await Promise.all(work);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test("hibernated peer invalidates cache on retained subscription Chunk and never caches stale in-flight reads", async () => {
  await withWsPairStub(async () => {
    const sprite = "ts-canary-clutchd-test";
    const idA = "f".repeat(64);
    const peerA = makeClientSocket(idA, sprite);
    const { ctx, env, work } = makeRelayEnv(sprite, [peerA]);

    const origFetch = globalThis.fetch;
    let activeMux: FakeMuxSocket | undefined;
    try {
      globalThis.fetch = mockFetch(async () => {
        const sock = makeMuxSocket((s) => {
          queueMicrotask(() => {
            s.emitMessage(`C{"t":"attached","ids":["${idA}"],"gone":[]}`);
          });
        });
        activeMux = sock;
        return Object.assign(new Response(), { webSocket: sock.ws });
      });

      // Constructor simulates rehydration after hibernation (peerA.hibernated = true).
      const relay = new MachineRelay(ctx, env);
      // Register a non-config subscription so peerA is active on a new sub too.
      await relay.webSocketMessage(peerA.ws, makeRpc("shell-sub", "orchestration.subscribeShell"));
      await relay.webSocketMessage(peerA.ws, makeRpc("cfg1", "server.getConfig"));
      activeMux!.emitMessage(
        `D${idA}:{"_tag":"Exit","requestId":"cfg1","exit":{"_tag":"Success","value":{"v":1}}}`,
      );

      // Retained pre-hibernation config subscription pushes a Chunk -> must invalidate cache even though sub ID was lost.
      activeMux!.emitMessage(
        `D${idA}:{"_tag":"Chunk","requestId":"pre-hibernation-cfg-sub","values":[{"type":"configUpdated"}]}`,
      );
      const sentBeforeReadB = activeMux!.sent.length;
      await relay.webSocketMessage(peerA.ws, makeRpc("cfg2", "server.getConfig"));
      expect(activeMux!.sent.length).toBe(sentBeforeReadB + 1);

      // While cfg2 is still in flight, another config Chunk arrives -> cfg2's stale Exit must NOT populate cache.
      activeMux!.emitMessage(
        `D${idA}:{"_tag":"Chunk","requestId":"pre-hibernation-cfg-sub","values":[{"type":"configUpdated"}]}`,
      );
      activeMux!.emitMessage(
        `D${idA}:{"_tag":"Exit","requestId":"cfg2","exit":{"_tag":"Success","value":{"v":1}}}`,
      );
      const sentBeforeReadC = activeMux!.sent.length;
      await relay.webSocketMessage(peerA.ws, makeRpc("cfg3", "server.getConfig"));
      expect(activeMux!.sent.length).toBe(sentBeforeReadC + 1);
      await Promise.all(work);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test("closing a recently active peer clears its stale future alarm so the next non-recent peer parks on time", async () => {
  await withWsPairStub(async () => {
    const sprite = "ts-canary-clutchd-test";
    const id1 = "c".repeat(64);
    const id2 = "d".repeat(64);
    const peer1 = makeClientSocket(id1, sprite);
    const peer2 = makeClientSocket(id2, sprite);
    const alarms: number[] = [];
    const { ctx, env, work } = makeRelayEnv(sprite, [peer1, peer2]);
    ctx.storage.setAlarm = async (at) => {
      alarms.push(at instanceof Date ? at.getTime() : at);
    };

    const origFetch = globalThis.fetch;
    let activeMux: FakeMuxSocket | undefined;
    try {
      globalThis.fetch = mockFetch(async () => {
        const sock = makeMuxSocket((s) => {
          queueMicrotask(() => {
            s.emitMessage(`C{"t":"attached","ids":["${id1}","${id2}"],"gone":[]}`);
          });
        });
        activeMux = sock;
        return Object.assign(new Response(), { webSocket: sock.ws });
      });

      const relay = new MachineRelay(ctx, env);
      // peer1 earns a 120s recentUntil window, then hides along with peer2 -> schedules far alarm (~+135s).
      await relay.webSocketMessage(
        peer1.ws,
        makeRpc("1", "server.reportClientActivity", {
          clientId: "desktop",
          visible: true,
          focused: true,
          recentlyInteracted: true,
          appState: "active",
          ttlMs: 120_000,
        }),
      );
      activeMux!.emitMessage(
        `D${id1}:{"_tag":"Exit","requestId":"1","exit":{"_tag":"Success","value":null}}`,
      );
      await relay.webSocketMessage(
        peer1.ws,
        makeRpc("2", "server.reportClientActivity", {
          clientId: "desktop",
          visible: false,
          focused: false,
          appState: "background",
        }),
      );
      await relay.webSocketMessage(
        peer2.ws,
        makeRpc("3", "server.reportClientActivity", {
          clientId: "mobile",
          visible: false,
          focused: false,
          appState: "background",
        }),
      );
      const farAlarm = alarms.at(-1)!;
      // Now peer1 disconnects while peer2 (no recent interaction) stays hidden -> alarm must move earlier!
      relay.webSocketClose(peer1.ws, 1000);
      await Promise.all(work);
      expect(alarms.at(-1)!).toBeLessThan(farAlarm - 60_000);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
