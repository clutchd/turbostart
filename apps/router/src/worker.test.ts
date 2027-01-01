import { expect, test } from "bun:test";
import type { KVNamespace } from "@cloudflare/workers-types";
import {
  standbyKeyForSprite,
  type StandbyRelayRecord,
  type TenantRouteRecord,
} from "@turbostart/core";
import * as Effect from "effect/Effect";
import type { StandbyService } from "./standby.ts";
import { canaryHostRedirect, proxyTenantUpstream } from "./worker.ts";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flushMicrotasks = async (turns = 6) => {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
};

const PROD_ROUTE: TenantRouteRecord = {
  handle: "alpha",
  orgSlug: "acme",
  spriteName: "ts-alpha-111",
  spriteUrl: "https://ts-alpha-111.sprites.app",
  originSecret: "origin-secret-0123456789abcdef0123456789abcdef",
  updatedAt: "2026-01-01T00:00:00.000Z",
  status: "active",
};

const VALID_RELAY_RECORD: StandbyRelayRecord = {
  spriteName: PROD_ROUTE.spriteName,
  relayHost: `idle--${PROD_ROUTE.spriteName}--default--turbostart-578.sprites.app`,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const SESSION_COOKIE = "t3_session_abc=0123456789abcdef";

function createHarness(options?: { readonly standbyStatus?: number }) {
  const kvDeferred = deferred<StandbyRelayRecord | null>();
  const kvKeys: string[] = [];
  const kvStub = {
    async get(key: string) {
      kvKeys.push(key);
      return kvDeferred.promise;
    },
  };
  // SAFETY: proxyTenantUpstream only passes kv to readStandbyRelayHost, which only calls kv.get(key, "json").
  const kv = kvStub as Pick<KVNamespace, "get">;

  const standbyRequests: Request[] = [];
  const standby: StandbyService = {
    async fetch(request: Request) {
      standbyRequests.push(request);
      return new Response(null, { status: options?.standbyStatus ?? 204 });
    },
  };

  const upstreamRequests: Request[] = [];
  const upstreamDeferred = deferred<Response>();
  const fetchUpstream = (request: Request) => {
    upstreamRequests.push(request);
    return upstreamDeferred.promise;
  };

  const waitUntilTasks: Promise<void>[] = [];
  const waitUntil = (promise: Promise<void>) => {
    waitUntilTasks.push(promise);
  };

  const run = (request: Request) => {
    const incomingUrl = new URL(request.url);
    const upstreamUrl = new URL(PROD_ROUTE.spriteUrl);
    upstreamUrl.pathname = incomingUrl.pathname;
    upstreamUrl.search = incomingUrl.search;
    const upstreamRequest = new Request(upstreamUrl, request);
    return Effect.runPromise(
      proxyTenantUpstream({
        request,
        incomingUrl,
        upstreamRequest,
        route: PROD_ROUTE,
        production: true,
        kv,
        getStandbyBinding: () => Effect.succeed(standby),
        waitUntil,
        onUpstreamError: (detail) => new Response(detail, { status: 502 }),
        fetchUpstream,
      }),
    );
  };

  return {
    kvDeferred,
    kvKeys,
    standbyRequests,
    upstreamRequests,
    upstreamDeferred,
    waitUntilTasks,
    run,
  };
}

test("non-socket HTTP request starts upstream fetch immediately while KV get is still pending", async () => {
  const harness = createHarness();
  const responsePromise = harness.run(
    new Request("https://alpha.turbostart.dev/api/threads", {
      headers: { cookie: SESSION_COOKIE },
    }),
  );

  await flushMicrotasks();
  expect(harness.kvKeys).toEqual([standbyKeyForSprite(PROD_ROUTE.spriteName)]);
  expect(harness.upstreamRequests).toHaveLength(1);
  expect(harness.standbyRequests).toHaveLength(0);

  harness.upstreamDeferred.resolve(new Response('{"ok":true}', { status: 200 }));
  const response = await responsePromise;
  expect(response.status).toBe(200);
  expect(harness.waitUntilTasks).toHaveLength(1);
  expect(harness.standbyRequests).toHaveLength(0);

  harness.kvDeferred.resolve(VALID_RELAY_RECORD);
  await Promise.all(harness.waitUntilTasks);
  expect(harness.standbyRequests).toHaveLength(1);
  expect(harness.standbyRequests[0]?.url).toBe("https://standby.internal/wake");
  expect(harness.standbyRequests[0]?.headers.get("x-turbostart-host")).toBe("alpha.turbostart.dev");
});

test("WebSocket /ws upgrade waits for KV before invoking standby.fetch and falls back when relay is non-101", async () => {
  const relayHarness = createHarness({ standbyStatus: 101 });
  const wsRequest = new Request(
    "https://alpha.turbostart.dev/ws?orchestrationProtocol=2&wsTicket=ticket-12345678",
    { headers: { upgrade: "websocket" } },
  );
  const relayPromise = relayHarness.run(wsRequest);

  await flushMicrotasks();
  expect(relayHarness.kvKeys).toEqual([standbyKeyForSprite(PROD_ROUTE.spriteName)]);
  expect(relayHarness.standbyRequests).toHaveLength(0);
  expect(relayHarness.upstreamRequests).toHaveLength(0);

  relayHarness.kvDeferred.resolve(VALID_RELAY_RECORD);
  const relayResponse = await relayPromise;
  expect(relayResponse.status).toBe(101);
  expect(relayHarness.standbyRequests).toHaveLength(1);
  expect(relayHarness.upstreamRequests).toHaveLength(0);

  const fallbackHarness = createHarness({ standbyStatus: 503 });
  const fallbackPromise = fallbackHarness.run(wsRequest);
  await flushMicrotasks();
  expect(fallbackHarness.standbyRequests).toHaveLength(0);
  expect(fallbackHarness.upstreamRequests).toHaveLength(0);

  fallbackHarness.kvDeferred.resolve(VALID_RELAY_RECORD);
  await flushMicrotasks();
  expect(fallbackHarness.standbyRequests).toHaveLength(1);
  expect(fallbackHarness.upstreamRequests).toHaveLength(1);

  fallbackHarness.upstreamDeferred.resolve(new Response(null, { status: 101 }));
  expect((await fallbackPromise).status).toBe(101);
});

test("rejected KV read suppresses notifyStandby cleanly with no unhandled rejection", async () => {
  const unhandled: Error[] = [];
  const onUnhandled = (reason: Error) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const okHarness = createHarness();
    const okPromise = okHarness.run(
      new Request("https://alpha.turbostart.dev/api/threads", {
        headers: { cookie: SESSION_COOKIE },
      }),
    );
    await flushMicrotasks();
    expect(okHarness.upstreamRequests).toHaveLength(1);
    okHarness.upstreamDeferred.resolve(new Response("ok", { status: 200 }));
    expect((await okPromise).status).toBe(200);
    okHarness.kvDeferred.reject(new Error("KV unavailable"));
    await Promise.all(okHarness.waitUntilTasks);
    await flushMicrotasks();
    expect(okHarness.standbyRequests).toHaveLength(0);

    // Also verify when an unsuccessful HTTP response leaves no waitUntil consumer.
    const errHarness = createHarness();
    const errPromise = errHarness.run(
      new Request("https://alpha.turbostart.dev/api/threads", {
        headers: { cookie: SESSION_COOKIE },
      }),
    );
    await flushMicrotasks();
    expect(errHarness.upstreamRequests).toHaveLength(1);
    errHarness.upstreamDeferred.resolve(new Response("fail", { status: 500 }));
    expect((await errPromise).status).toBe(500);
    expect(errHarness.waitUntilTasks).toHaveLength(0);
    errHarness.kvDeferred.reject(new Error("KV unavailable"));
    await flushMicrotasks();
    expect(errHarness.standbyRequests).toHaveLength(0);
    expect(unhandled).toHaveLength(0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("unsuccessful ordinary /api/* responses never call notifyStandby", async () => {
  for (const status of [404, 500]) {
    const harness = createHarness();
    const responsePromise = harness.run(
      new Request("https://alpha.turbostart.dev/api/threads", {
        headers: { cookie: SESSION_COOKIE },
      }),
    );
    await flushMicrotasks();
    expect(harness.upstreamRequests).toHaveLength(1);
    harness.upstreamDeferred.resolve(new Response("nope", { status }));
    expect((await responsePromise).status).toBe(status);
    expect(harness.waitUntilTasks).toHaveLength(0);

    harness.kvDeferred.resolve(VALID_RELAY_RECORD);
    await flushMicrotasks();
    expect(harness.standbyRequests).toHaveLength(0);
  }

  const errorHarness = createHarness();
  const errorPromise = errorHarness.run(
    new Request("https://alpha.turbostart.dev/api/threads", {
      headers: { cookie: SESSION_COOKIE },
    }),
  );
  await flushMicrotasks();
  errorHarness.upstreamDeferred.reject(new TypeError("network error"));
  expect((await errorPromise).status).toBe(502);
  expect(errorHarness.waitUntilTasks).toHaveLength(0);
  errorHarness.kvDeferred.resolve(VALID_RELAY_RECORD);
  await flushMicrotasks();
  expect(errorHarness.standbyRequests).toHaveLength(0);
});

test("speculative wake on credentialed / survives a fast HTTP response via waitUntil, and successful /api/auth/session and /api/auth/websocket-ticket preserve both notifications", async () => {
  const rootHarness = createHarness();
  const rootPromise = rootHarness.run(
    new Request("https://alpha.turbostart.dev/", {
      headers: { cookie: SESSION_COOKIE },
    }),
  );
  await flushMicrotasks();
  expect(rootHarness.kvKeys).toHaveLength(1);
  expect(rootHarness.upstreamRequests).toHaveLength(1);
  expect(rootHarness.waitUntilTasks).toHaveLength(1);

  rootHarness.upstreamDeferred.resolve(new Response("<html></html>", { status: 200 }));
  expect((await rootPromise).status).toBe(200);
  expect(rootHarness.standbyRequests).toHaveLength(0);

  rootHarness.kvDeferred.resolve(VALID_RELAY_RECORD);
  await Promise.all(rootHarness.waitUntilTasks);
  expect(rootHarness.standbyRequests).toHaveLength(1);

  for (const path of ["/api/auth/session", "/api/auth/websocket-ticket/rpc"]) {
    const harness = createHarness();
    const responsePromise = harness.run(
      new Request(`https://alpha.turbostart.dev${path}`, {
        method: path.includes("ticket") ? "POST" : "GET",
        headers: { cookie: SESSION_COOKIE },
      }),
    );
    await flushMicrotasks();
    expect(harness.kvKeys).toHaveLength(1);
    expect(harness.upstreamRequests).toHaveLength(1);
    expect(harness.waitUntilTasks).toHaveLength(1);

    harness.upstreamDeferred.resolve(new Response("{}", { status: 200 }));
    expect((await responsePromise).status).toBe(200);
    expect(harness.waitUntilTasks).toHaveLength(2);
    expect(harness.standbyRequests).toHaveLength(0);

    harness.kvDeferred.resolve(VALID_RELAY_RECORD);
    await Promise.all(harness.waitUntilTasks);
    expect(harness.kvKeys).toHaveLength(1);
    expect(harness.standbyRequests).toHaveLength(2);
  }

  // Failed credentialed /api/auth/session keeps only the speculative wake (matching prior behavior).
  const failedSession = createHarness();
  const failedPromise = failedSession.run(
    new Request("https://alpha.turbostart.dev/api/auth/session", {
      headers: { cookie: SESSION_COOKIE },
    }),
  );
  await flushMicrotasks();
  expect(failedSession.upstreamRequests).toHaveLength(1);
  expect(failedSession.waitUntilTasks).toHaveLength(1);

  failedSession.upstreamDeferred.resolve(new Response("error", { status: 500 }));
  expect((await failedPromise).status).toBe(500);
  expect(failedSession.waitUntilTasks).toHaveLength(1);

  failedSession.kvDeferred.resolve(VALID_RELAY_RECORD);
  await Promise.all(failedSession.waitUntilTasks);
  expect(failedSession.standbyRequests).toHaveLength(1);
});

test("canaryHostRedirect allows only POST Stripe and wake callbacks on the legacy alias", () => {
  const api = "api.canary.turbostart.dev";
  const legacy = "api-canary.turbostart.dev";

  expect(
    canaryHostRedirect(new URL(`https://${legacy}/api/webhooks/stripe`), "POST", api, legacy),
  ).toBeUndefined();
  expect(
    canaryHostRedirect(new URL(`https://${legacy}/api/hosting/next-wake`), "POST", api, legacy),
  ).toBeUndefined();

  expect(
    canaryHostRedirect(new URL(`https://${legacy}/api/webhooks/stripe`), "GET", api, legacy),
  ).toBe(`https://${api}/api/webhooks/stripe`);
  expect(
    canaryHostRedirect(new URL(`https://${legacy}/api/hosting/next-wake`), "GET", api, legacy),
  ).toBe(`https://${api}/api/hosting/next-wake`);
  expect(canaryHostRedirect(new URL(`https://${legacy}/api/health?x=1`), "POST", api, legacy)).toBe(
    `https://${api}/api/health?x=1`,
  );
  expect(
    canaryHostRedirect(
      new URL("https://turbostart-router-staging.example.workers.dev/api/health"),
      "GET",
      api,
      legacy,
    ),
  ).toBe(`https://${api}/api/health`);

  expect(
    canaryHostRedirect(new URL(`https://${api}/api/health`), "GET", api, legacy),
  ).toBeUndefined();
  expect(
    canaryHostRedirect(new URL(`https://${legacy}/api/health`), "GET", "api.turbostart.dev"),
  ).toBeUndefined();
});
