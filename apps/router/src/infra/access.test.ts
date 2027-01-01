import { expect, test } from "bun:test";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { fromApiToken } from "@distilled.cloud/cloudflare/Credentials";
import * as Alchemy from "alchemy";
import { AlchemyContext } from "alchemy/AlchemyContext";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import type { CreatedResourceState, ResourceState } from "alchemy/State";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { canaryDomains, checkDedicated, inspectCanary } from "./access.ts";
import { CanaryEdgeRoutes, checkCanaryRoutes } from "./resources.ts";

const host = "canary.turbostart.dev";
const health = `api.${host}/api/health`;
const destination = (uri: string) => ({ type: "public" as const, uri });
const rule = {
  id: "members",
  name: "Members",
  decision: "allow" as const,
  reusable: false,
  include: [{ cloudflareAccountMember: { accountId: "owner" } }],
};
const web = {
  type: "self_hosted" as const,
  name: "Site",
  id: "web",
  aud: "site",
  domain: host,
  destinations: [destination(host), destination(`*.${host}`)],
  policies: [rule],
  allowedIdps: ["team"],
  sessionDuration: "24h",
  autoRedirectToIdentity: true,
  optionsPreflightBypass: true,
  eagerRedirectCookieSetting: true,
};
const probeRule = {
  id: "health",
  name: "Probe",
  reusable: false,
  decision: "non_identity" as const,
  include: [{ serviceToken: { tokenId: "probe" } }],
};
const probe = {
  type: "self_hosted" as const,
  name: "Health",
  id: "probe",
  aud: "probe",
  domain: health,
  destinations: [destination(health)],
  policies: [probeRule],
};
const inspect = (apps: Parameters<typeof checkDedicated>[0]) =>
  checkDedicated(apps, "owner", "probe", "site");

test("the shared application, a foreign destination or an extra exception cannot be enrolled", () => {
  expect(inspect([probe, web]).web.applicationId).toBe("web");
  expect(inspect([{ ...web, selfHostedDomains: [] }, probe]).web.applicationId).toBe("web");
  expect(
    inspect([{ ...web, selfHostedDomains: [host, `*.${host}`] }, probe]).web.applicationId,
  ).toBe("web");
  expect(() => inspect([{ ...web, selfHostedDomains: [host] }, probe])).toThrow();
  expect(() =>
    inspect([{ ...web, selfHostedDomains: [host, `*.${host}`, "other.example"] }, probe]),
  ).toThrow();
  expect(() => inspect([web])).toThrow();
  const overrides = [{ behavior: "public" as const, pathPattern: "/webhooks/*" }];
  const withException = {
    ...web,
    destinations: web.destinations.map((d) => ({ ...d, overrides })),
  };
  expect(() => inspect([withException, probe])).toThrow();
  expect(() => inspect([web, probe, probe])).toThrow();
  const extra = {
    ...web,
    destinations: [...web.destinations, destination("canary.other.example")],
  };
  expect(() => inspect([extra, probe])).toThrow();
  const shared = { ...rule, reusable: true };
  expect(() => inspect([{ ...web, policies: [shared] }, probe])).toThrow();
  expect(() =>
    inspect([{ ...web, policies: [{ ...rule, policyResolutionAccountId: "other" }] }, probe]),
  ).toThrow("member policy");
  expect(() =>
    inspect([web, { ...probe, policies: [{ ...probeRule, policyResolutionAccountId: "other" }] }]),
  ).toThrow("health policy");
  expect(() => inspect([{ ...web, allowedIdps: [] }, probe])).toThrow();
  expect(() => inspect([{ ...web, policies: [rule, rule] }, probe])).toThrow();
  expect(() => inspect([{ ...web, optionsPreflightBypass: false }, probe])).toThrow();
  expect(() => inspect([web, { ...probe, domain: health + "/*" }])).toThrow();
  expect(() => inspect([web, { ...probe, policies: [rule] }])).toThrow();
  expect(() => checkDedicated([web, probe], "owner", "other", "site")).toThrow("health policy");
  expect(() => checkDedicated([web, probe], "owner", "probe", "other")).toThrow("audience");
  const bypass = { ...probeRule, decision: "bypass" as const, include: [{ everyone: {} }] };
  expect(() => inspect([web, { ...probe, policies: [bypass] }])).toThrow("health policy");
});

