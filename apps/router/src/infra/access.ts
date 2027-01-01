import assert from "node:assert/strict";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Access from "@distilled.cloud/cloudflare/zero-trust";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { isResourceState, State } from "alchemy/State";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

const host = "canary.turbostart.dev";
const api = `api.${host}`;
const healthPath = `${api}/api/health`;
const destinations = [host, `*.${host}`];

type App = Access.AccessApplicationsListResultItem;
function isSite(app: App): app is Access.AccessApplicationsListResultItemSelfHostedApplication {
  return app.type === "self_hosted" && "domain" in app;
}

function checkedSite(apps: readonly App[], domain: string, expected: readonly string[]) {
  const app = apps.find((a) => "domain" in a && a.domain === domain);
  const exact = (actual: readonly (string | undefined | null)[]) =>
    actual.length === expected.length && expected.every((uri) => actual.includes(uri));
  const problem = `Expected a dedicated Access application and inline rule for ${domain}.`;
  assert(
    app &&
      isSite(app) &&
      app.id &&
      app.aud &&
      app.name &&
      app.destinations &&
      exact(
        app.destinations.map((d) =>
          d.type === "public" && "uri" in d && !("overrides" in d && d.overrides?.length)
            ? d.uri
            : undefined,
        ),
      ) &&
      (!app.selfHostedDomains?.length || exact(app.selfHostedDomains)),
    problem,
  );
  const rule = app.policies?.[0];
  const include = rule?.include?.[0];
  assert(
    app.policies?.length === 1 &&
      rule?.id &&
      rule.name &&
      "reusable" in rule &&
      rule.reusable === false &&
      !rule.exclude?.length &&
      !rule.require?.length &&
      rule.include?.length === 1 &&
      include &&
      Object.keys(include).length === 1,
    problem,
  );
  return {
    app,
    rule,
    include,
    name: app.name,
    applicationId: app.id,
    aud: app.aud,
    policyId: rule.id,
    policyName: rule.name,
  };
}

export function checkDedicated(
  apps: readonly App[],
  accountId: string,
  tokenId: string,
  audience: string,
) {
  assert(apps.length === 2, "Unexpected Access application covering canary.");
  const web = checkedSite(apps, host, destinations);
  const health = checkedSite(apps, healthPath, [healthPath]);
  const idp = web.app.allowedIdps?.[0];
  assert(
    web.applicationId !== health.applicationId &&
      web.aud !== health.aud &&
      web.policyId !== health.policyId &&
      web.rule.decision === "allow" &&
      (!web.rule.policyResolutionAccountId || web.rule.policyResolutionAccountId === accountId) &&
      "cloudflareAccountMember" in web.include &&
      web.include.cloudflareAccountMember.accountId === accountId &&
      idp &&
      web.app.allowedIdps?.length === 1 &&
      web.app.sessionDuration === "24h" &&
      web.app.autoRedirectToIdentity &&
      web.app.eagerRedirectCookieSetting &&
      web.app.optionsPreflightBypass,
    "Unexpected canary member policy or login settings.",
  );
  assert(
    health.rule.decision === "non_identity" &&
      (!health.rule.policyResolutionAccountId ||
        health.rule.policyResolutionAccountId === accountId) &&
      "serviceToken" in health.include &&
      health.include.serviceToken.tokenId === tokenId,
    "Unexpected canary health policy.",
  );
  assert(
    audience && web.aud === audience,
    "Canary Access audience differs from the assistant configuration.",
  );
  return { web, health, idp };
}

function covers(uri?: string | null) {
  const name = uri?.split("/")[0]?.toLowerCase().replace(/\.$/, "");
  return (
    name === "api-canary.turbostart.dev" ||
    name === host ||
    name?.endsWith(`.${host}`) ||
    (name?.startsWith("*.") && host.endsWith(name.slice(1)))
  );
}

const readApps = Effect.fn("Canary.readApps")(function* (accountId: string) {
  return yield* Access.listAccessApplicationsForAccount.items({ accountId }).pipe(
    Stream.filter(
      (app) =>
        ("domain" in app && covers(app.domain)) ||
        ("selfHostedDomains" in app && app.selfHostedDomains?.some(covers) === true) ||
        ("destinations" in app &&
          app.destinations?.some((d) => "uri" in d && covers(d.uri)) === true),
    ),
    Stream.runCollect,
    Effect.retry({
      times: 3,
      while: Predicate.or(
        Predicate.isTagged("AccessReferenceNotFound"),
        Predicate.isTagged("Forbidden"),
      ),
      schedule: Schedule.exponential("500 millis", 2),
    }),
    Effect.mapError(
      (error) =>
        new Error(`Cannot verify Cloudflare Access (${error._tag}). Check the project token.`),
    ),
    Effect.orDie,
  );
});

const setting = (key: string) =>
  Config.String(key).pipe(
    Config.withDefault(""),
    Config.map((value) => value.trim()),
  );

