import { routeKeyForHandle, type TenantRouteRecord } from "@turbostart/core";
import type { ActiveSpritesClient, OnboardingDeps } from "./onboarding.ts";
import { isPublicDemoHandle } from "./routing.ts";
import { WorkerSpritesClient } from "./sprites-worker.ts";
import { Sprites2Client } from "./sprites2-worker.ts";

// For sensitive operations require the control plane and the edge route to agree.
export async function privateServerClient(
  deps: OnboardingDeps,
  slug: string,
  server: { handle: string; sprite_name: string; provider: string },
): Promise<ActiveSpritesClient | undefined> {
  if (isPublicDemoHandle(server.handle)) return;
  const route = await deps.kv.get<TenantRouteRecord>(routeKeyForHandle(server.handle), "json");
  if (
    !route ||
    route.publicDemo ||
    route.handle !== server.handle ||
    route.orgSlug !== slug ||
    route.spriteName !== server.sprite_name
  )
    return;
  if (server.provider === "fly-sprite-v2" && deps.sprites2ApiToken)
    return new Sprites2Client(deps.sprites2ApiToken);
  if (server.provider === "fly-sprite" && deps.flyApiToken)
    return new WorkerSpritesClient(deps.flyApiToken, deps.flyOrg);
}