test("only the three Worker routes carry scripts and the probe cannot be shadowed", () => {
  const web = { pattern: `${host}/*`, script: "turbostart-web-staging" };
  const api = { pattern: `api.${host}/*`, script: "turbostart-router-staging" };
  const legacy = { ...api, pattern: "api-canary.turbostart.dev/*" };
  const native = [
    `*.${host}/*`,
    `blood.${host}/*`,
    `pilot.${host}/*`,
    "api-canary.turbostart.dev/api/hosting/next-wake",
    "api-canary.turbostart.dev/api/webhooks/stripe",
  ].map((pattern) => ({ pattern }));
  const expected = [web, api, legacy, ...native];
  const routes = expected.map((route, i) => ({ id: String(i), script: null, ...route }));
  const wildcard = { id: "live", pattern: "*.turbostart.dev/*", script: "turbostart-router" };
  const status = { id: "status", pattern: "status.turbostart.dev/*", script: "turbostart-status" };
  expect(() => checkCanaryRoutes([...routes, wildcard, status], expected)).not.toThrow();
  const shadow = { ...wildcard, pattern: `https://${health}` };
  expect(() => checkCanaryRoutes([...routes, shadow], expected)).toThrow();
  const rogueTenant = { id: "rogue", pattern: `other.${host}/*`, script: "turbostart-router" };
  expect(() => checkCanaryRoutes([...routes, rogueTenant], expected)).toThrow();
  const staleTenant = { id: "stale", pattern: `stale.${host}/*`, script: null };
  expect(() => checkCanaryRoutes([...routes, staleTenant], expected)).toThrow();
  const trailingDot = { id: "dot", pattern: `${host}./*`, script: web.script };
  expect(() => checkCanaryRoutes([...routes, trailingDot], expected)).toThrow();
  for (const extraPattern of [`api.${host}*`, `*${host}/*`, "*api-canary.turbostart.dev/*"]) {
    expect(() =>
      checkCanaryRoutes(
        [...routes, { id: "wild", pattern: extraPattern, script: web.script }],
        expected,
      ),
    ).toThrow();
  }
  for (const route of routes) {
    const rest = routes.filter((other) => other !== route);
    expect(() => checkCanaryRoutes(rest, expected)).toThrow();
    expect(() =>
      checkCanaryRoutes(
        [...rest, { ...route, script: route.script ? null : api.script }],
        expected,
      ),
    ).toThrow();
  }
});

function binding(fqn: string, app: { id: string; aud: string }): CreatedResourceState {
  return {
    status: "created",
    fqn,
    logicalId: fqn,
    resourceType: Cloudflare.Access.Application.Type,
    removalPolicy: "protect",
    instanceId: "test",
    providerVersion: 1,
    namespace: undefined,
    downstream: [],
    bindings: [],
    props: {},
    attr: { accountId: "owner", applicationId: app.id, aud: app.aud },
  };
}

