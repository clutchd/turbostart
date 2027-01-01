import { expect, spyOn, test } from "bun:test";
import * as Alchemy from "alchemy";
import { InMemoryService, State, type RanActionState } from "alchemy/State";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import {
  checkHealth,
  deploymentVerification,
  requireVerifiedCanary,
  runDeploymentVerification,
  type VerificationInput,
} from "./verify.ts";

const sha = "a".repeat(40);
const config = {
  CANARY_ACCESS_ISSUER: "https://team.cloudflareaccess.com",
  CF_ACCESS_CLIENT_ID: "client",
  CF_ACCESS_CLIENT_SECRET: "secret",
};
const verify = (settings: Record<string, string>, revision?: string) =>
  Effect.runPromise(
    checkHealth("staging", "turbostart.dev", revision).pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(settings))),
    ),
  );

async function expectRejection(promise: Promise<unknown>, substring: string) {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeDefined();
  const detail =
    caught instanceof Error && caught.cause instanceof Error
      ? `${caught.message} ${caught.cause.message}`
      : String(caught);
  expect(detail).toContain(substring);
}

test("only an authenticated staging response verifies a router revision", async () => {
  let stage = "staging";
  let requests = 0;
  let domain = "turbostart.dev";
  let challenge = 403;
  let healthRedirect: string | undefined;
  let loginHost: string | undefined;
  const probe = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        expect(init?.redirect).toBe("manual");
        if (url.pathname === "/") {
          expect(init?.headers).toBeUndefined();
          return Response.redirect(
            `${config.CANARY_ACCESS_ISSUER}/cdn-cgi/access/login/${loginHost ?? url.hostname}`,
          );
        }
        expect(url.href).toBe("https://api.canary.turbostart.dev/api/health");
        if (!init?.headers) {
          return healthRedirect
            ? Response.redirect(healthRedirect)
            : new Response(null, { status: challenge });
        }
        requests++;
        const headers = new Headers(init.headers);
        expect(headers.get("CF-Access-Client-Id")).toBe("client");
        expect(headers.get("CF-Access-Client-Secret")).toBe("secret");
        return Response.json({
          ok: true,
          service: "turbostart-router",
          stage,
          revision: sha,
          domain,
        });
      },
      { preconnect: fetch.preconnect },
    ),
  );
  try {
    const web = { CANARY_ACCESS_ISSUER: config.CANARY_ACCESS_ISSUER };
    expect(await verify(web)).toBeNull();
    expect(await verify(config)).toBeNull();
    await expect(verify(config, "")).rejects.toThrow();
    await expect(verify(config, "local")).rejects.toThrow();
    await expect(
      verify({ ...config, CANARY_ACCESS_ISSUER: "https://other.example" }, sha),
    ).rejects.toThrow("issuer");
    await expect(verify({ ...config, CF_ACCESS_CLIENT_ID: " " }, sha)).rejects.toThrow();
    challenge = 200;
    await expect(verify(config, sha)).rejects.toThrow();
    challenge = 403;
    loginHost = "unrelated.example";
    await expect(verify(config, sha)).rejects.toThrow();
    loginHost = undefined;
    expect(requests).toBe(0);
    await expect(verify(web, sha)).rejects.toThrow();
    await expect(verify({ ...config, CF_ACCESS_CLIENT_SECRET: "" }, sha)).rejects.toThrow();
    challenge = 401;
    expect(await verify(config, sha)).toEqual({
      stage: "staging",
      domain,
      revision: sha,
      authenticated: true,
    });
    expect(requests).toBe(1);
    healthRedirect = `${config.CANARY_ACCESS_ISSUER}/cdn-cgi/access/login/api.canary.turbostart.dev`;
    expect(await verify(config, sha)).toEqual({
      stage: "staging",
      domain,
      revision: sha,
      authenticated: true,
    });
    expect(requests).toBe(2);
    healthRedirect =
      "https://wrong.cloudflareaccess.com/cdn-cgi/access/login/api.canary.turbostart.dev";
    await expectRejection(verify(config, sha), "health issuer");
    expect(requests).toBe(2);
    healthRedirect = undefined;
    challenge = 403;
    await expect(verify(config, "b".repeat(40))).rejects.toThrow();
    domain = "other.example";
    await expect(verify(config, sha)).rejects.toThrow();
    domain = "turbostart.dev";
    stage = "prod";
    await expect(verify(config, sha)).rejects.toThrow();
    await expect(
      verify({ ...config, CANARY_ACCESS_ISSUER: "https://other.cloudflareaccess.com" }, sha),
    ).rejects.toThrow();
  } finally {
    probe.mockRestore();
  }
});

