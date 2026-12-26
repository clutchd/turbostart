import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  createSnapshot,
  healthCheck,
  provisionInstance,
  restartT3,
  rollbackSnapshot,
  teardownInstance,
  updateT3,
} from "./provisioner.ts";
import { RouterClient, RouterClientDryRun } from "./router-client.ts";
import { SpritesApiError, SpritesClient, SpritesClientDryRun } from "./sprites.ts";

const dryLayer = Layer.mergeAll(SpritesClientDryRun, RouterClientDryRun);

describe("turbostart Fly Sprites provisioner", () => {
  test("provisions Sprite, takes baseline checkpoint, registers route, and mints official T3 pairing link", async () => {
    const recordedRoutes: Array<{ handle: string; orgSlug: string; spriteUrl: string }> = [];
    const recordedEvents: Array<string> = [];

    const spyRouter = Layer.succeed(
      RouterClient,
      RouterClient.of({
        getRoute: () => Effect.succeed(undefined),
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

    expect(result.handle).toBe("alexops");
    expect(result.orgSlug).toBe("acme");
    expect(result.spriteName).toBe("ts-alexops");
    expect(result.publicUrl).toBe("https://alexops.turbostart.dev");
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

  test("rejects reserved subdomains before touching Fly or Cloudflare", async () => {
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

  test("supports self-service health check, restart, update, checkpoint, rollback, and teardown", async () => {
    const health = await Effect.runPromise(healthCheck("jake-ops").pipe(Effect.provide(dryLayer)));
    expect(health.t3Healthy).toBe(true);

    const restarted = await Effect.runPromise(restartT3("jake-ops").pipe(Effect.provide(dryLayer)));
    expect(restarted.t3Healthy).toBe(true);

    const updated = await Effect.runPromise(updateT3("jake-ops").pipe(Effect.provide(dryLayer)));
    expect(updated.health.t3Healthy).toBe(true);

    const snap = await Effect.runPromise(
      createSnapshot({ handle: "jake-ops", comment: "before experiment" }).pipe(
        Effect.provide(dryLayer),
      ),
    );
    expect(snap.checkpoint.id).toBe("v1-dryrun");

    const rolledBack = await Effect.runPromise(
      rollbackSnapshot({ handle: "jake-ops", checkpointId: snap.checkpoint.id }).pipe(
        Effect.provide(dryLayer),
      ),
    );
    expect(rolledBack.restoredCheckpointId).toBe("v1-dryrun");
    expect(rolledBack.health.t3Healthy).toBe(true);

    const tornDown = await Effect.runPromise(
      teardownInstance("jake-ops").pipe(Effect.provide(dryLayer)),
    );
    expect(tornDown.deleted).toBe(true);
  });

  test("teardown deletes the route's real sprite name before deleting the route, and preserves the route if sprite deletion fails", async () => {
    const events: Array<string> = [];
    const routeRecord = {
      handle: "alice",
      orgSlug: "acme",
      spriteName: "ts-alice-1234abcd",
      spriteUrl: "https://ts-alice-1234abcd.sprites.app",
      status: "active" as const,
      updatedAt: new Date().toISOString(),
    };

    const router = Layer.succeed(
      RouterClient,
      RouterClient.of({
        getRoute: () => Effect.succeed(routeRecord),
        upsertRoute: () => Effect.die("unused"),
        deleteRoute: (handle) =>
          Effect.sync(() => {
            events.push(`deleteRoute:${handle}`);
          }),
        registerOrgInstance: () => Effect.die("unused"),
        recordHealthEvent: () => Effect.void,
      }),
    );

    const okSprites = Layer.succeed(
      SpritesClient,
      SpritesClient.of({
        ensureSprite: () => Effect.die("unused"),
        getSprite: () => Effect.succeed(undefined),
        deleteSprite: (name) =>
          Effect.sync(() => {
            events.push(`deleteSprite:${name}`);
          }),
        writeFile: () => Effect.void,
        exec: () => Effect.succeed({ stdout: "", stderr: "", exitCode: 0 }),
        putService: () => Effect.void,
        restartService: () => Effect.void,
        createCheckpoint: () => Effect.succeed({ id: "v1" }),
        listCheckpoints: () => Effect.succeed([]),
        restoreCheckpoint: () => Effect.void,
      }),
    );

    const tornDown = await Effect.runPromise(
      teardownInstance("alice").pipe(Effect.provide(Layer.mergeAll(okSprites, router))),
    );
    expect(tornDown.spriteName).toBe("ts-alice-1234abcd");
    expect(events).toEqual(["deleteSprite:ts-alice-1234abcd", "deleteRoute:alice"]);

    events.length = 0;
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

    const failed = await Effect.runPromiseExit(
      teardownInstance("alice").pipe(Effect.provide(Layer.mergeAll(failingSprites, router))),
    );
    expect(failed._tag).toBe("Failure");
    expect(events).toEqual([]);
  });
});
