import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { provisionInstance, teardownInstance } from "./provisioner.ts";
import { RouterClient, RouterClientDryRun } from "./router-client.ts";
import { SpritesApiError, SpritesClient, SpritesClientDryRun } from "./sprites.ts";

test("provisionInstance registers the route, mints a pairing link, and records a provision event", async () => {
  const recordedRoutes: Array<{ handle: string; orgSlug: string; spriteUrl: string }> = [];
  const recordedEvents: Array<string> = [];

  const spyRouter = Layer.succeed(
    RouterClient,
    RouterClient.of({
      upsertRoute: (input) => {
        recordedRoutes.push({
          handle: input.handle,
          orgSlug: input.orgSlug,
          spriteUrl: input.spriteUrl,
        });
        return Effect.succeed({
          handle: input.handle,
          orgSlug: input.orgSlug,
          spriteName: input.spriteName,
          spriteUrl: input.spriteUrl,
          status: "active",
          updatedAt: new Date().toISOString(),
        });
      },
      deleteRoute: () => Effect.void,
      registerOrgInstance: () => Effect.void,
      recordHealthEvent: (_handle, event) => {
        recordedEvents.push(event.eventType);
        return Effect.void;
      },
    }),
  );

  const result = await Effect.runPromise(
    provisionInstance({
      handle: "alexops",
      displayName: "Alex Ops",
      userEmail: "alex@acme.example",
      orgSlug: "acme",
      requestT3Connect: true,
    }).pipe(Effect.provide(Layer.mergeAll(SpritesClientDryRun, spyRouter))),
  );

  expect(result.baselineCheckpointId).toBe("v1-dryrun");
  expect(result.pairing.mobileAppLink).toBe("t3code://connections/new");
  expect(result.pairing.pairUrl).toContain("#token=");
  expect(result.t3Connect?.code).toBe("DRY-1234");
  expect(recordedRoutes).toEqual([
    {
      handle: "alexops",
      orgSlug: "acme",
      spriteUrl: "https://ts-alexops-dryrun.sprites.app",
    },
  ]);
  expect(recordedEvents).toContain("provision");
});

test("provisionInstance rejects reserved subdomains before touching Fly or Cloudflare", async () => {
  let touchedSprite = false;
  const spySprites = Layer.succeed(
    SpritesClient,
    SpritesClient.of({
      ensureSprite: () => {
        touchedSprite = true;
        return Effect.die("should not be called");
      },
      getSprite: () => Effect.succeed(undefined),
      deleteSprite: () => Effect.void,
      writeFile: () => Effect.void,
      exec: () => Effect.succeed({ stdout: "", stderr: "", exitCode: 0 }),
      putService: () => Effect.void,
      restartService: () => Effect.void,
      createCheckpoint: () => Effect.succeed({ id: "v1" }),
      listCheckpoints: () => Effect.succeed([]),
      restoreCheckpoint: () => Effect.void,
    }),
  );

  const exit = await Effect.runPromiseExit(
    provisionInstance({
      handle: "api",
      displayName: "Reserved",
      userEmail: "test@example.com",
    }).pipe(Effect.provide(Layer.mergeAll(spySprites, RouterClientDryRun))),
  );

  expect(exit._tag).toBe("Failure");
  expect(touchedSprite).toBe(false);
});

test("teardown completes route deletion even if sprite deletion fails immediately", async () => {
  let routeDeleted = false;
  const slowRouter = Layer.succeed(
    RouterClient,
    RouterClient.of({
      upsertRoute: () => Effect.die("unused"),
      registerOrgInstance: () => Effect.die("unused"),
      deleteRoute: () =>
        Effect.sleep("30 millis").pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              routeDeleted = true;
            }),
          ),
        ),
      recordHealthEvent: () => Effect.void,
    }),
  );
  const failingSprites = Layer.succeed(
    SpritesClient,
    SpritesClient.of({
      ensureSprite: () => Effect.die("unused"),
      getSprite: () => Effect.succeed(undefined),
      deleteSprite: (spriteName) =>
        Effect.fail(
          new SpritesApiError({ operation: "deleteSprite", spriteName, detail: "boom" }),
        ),
      writeFile: () => Effect.void,
      exec: () => Effect.succeed({ stdout: "", stderr: "", exitCode: 0 }),
      putService: () => Effect.void,
      restartService: () => Effect.void,
      createCheckpoint: () => Effect.succeed({ id: "v1" }),
      listCheckpoints: () => Effect.succeed([]),
      restoreCheckpoint: () => Effect.void,
    }),
  );

  const exit = await Effect.runPromiseExit(
    teardownInstance("jake-ops").pipe(Effect.provide(Layer.mergeAll(failingSprites, slowRouter))),
  );
  expect(exit._tag).toBe("Failure");
  expect(routeDeleted).toBe(true);
});
