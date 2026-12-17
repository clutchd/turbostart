import assert from "node:assert/strict";
import * as Alchemy from "alchemy";
import { isActionState, State } from "alchemy/State";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";

const get = (url: string) => fetch(url, { redirect: "manual", signal: AbortSignal.timeout(15000) });

async function checkHealth(stage: string, domain: string) {
  if (stage === "prod") {
    const api = await get(`https://api.${domain}/api/health`);
    assert(api.ok, "Router health failed");
    assert.partialDeepStrictEqual(await api.json(), {
      ok: true,
      service: "turbostart-router",
      stage: "prod",
      domain,
    });
    assert.equal((await get(`https://${domain}/`)).status, 200);
  } else {
    for (const url of [`https://canary.${domain}/`, `https://api.canary.${domain}/api/health`]) {
      const response = await get(url);
      assert(
        response.status === 403 ||
          (response.status === 302 &&
            response.headers.get("location")?.match(/^https:\/\/[^/]+\.cloudflareaccess\.com\//)),
        `Expected Access on ${url}`,
      );
    }
  }
}

interface Deployment {
  stage: string;
  revision: string;
  run: string;
  web: string;
  domain: string;
  router?: string;
}

export const VerifyDeployment = Alchemy.Action(
  "VerifyDeployment",
  Effect.fn(function* (input: Deployment) {
    yield* Effect.tryPromise(() => checkHealth(input.stage, input.domain)).pipe(
      Effect.retry({ times: 5, schedule: Schedule.spaced("3 seconds") }),
    );
    return input.router ? input.revision : null;
  }),
);

export const verifyCanary = Effect.fn(function* (revision: string, domain: string) {
  assert.match(revision, /^[a-f0-9]{40}$/);
  const { name } = yield* Alchemy.Stack;
  const state = yield* Option.getOrThrow(yield* Effect.serviceOption(State));
  const verified = yield* state
    .get({ stack: name, stage: "staging", fqn: VerifyDeployment.Type })
    .pipe(Effect.orDie);
  assert(
    isActionState(verified) && verified.status === "ran" && verified.output === revision,
    "Release the revision that passed canary health checks.",
  );
  yield* Effect.tryPromise(() => checkHealth("canary", domain)).pipe(Effect.orDie);
});
