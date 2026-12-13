import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

export const COMPATIBILITY = {
  date: "2026-05-22",
  flags: ["nodejs_compat"],
};

const sanitizeStage = (stage: string): string =>
  stage
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, "-")
    .replaceAll(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");

export const StageSettings = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const dev = yield* Alchemy.ALCHEMY_DEV;
  const baseDomain = yield* Config.String("TURBOSTART_DOMAIN").pipe(
    Config.withDefault("turbostart.dev"),
  );
  const production = stage === "prod" || stage === "production";
  const staging = stage === "staging" || stage === "canary";
  const safeStage = sanitizeStage(stage);
  const workerName = production ? "turbostart-router" : `turbostart-router-${safeStage}`;
  const webDomain = production ? baseDomain : staging ? `canary.${baseDomain}` : undefined;
  const apiDomain = production
    ? `api.${baseDomain}`
    : staging
      ? `api.canary.${baseDomain}`
      : undefined;

  return {
    stage,
    safeStage,
    dev,
    production,
    staging,
    baseDomain,
    workerName,
    webDomain,
    apiDomain,
    legacyApiDomain: staging ? `api-canary.${baseDomain}` : undefined,
    apiHost: apiDomain ?? `api-${safeStage}.${baseDomain}`,
    wildcardHost: `*.${baseDomain}`,
    wildcardPattern: `*.${baseDomain}/*`,
    /** Prod and staging attach predictable custom domains (`turbostart.dev` / `canary.turbostart.dev`). */
    attachCustomDomains: (production || staging) && !dev,
    /** Only production owns zone-wide wildcard edge routing and the shared Email Sending subdomain. */
    attachLiveDomains: production && !dev,
  };
});
