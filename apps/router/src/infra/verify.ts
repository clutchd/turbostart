import assert from "node:assert/strict";
import * as Alchemy from "alchemy";
import { isActionState, State } from "alchemy/State";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

const isRouter = Schema.is(
  Schema.Struct({
    ok: Schema.Literal(true),
    service: Schema.Literal("turbostart-router"),
    stage: Schema.String,
    domain: Schema.String,
    revision: Schema.String,
  }),
);

export const canaryIssuer = Config.String("CANARY_ACCESS_ISSUER").pipe(
  Config.map((issuer) => {
    assert(/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer), "Invalid Access issuer.");
    return issuer;
  }),
);

function accessOrigin(response: Response, host: string) {
  const login = URL.parse(response.headers.get("location") ?? "");
  assert(
    [302, 303, 307].includes(response.status) &&
      login?.protocol === "https:" &&
      !login.username &&
      !login.password &&
      !login.port &&
      login.pathname === `/cdn-cgi/access/login/${host}`,
    `Expected Cloudflare Access in front of ${host}`,
  );
  return login.origin;
}

const get = (url: string, headers?: HeadersInit) =>
  fetch(url, { redirect: "manual", headers, signal: AbortSignal.timeout(15000) });

export const probeCredentials = Effect.gen(function* () {
  const client = yield* Config.Redacted("CF_ACCESS_CLIENT_ID");
  const secret = yield* Config.Redacted("CF_ACCESS_CLIENT_SECRET");
  assert(
    Redacted.value(client).trim() && Redacted.value(secret).trim(),
    "Canary router verification requires both Access credentials.",
  );
  return { client, secret };
});

export const checkHealth = Effect.fn("TurboStart.checkHealth")(function* (
  stage: "staging" | "prod",
  domain: string,
  revision?: string,
) {
  const production = stage === "prod";
  if (revision !== undefined || production) requireRevision(revision);
  const issuer = production ? undefined : yield* canaryIssuer;
  const token = !production && revision ? yield* probeCredentials : undefined;
  return yield* Effect.tryPromise(async () => {
    const web = production ? domain : `canary.${domain}`;
    const api = `api.${web}`;
    const health = `https://${api}/api/health`;
    if (!production) {
      assert(web === "canary.turbostart.dev", "Unexpected canary zone.");
      const [site, root, anonymous] = await Promise.all([
        get(`https://${web}/`),
        get(`https://${api}/`),
        get(health),
      ]);
      await Promise.all([site.body?.cancel(), root.body?.cancel(), anonymous.body?.cancel()]);
      assert(
        accessOrigin(site, web) === issuer && accessOrigin(root, api) === issuer,
        "Unexpected canary Access issuer.",
      );
      if (anonymous.status !== 401 && anonymous.status !== 403) {
        assert(accessOrigin(anonymous, api) === issuer, "Unexpected canary health issuer.");
      }
      // A web-only deploy never verifies a router revision.
      if (!token) return null;
    }
    const [response, site] = await Promise.all([
      get(
        health,
        token && {
          "CF-Access-Client-Id": Redacted.value(token.client).trim(),
          "CF-Access-Client-Secret": Redacted.value(token.secret).trim(),
        },
      ),
      production ? get(`https://${web}/`) : undefined,
    ]);
    if (site) await site.body?.cancel();
    if (response.status !== 200) {
      await response.body?.cancel();
      assert.fail(`Router health failed (${response.status})`);
    }
    const body = await response.json().catch(() => null);
    assert(
      isRouter(body) &&
        body.stage === stage &&
        body.domain === domain &&
        revision &&
        body.revision === revision,
      "Unexpected router stage, domain or revision.",
    );
    if (site) assert.equal(site.status, 200);
    return token ? { stage, domain, revision, authenticated: true } : null;
  });
});

export function requireRevision(revision?: string) {
  assert(
    revision && /^[a-f0-9]{40}$/.test(revision),
    "Set DEPLOY_REVISION to the full commit SHA.",
  );
}

const verificationId = "VerifyDeployment";

export interface VerificationInput {
  stage: "staging" | "prod";
  revision: string;
  run: string;
  web: string;
  domain: string;
  router?: string;
  edgeReady?: boolean;
}

export const runDeploymentVerification = <R>(readback: Effect.Effect<void, never, R>) =>
  Effect.fn("TurboStart.verifyDeployment")(function* (input: VerificationInput) {
    const { stage, domain, revision, router } = input;
    if (stage === "staging" && (router || input.edgeReady))
      assert(router && input.edgeReady, "Missing staging router or edge routes.");
    yield* readback;
    return yield* checkHealth(stage, domain, router ? revision : undefined).pipe(
      Effect.retry({
        times: 5,
        while: Predicate.not(Predicate.isTagged("ConfigError")),
        schedule: Schedule.spaced("3 seconds"),
      }),
    );
  });

export function deploymentVerification<R>(readback: Effect.Effect<void, never, R>) {
  return Alchemy.Action(verificationId, runDeploymentVerification(readback));
}

export const requireVerifiedCanary = Effect.fn("TurboStart.requireVerifiedCanary")(function* (
  revision: string,
  domain: string,
) {
  requireRevision(revision);
  const { name } = yield* Alchemy.Stack;
  const state = yield* Option.getOrThrow(yield* Effect.serviceOption(State));
  const verified = yield* state
    .get({ stack: name, stage: "staging", fqn: verificationId })
    .pipe(Effect.orDie);
  const matches = Schema.is(
    Schema.Struct({
      stage: Schema.Literal("staging"),
      domain: Schema.Literal(domain),
      revision: Schema.Literal(revision),
      authenticated: Schema.Literal(true),
    }),
  );
  assert(
    isActionState(verified) &&
      verified.actionType === verificationId &&
      verified.status === "ran" &&
      matches(verified.output),
    "Release the revision that passed authenticated staging router checks.",
  );
});
