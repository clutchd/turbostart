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
  const safeStage = sanitizeStage(stage);
  const workerName = production ? "turbostart-router" : `turbostart-router-${safeStage}`;

  return {
    stage,
    safeStage,
    dev,
    production,
    baseDomain,
    workerName,
    apiHost: production ? `api.${baseDomain}` : `api-${safeStage}.${baseDomain}`,
    wildcardHost: `*.${baseDomain}`,
    wildcardPattern: `*.${baseDomain}/*`,
    /** Only production attaches custom domains and owns the zone-wide wildcard route. */
    attachLiveDomains: production && !dev,
  };
});
