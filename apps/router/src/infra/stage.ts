import { validateManagedHandle } from "@turbostart/core";
import * as Alchemy from "alchemy";
import type { Output } from "alchemy/Output";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export class ProtectedApi extends Context.Service<ProtectedApi, Output<string>>()(
  "turbostart/ProtectedApi",
) {}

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
  const canary = stage === "staging" || stage === "canary";
  const safeStage = sanitizeStage(stage);
  const workerName = production ? "turbostart-router" : `turbostart-router-${safeStage}`;
  const webWorkerName = production ? "turbostart-web" : `turbostart-web-${safeStage}`;
  const webDomain = production ? baseDomain : canary ? `canary.${baseDomain}` : undefined;
  const apiDomain = production
    ? `api.${baseDomain}`
    : canary
      ? `api.canary.${baseDomain}`
      : undefined;

  const handles = canary
    ? (yield* Config.String("CANARY_SERVER_HANDLES").pipe(Config.withDefault("")))
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean)
    : [];
  const canaryServers = [...new Set(handles)].map((handle) => {
    const checked = validateManagedHandle(handle);
    if (!checked.ok) throw new Error(`Invalid Canary server handle: ${checked.reason}`);
    return { handle, hostname: `${handle}.${webDomain}` };
  });

  return {
    stage,
    canaryServers,
    hostedWeb:
      (production || canary) && !dev
        ? yield* Config.Literals(["off", "stock", "notes"], "T3_WEB_UPDATES").pipe(
            Config.withDefault("notes"),
          )
        : ("off" as const),
    safeStage,
    dev,
    production,
    canary,
    baseDomain,
    workerName,
    webWorkerName,
    webDomain,
    apiDomain,
    legacyApiDomain: canary ? `api-canary.${baseDomain}` : undefined,
    apiHost: apiDomain ?? `api-${safeStage}.${baseDomain}`,
    wildcardHost: `*.${baseDomain}`,
    wildcardPattern: `*.${baseDomain}/*`,
    /** Prod and canary attach predictable custom domains (`turbostart.dev` / `canary.turbostart.dev`). */
    attachCustomDomains: (production || canary) && !dev,
    /** Only production owns zone-wide wildcard edge routing and the shared Email Sending subdomain. */
    attachLiveDomains: production && !dev,
  };
});
