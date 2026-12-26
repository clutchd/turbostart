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
import { makeRouterClientLive, RouterClient, RouterClientDryRun } from "./router-client.ts";
import { SpritesClient, SpritesClientDryRun } from "./sprites.ts";

const dryLayer = Layer.mergeAll(SpritesClientDryRun, RouterClientDryRun);

describe("turbostart Fly Sprites provisioner", () => {
  test("provisions Sprite, takes baseline checkpoint, registers route, and mints official T3 pairing link", async () => {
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
        teardownInstance: (handle) => Effect.succeed({ handle, spriteName: `ts-${handle}` }),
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

  test("teardown delegates to control-plane teardown and surfaces failures without dropping routes directly", async () => {
    const originalFetch = globalThis.fetch;
    const calls: Array<string> = [];
    let shouldFail = false;

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input.toString(), init);
        const url = new URL(request.url);
        calls.push(`${request.method} ${url.pathname}`);
        if (request.method === "DELETE" && url.pathname === "/api/instances/alice/teardown") {
          if (shouldFail) {
            return Response.json(
              { error: "Failed to delete server sprite; database records were preserved." },
              { status: 502 },
            );
          }
          return Response.json({
            tornDown: true,
            handle: "alice",
            spriteName: "ts-alice-1234abcd",
          });
        }
        if (request.method === "POST" && url.pathname === "/api/instances/alice/events") {
          return Response.json({ id: "ev-1", handle: "alice", createdAt: "now" }, { status: 201 });
        }
        throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
      },
      { preconnect: originalFetch.preconnect },
    );

    const liveRouter = makeRouterClientLive({
      apiUrl: "https://api.example.invalid",
      adminToken: "fixture-admin",
    });

    try {
      const tornDown = await Effect.runPromise(
        teardownInstance("alice").pipe(Effect.provide(liveRouter)),
      );
      expect(tornDown).toEqual({
        handle: "alice",
        spriteName: "ts-alice-1234abcd",
        deleted: true,
      });
      expect(calls).toEqual([
        "DELETE /api/instances/alice/teardown",
        "POST /api/instances/alice/events",
      ]);

      calls.length = 0;
      shouldFail = true;
      const failed = await Effect.runPromiseExit(
        teardownInstance("alice").pipe(Effect.provide(liveRouter)),
      );
      expect(failed._tag).toBe("Failure");
      expect(calls).toEqual(["DELETE /api/instances/alice/teardown"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