test("promotion rejects web-only, legacy and mismatched staging verification", async () => {
  const domain = "turbostart.dev";
  const proof = { stage: "staging", domain, revision: sha, authenticated: true };
  const record: RanActionState = {
    kind: "action",
    actionType: "VerifyDeployment",
    status: "ran",
    namespace: undefined,
    logicalId: "VerifyDeployment",
    fqn: "VerifyDeployment",
    downstream: [],
    inputHash: "mock",
    input: {},
    output: proof,
  };
  const state = await Effect.runPromise(InMemoryService());
  const promote = () =>
    Effect.runPromise(
      requireVerifiedCanary(sha, domain).pipe(
        Effect.provideService(Alchemy.Stack, {
          name: "turbostart",
          stage: "prod",
          resources: {},
          bindings: {},
          actions: {},
        }),
        Effect.provideService(
          State,
          Effect.succeed({
            ...state,
            get: (request) => {
              expect(request).toEqual({ stack: "turbostart", stage: "staging", fqn: record.fqn });
              return Effect.succeed(record);
            },
          }),
        ),
      ),
    );
  await promote();
  for (const invalid of [
    null,
    sha,
    { ...proof, authenticated: false },
    { ...proof, stage: "prod" },
    { ...proof, domain: "other.example" },
    { ...proof, revision: "b".repeat(40) },
  ]) {
    record.output = invalid;
    await expect(promote()).rejects.toThrow("authenticated staging");
  }
});

test("production health checks router and web without Access headers", async () => {
  let webStatus = 200;
  let reportedStage = "prod";
  const seen: string[] = [];
  const probe = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        seen.push(url.href);
        expect(init?.redirect).toBe("manual");
        expect(init?.headers).toBeUndefined();
        if (url.hostname === "turbostart.dev") {
          return new Response("ok", { status: webStatus });
        }
        expect(url.href).toBe("https://api.turbostart.dev/api/health");
        return Response.json({
          ok: true,
          service: "turbostart-router",
          stage: reportedStage,
          revision: sha,
          domain: "turbostart.dev",
        });
      },
      { preconnect: fetch.preconnect },
    ),
  );
  try {
    const run = (revision?: string) =>
      Effect.runPromise(
        checkHealth("prod", "turbostart.dev", revision).pipe(
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
        ),
      );
    expect(await run(sha)).toBeNull();
    expect(seen.sort()).toEqual([
      "https://api.turbostart.dev/api/health",
      "https://turbostart.dev/",
    ]);
    await expect(run()).rejects.toThrow("DEPLOY_REVISION");
    webStatus = 502;
    await expect(run(sha)).rejects.toThrow();
    webStatus = 200;
    reportedStage = "staging";
    await expectRejection(run(sha), "stage, domain or revision");
  } finally {
    probe.mockRestore();
  }
});

test("deploymentVerification enforces staging router/edge pairing and runs readback before health", async () => {
  const order: string[] = [];
  const probe = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL) => {
        order.push(`fetch:${new URL(String(input)).pathname}`);
        return Response.redirect(
          `${config.CANARY_ACCESS_ISSUER}/cdn-cgi/access/login/${new URL(String(input)).hostname}`,
        );
      },
      { preconnect: fetch.preconnect },
    ),
  );
  try {
    const readback = Effect.sync(() => {
      order.push("readback");
    });
    const runAction = (input: VerificationInput) =>
      Effect.runPromise(
        runDeploymentVerification(readback)(input).pipe(
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(config))),
        ),
      );
    const registered = await Effect.runPromise(
      Effect.gen(function* () {
        const Verify = deploymentVerification(readback);
        yield* Verify({
          stage: "staging",
          revision: sha,
          run: "1",
          web: "turbostart-web-staging",
          domain: "turbostart.dev",
        });
        return Object.keys((yield* Alchemy.Stack).actions);
      }).pipe(
        Effect.provideService(Alchemy.Stack, {
          name: "turbostart",
          stage: "staging",
          resources: {},
          bindings: {},
          actions: {},
        }),
      ),
    );
    expect(registered).toEqual(["VerifyDeployment"]);

    await expect(
      runAction({
        stage: "staging",
        revision: sha,
        run: "1",
        web: "turbostart-web-staging",
        domain: "turbostart.dev",
        router: "turbostart-router-staging",
      }),
    ).rejects.toThrow("Missing staging router or edge routes");
    await expect(
      runAction({
        stage: "staging",
        revision: sha,
        run: "1",
        web: "turbostart-web-staging",
        domain: "turbostart.dev",
        edgeReady: true,
      }),
    ).rejects.toThrow("Missing staging router or edge routes");
    expect(order).toEqual([]);

    expect(
      await runAction({
        stage: "staging",
        revision: sha,
        run: "1",
        web: "turbostart-web-staging",
        domain: "turbostart.dev",
      }),
    ).toBeNull();
    expect(order[0]).toBe("readback");
    expect(order.slice(1).every((step) => step.startsWith("fetch:"))).toBe(true);
  } finally {
    probe.mockRestore();
  }
});