test("only supervised enrollment can bind an empty stack to the reviewed pair", async () => {
  const pins = {
    CANARY_ACCESS_APPLICATION_ID: web.id,
    CANARY_ACCESS_HEALTH_ID: probe.id,
    CANARY_ACCESS_IDP_ID: "team",
    CANARY_ACCESS_HEALTH_TOKEN_ID: "probe",
    CANARY_ACCESS_AUD: "site",
    WITH_ROUTER: "true",
  };
  const inventory = [
    {
      id: web.id,
      type: web.type,
      aud: web.aud,
      name: web.name,
      domain: host,
      destinations: web.destinations,
      session_duration: "24h",
      auto_redirect_to_identity: true,
      eager_redirect_cookie_setting: true,
      options_preflight_bypass: true,
      allowed_idps: ["team"],
      policies: [{ ...rule, include: [{ cloudflare_account_member: { account_id: "owner" } }] }],
    },
    { ...probe, policies: [{ ...probeRule, include: [{ service_token: { token_id: "probe" } }] }] },
  ];
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      expect(request.method).toBe("GET");
      return HttpClientResponse.fromWeb(
        request,
        Response.json({
          success: true,
          result: inventory,
          result_info: { page: 1, total_pages: 1, total_count: 2 },
        }),
      );
    }),
  );
  const apiToken = Redacted.make("offline");
  const declare = (
    settings: Record<string, string>,
    saved: Record<string, ResourceState> = {},
    after?: () => void,
  ) =>
    Effect.runPromise(
      canaryDomains(settings.WITH_ROUTER === "true").pipe(
        Effect.flatMap((domains) =>
          Effect.gen(function* () {
            if (domains?.api) {
              for (const output of [domains.api, domains.web])
                expect(Object.keys(Output.upstreamAny(output))).toEqual([
                  "CanaryWeb",
                  "CanaryHealth",
                ]);
            }
            if (domains && after) {
              after();
              yield* domains.verify;
            }
            const { resources } = yield* Alchemy.Stack;
            return Object.values(resources).map((r) => ({
              id: r.LogicalId,
              props: r.Props,
              removal: r.RemovalPolicy,
            }));
          }),
        ),
        Effect.provideService(Alchemy.Stack, {
          name: "turbostart",
          stage: "staging",
          resources: {},
          bindings: {},
          actions: {},
        }),
        Effect.provideService(AlchemyContext, { dev: false, dotAlchemy: "", adopt: false }),
        Effect.provide(Alchemy.inMemoryState({ turbostart: { staging: saved } })),
        Effect.provideServiceEffect(Cloudflare.Providers, Provider.collection([])),
        Effect.provideService(
          Cloudflare.CloudflareEnvironment,
          Effect.succeed({
            accountId: "owner",
            type: "apiToken",
            apiToken,
            source: { type: "env" },
          }),
        ),
        Effect.provide(fromApiToken({ apiToken })),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(settings))),
      ),
    );
  const shared = { CANARY_ACCESS_AUD: "site" };
  expect(await declare(shared)).toEqual([]);
  await expect(declare({ ...shared, WITH_ROUTER: "true" })).rejects.toThrow("Enroll");
  await expect(declare(pins)).rejects.toThrow("saved staging Access bindings");
  const enrollment = { ...pins, CANARY_ACCESS_ENROLL: "true" };
  await expect(declare({ ...enrollment, CANARY_ACCESS_APPLICATION_ID: "wrong" })).rejects.toThrow(
    "enrolled",
  );
  await expect(declare({ ...enrollment, CI: "true" })).rejects.toThrow("supervised");
  await expect(declare({ ...enrollment, WITH_ROUTER: "false" })).rejects.toThrow("supervised");
  const pair = {
    CanaryWeb: binding("CanaryWeb", web),
    CanaryHealth: binding("CanaryHealth", probe),
  };
  await expect(declare(shared, pair)).rejects.toThrow("bindings");
  const partial = { CanaryWeb: pair.CanaryWeb };
  expect(await declare(enrollment, partial, () => Object.assign(partial, pair))).toHaveLength(2);
  await expect(
    declare(enrollment, { CanaryWeb: binding("CanaryWeb", { ...web, aud: "drifted" }) }),
  ).rejects.toThrow("audience");
  await expect(
    declare(enrollment, { CanaryWeb: binding("CanaryWeb", { ...web, id: "other" }) }),
  ).rejects.toThrow("bindings");
  const initial = {};
  expect(await declare(enrollment, initial, () => Object.assign(initial, pair))).toMatchObject([
    {
      id: "CanaryWeb",
      props: {
        applicationId: web.id,
        domain: host,
        policies: [{ decision: "allow", include: rule.include }],
      },
      removal: "protect",
    },
    {
      id: "CanaryHealth",
      props: {
        applicationId: probe.id,
        domain: health,
        policies: [{ decision: "non_identity", include: probeRule.include }],
      },
      removal: "protect",
    },
  ]);
  const updatingHealth: ResourceState = {
    ...pair.CanaryHealth,
    status: "updating",
    old: {
      props: {},
      bindings: [],
      attr: pair.CanaryHealth.attr,
      removalPolicy: "protect",
    },
  };
  const statePair = (site: ResourceState, healthState: ResourceState) => ({
    CanaryWeb: site,
    CanaryHealth: healthState,
  });
  const recovering = statePair(pair.CanaryWeb, updatingHealth);
  expect(
    await declare(pins, recovering, () => {
      recovering.CanaryHealth = { ...pair.CanaryHealth, status: "updated" };
    }),
  ).toHaveLength(2);
  await expect(
    declare(pins, { CanaryWeb: pair.CanaryWeb, CanaryHealth: updatingHealth }, () => {}),
  ).rejects.toThrow("bindings");
  await expect(
    declare(
      { ...pins, WITH_ROUTER: "false" },
      { CanaryWeb: pair.CanaryWeb, CanaryHealth: updatingHealth },
    ),
  ).rejects.toThrow("bindings");
  await expect(
    declare(pins, {
      CanaryWeb: pair.CanaryWeb,
      CanaryHealth: { ...updatingHealth, old: { ...updatingHealth.old, removalPolicy: "destroy" } },
    }),
  ).rejects.toThrow("bindings");
  expect(await declare({ ...pins, WITH_ROUTER: "false" }, pair)).toEqual([]);
  await expect(declare(enrollment, {}, () => {})).rejects.toThrow("bindings");
  const replaced = binding("CanaryHealth", { ...probe, id: "other" });
  await expect(declare(pins, { ...pair, CanaryHealth: replaced })).rejects.toThrow("bindings");
  const live = inventory[1];
  if (!live) throw Error("Missing test probe.");
  await expect(
    declare(pins, pair, () => {
      live.id = "other";
    }),
  ).rejects.toThrow("enrolled");
  live.id = probe.id;
  const rotated = { ...probe, aud: "rotated" };
  const newPair = { ...pair, CanaryHealth: binding("CanaryHealth", rotated) };
  const enrolling = {};
  await expect(
    declare(enrollment, enrolling, () => {
      Object.assign(enrolling, newPair);
      live.aud = rotated.aud;
    }),
  ).rejects.toThrow("bindings");
  live.aud = probe.aud;
  await expect(
    declare(pins, pair, () => {
      live.aud = "rotated";
    }),
  ).rejects.toThrow("audience");
  await expect(declare(pins, pair)).rejects.toThrow("audience");
  live.aud = probe.aud;

  const inspectProd = (saved: Record<string, ResourceState>) =>
    Effect.runPromise(
      inspectCanary().pipe(
        Effect.provideService(Alchemy.Stack, {
          name: "turbostart",
          stage: "prod",
          resources: {},
          bindings: {},
          actions: {},
        }),
        Effect.provideService(AlchemyContext, { dev: false, dotAlchemy: "", adopt: false }),
        Effect.provide(Alchemy.inMemoryState({ turbostart: { staging: saved } })),
        Effect.provideService(
          Cloudflare.CloudflareEnvironment,
          Effect.succeed({
            accountId: "owner",
            type: "apiToken",
            apiToken,
            source: { type: "env" },
          }),
        ),
        Effect.provide(fromApiToken({ apiToken })),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(pins))),
      ),
    );
  expect((await inspectProd(pair))?.web.applicationId).toBe(web.id);
  await expect(
    inspectProd({ CanaryWeb: pair.CanaryWeb, CanaryHealth: updatingHealth }),
  ).rejects.toThrow("bindings");

  for (const overlappingDomain of ["*.turbostart.dev", "api-canary.turbostart.dev"]) {
    const third = { ...probe, id: "overlap", aud: "overlap", domain: overlappingDomain };
    const overlapHttp = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({
            success: true,
            result: [...inventory, third],
            result_info: { page: 1, total_pages: 1, total_count: 3 },
          }),
        ),
      ),
    );
    await expect(
      Effect.runPromise(
        inspectCanary().pipe(
          Effect.provideService(Alchemy.Stack, {
            name: "turbostart",
            stage: "prod",
            resources: {},
            bindings: {},
            actions: {},
          }),
          Effect.provideService(AlchemyContext, { dev: false, dotAlchemy: "", adopt: false }),
          Effect.provide(Alchemy.inMemoryState({ turbostart: { staging: pair } })),
          Effect.provideService(
            Cloudflare.CloudflareEnvironment,
            Effect.succeed({
              accountId: "owner",
              type: "apiToken",
              apiToken,
              source: { type: "env" },
            }),
          ),
          Effect.provide(fromApiToken({ apiToken })),
          Effect.provideService(HttpClient.HttpClient, overlapHttp),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(pins))),
        ),
      ),
    ).rejects.toThrow("Unexpected Access application");
  }

  let attempts = 0;
  const flakyHttp = HttpClient.make((request) =>
    Effect.sync(() => {
      attempts++;
      if (attempts === 1) {
        return HttpClientResponse.fromWeb(
          request,
          Response.json(
            { success: false, errors: [{ code: 12130, message: "policy not found" }] },
            { status: 400 },
          ),
        );
      }
      return HttpClientResponse.fromWeb(
        request,
        Response.json({
          success: true,
          result: inventory,
          result_info: { page: 1, total_pages: 1, total_count: 2 },
        }),
      );
    }),
  );
  const retried = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(inspectCanary());
      yield* TestClock.adjust("5 seconds");
      return yield* Fiber.join(fiber);
    }).pipe(
      Effect.provide(TestClock.layer()),
      Effect.provideService(Alchemy.Stack, {
        name: "turbostart",
        stage: "prod",
        resources: {},
        bindings: {},
        actions: {},
      }),
      Effect.provideService(AlchemyContext, { dev: false, dotAlchemy: "", adopt: false }),
      Effect.provide(Alchemy.inMemoryState({ turbostart: { staging: pair } })),
      Effect.provideService(
        Cloudflare.CloudflareEnvironment,
        Effect.succeed({
          accountId: "owner",
          type: "apiToken",
          apiToken,
          source: { type: "env" },
        }),
      ),
      Effect.provide(fromApiToken({ apiToken })),
      Effect.provideService(HttpClient.HttpClient, flakyHttp),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(pins))),
    ),
  );
  expect(attempts).toBe(2);
  expect(retried?.web.applicationId).toBe(web.id);
});