export const inspectCanary = Effect.fn("Canary.inspect")(function* (allowUpdating = false) {
  const webId = yield* setting("CANARY_ACCESS_APPLICATION_ID");
  const healthId = yield* setting("CANARY_ACCESS_HEALTH_ID");
  const identity = yield* setting("CANARY_ACCESS_IDP_ID");
  const tokenId = yield* setting("CANARY_ACCESS_HEALTH_TOKEN_ID");
  const audience = Redacted.value(yield* Config.Redacted("CANARY_ACCESS_AUD")).trim();
  const managed = Boolean(webId || healthId || identity || tokenId);
  const { name, stage } = yield* Alchemy.Stack;
  const enroll = yield* Config.Boolean("CANARY_ACCESS_ENROLL").pipe(Config.withDefault(false));
  if (enroll) {
    assert(
      stage === "staging" &&
        managed &&
        (yield* Config.Boolean("WITH_ROUTER").pipe(Config.withDefault(false))) &&
        !(yield* setting("CI")) &&
        !(yield* setting("GITHUB_ACTIONS")),
      "Enrollment requires a supervised full staging deploy outside CI.",
    );
  }
  if (managed && !(webId && healthId && identity && tokenId))
    throw new Error("Incomplete canary Access configuration.");
  const { accountId } = yield* Cloudflare.CloudflareEnvironment.current;
  const state = yield* Option.getOrThrow(yield* Effect.serviceOption(State));
  const binding = Effect.fn("Canary.binding")(function* (
    fqn: string,
    applicationId: string,
    allowInterrupted: boolean,
  ) {
    const row = yield* state.get({ stack: name, stage: "staging", fqn }).pipe(Effect.orDie);
    if (!row) return;
    assert(
      managed &&
        isResourceState(row) &&
        row.attr &&
        (row.status === "created" ||
          row.status === "updated" ||
          (allowInterrupted &&
            row.status === "updating" &&
            row.old.removalPolicy === "protect" &&
            row.old.attr?.accountId === accountId &&
            row.old.attr?.applicationId === applicationId &&
            row.old.attr?.aud === row.attr.aud)) &&
        row.resourceType === Cloudflare.Access.Application.Type &&
        row.removalPolicy === "protect" &&
        row.attr.accountId === accountId &&
        row.attr.applicationId === applicationId &&
        Predicate.isString(row.attr.aud) &&
        row.attr.aud,
      "Check the saved staging Access bindings.",
    );
    return row.attr.aud;
  });
  const readBindings = (allowInterrupted: boolean) =>
    Effect.all({
      web: binding("CanaryWeb", webId, allowInterrupted),
      health: binding("CanaryHealth", healthId, allowInterrupted),
    });
  const saved = yield* readBindings(stage === "staging" && allowUpdating);
  if (!managed) return undefined;
  if (!enroll) {
    assert(saved.web && saved.health, "Check both saved staging Access bindings.");
  }

  const read = Effect.gen(function* () {
    const apps = yield* readApps(accountId);
    const pair = checkDedicated(apps, accountId, tokenId, audience);
    assert(
      pair.web.applicationId === webId &&
        pair.health.applicationId === healthId &&
        pair.idp === identity,
      "Canary Access does not match the enrolled applications or identity provider.",
    );
    return pair;
  });
  const { web, health, idp } = yield* read;
  const matches = (audiences: typeof saved) =>
    audiences.web === web.aud && audiences.health === health.aud;
  assert(
    (!saved.web || saved.web === web.aud) && (!saved.health || saved.health === health.aud),
    "Canary Access audience changed since enrollment.",
  );

  // Capture preflight identities and the state reader. Alchemy persists and displays Action inputs.
  const verify = Effect.gen(function* () {
    const current = yield* readBindings(false);
    assert(matches(current), "Check both saved staging Access bindings after deployment.");
    const live = yield* read;
    assert(
      live.web.aud === web.aud && live.health.aud === health.aud,
      "Canary Access audience changed during deployment.",
    );
  });
  return { web, health, idp, accountId, tokenId, enroll, verify };
});

export const canaryDomains = Effect.fn("Canary.domains")(function* (withRouter: boolean) {
  const owned = yield* inspectCanary(withRouter);
  if (!owned) {
    assert(!withRouter, "Enroll the dedicated Access applications before a router deploy.");
    return;
  }
  const { web, health, idp, accountId, tokenId, enroll, verify } = owned;
  if (!withRouter) return { verify, enroll };
  const site = yield* Cloudflare.Access.Application("CanaryWeb", {
    applicationId: web.applicationId,
    name: web.name,
    type: "self_hosted",
    domain: host,
    destinations: destinations.map((uri) => ({ type: "public" as const, uri })),
    sessionDuration: "24h",
    allowedIdps: [idp],
    autoRedirectToIdentity: true,
    optionsPreflightBypass: true,
    eagerRedirectCookieSetting: true,
    policies: [
      {
        name: web.policyName,
        decision: "allow",
        include: [{ cloudflareAccountMember: { accountId } }],
      },
    ],
  }).pipe(Alchemy.RemovalPolicy.protect());
  const probe = yield* Cloudflare.Access.Application("CanaryHealth", {
    applicationId: health.applicationId,
    name: health.name,
    type: "self_hosted",
    domain: healthPath,
    destinations: [{ type: "public", uri: healthPath }],
    policies: [
      {
        name: health.policyName,
        decision: "non_identity",
        include: [{ serviceToken: { tokenId } }],
      },
    ],
  }).pipe(Alchemy.RemovalPolicy.protect());
  const protectedHosts = Output.all(site.domain, probe.domain);
  return {
    enroll,
    verify,
    web: Output.map(protectedHosts, () => host),
    api: Output.map(protectedHosts, () => api),
  };
});