test("CanaryEdgeRoutes refuses an unprotected prior staging zone binding", async () => {
  const apiToken = Redacted.make("offline");
  const zoneId = "zone-123";
  const http = HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json({
          success: true,
          result: [{ id: zoneId, name: "turbostart.dev", account: { id: "owner" } }],
          result_info: { page: 1, total_pages: 1, total_count: 1 },
        }),
      ),
    ),
  );
  const priorZone = (
    removalPolicy: ResourceState["removalPolicy"],
    priorZoneId = zoneId,
  ): ResourceState => ({
    status: "created",
    fqn: "TurboStartZone",
    logicalId: "TurboStartZone",
    resourceType: Cloudflare.Zone.Zone.Type,
    removalPolicy,
    instanceId: "zone-inst",
    providerVersion: 1,
    namespace: undefined,
    downstream: [],
    bindings: [],
    props: { name: "turbostart.dev" },
    attr: { accountId: "owner", zoneId: priorZoneId },
  });
  const run = (saved: Record<string, ResourceState>) =>
    Effect.runPromise(
      CanaryEdgeRoutes("turbostart-web-staging", "turbostart-router-staging", false).pipe(
        Effect.provideService(Alchemy.Stack, {
          name: "turbostart",
          stage: "staging",
          resources: {},
          bindings: {},
          actions: {},
        }),
        Effect.provideService(AlchemyContext, { dev: false, dotAlchemy: "", adopt: false }),
        Effect.provide(Alchemy.inMemoryState({ turbostart: { staging: saved } })),
        Effect.provideServiceEffect(Cloudflare.Providers, Provider.collection([])),
        Effect.provideService(
          Cloudflare.CloudflareEnvironment,
          Effect.succeed({
            accountId: "owner",
            type: "apiToken",
            apiToken,
            source: { type: "env" },
          }),
        ),
        Effect.provide(fromApiToken({ apiToken })),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ TURBOSTART_ZONE_ID: ` ${zoneId} ` })),
        ),
      ),
    );
  await expect(run({ TurboStartZone: priorZone("destroy") })).rejects.toThrow("retain policy");
  await expect(run({ TurboStartZone: priorZone("retain", "wrong-zone") })).rejects.toThrow(
    "retain policy",
  );
});
