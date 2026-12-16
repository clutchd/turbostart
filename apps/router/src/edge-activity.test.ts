import { Database, type SQLQueryBindings } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import type * as cf from "@cloudflare/workers-types";
import { sha256Hex } from "./auth.ts";
import { handleControlRequest } from "./control-api.ts";
import {
  classifyEdgeConnectionEvent,
  extractEdgeMetadata,
  listRecentEdgeConnections,
  recordEdgeConnectionEvent,
  summarizeUserAgent,
} from "./edge-activity.ts";

function makeDb() {
  const sqlite = new Database(":memory:");
  const dir = resolve(import.meta.dir, "../../../migrations");
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    sqlite.exec(readFileSync(resolve(dir, file), "utf8"));
  }
  const db = {
    batch: async (items: { run: () => unknown }[]) =>
      sqlite.transaction(() => items.map((i) => i.run()))(),
    prepare(sql: string) {
      const query = sqlite.query(sql);
      const bind = (...args: SQLQueryBindings[]) => ({
        first: async () => query.get(...args),
        all: async () => ({ results: query.all(...args) }),
        run: () => ({ meta: { changes: query.run(...args).changes } }),
      });
      return { ...bind(), bind };
    },
  } as unknown as cf.D1Database;
  return { sqlite, db };
}

test("classifies edge connection events and extracts coarse metadata without storing secrets", () => {
  expect(classifyEdgeConnectionEvent("/ws", "GET", 101)).toBe("ws_connect");
  expect(classifyEdgeConnectionEvent("/ws", "GET", 401)).toBeNull();
  expect(classifyEdgeConnectionEvent("/api/auth/browser-session", "POST", 200)).toBe(
    "browser_pair",
  );
  expect(classifyEdgeConnectionEvent("/api/auth/browser-session", "POST", 401)).toBeNull();
  expect(classifyEdgeConnectionEvent("/oauth/token", "POST", 200)).toBe("token_exchange");
  expect(classifyEdgeConnectionEvent("/assets/app.js", "GET", 200)).toBeNull();

  expect(
    summarizeUserAgent(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    ),
  ).toBe("Chrome on macOS");
  expect(summarizeUserAgent("T3Code/0.1.16 CFNetwork/1568 Darwin/24.0.0")).toBe("T3 Code");

  const req = new Request("https://josh.turbostart.dev/ws?wsTicket=secret-ticket", {
    headers: {
      "cf-connecting-ip": "198.51.100.77",
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    },
  });
  Object.defineProperty(req, "cf", {
    value: {
      country: "US",
      city: "San Francisco",
      asn: 13335,
      asOrganization: "Cloudflare, Inc.",
    },
  });

  expect(extractEdgeMetadata(req)).toEqual({
    clientIp: "198.51.100.77",
    country: "US",
    city: "San Francisco",
    asn: 13335,
    asOrganization: "Cloudflare, Inc.",
    clientSummary: "Chrome on Windows",
  });
});

test("records, prunes, and returns recent edge activity in Connections even while a server sleeps", async () => {
  const { sqlite, db } = makeDb();
  const now = new Date("2026-12-16T12:00:00Z");
  const req = new Request("https://josh.turbostart.dev/ws", {
    headers: {
      "cf-connecting-ip": "203.0.113.25",
      "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1",
    },
  });
  Object.defineProperty(req, "cf", {
    value: { country: "US", city: "Oakland", asn: 7922, asOrganization: "Comcast Cable" },
  });

  // Insert an expired event (35 days old) and a current event to verify retention pruning.
  await recordEdgeConnectionEvent(
    db,
    "josh",
    req,
    "browser_pair",
    new Date("2026-11-01T00:00:00Z"),
  );
  await recordEdgeConnectionEvent(db, "josh", req, "ws_connect", now);

  const recent = await listRecentEdgeConnections(db, "josh");
  expect(recent).toHaveLength(1);
  expect(recent[0]).toMatchObject({
    eventType: "ws_connect",
    clientIp: "203.0.113.25",
    country: "US",
    city: "Oakland",
    asn: 7922,
    asOrganization: "Comcast Cable",
    clientSummary: "Safari on iOS",
  });

  // Verify the Connections endpoint returns recentActivity without waking a sleeping Sprite.
  sqlite.exec(`
    INSERT INTO organizations (id,slug,name,kind,owner_email,created_at,updated_at)
    VALUES ('org1','city','City','business','owner@example.org','now','now');
    INSERT INTO accounts (id,email,created_at,updated_at)
    VALUES ('acc1','owner@example.org','now','now');
    INSERT INTO account_sessions (id,account_id,token_hash,expires_at,created_at,last_seen_at)
    VALUES ('sess1','acc1','${await sha256Hex("owner-cookie")}','2099-01-01','now','now');
    INSERT INTO members (id,org_id,email,role,created_at)
    VALUES ('m1','org1','owner@example.org','owner','now');
    INSERT INTO instances (id,org_id,owner_email,handle,display_name,provider,sprite_name,sprite_url,public_url,status,created_at,updated_at)
    VALUES ('inst1','org1','owner@example.org','josh','Josh','fly-sprite-v2','ts-josh','https://ts-josh.sprites.app','https://josh.turbostart.dev','sleeping','now','now');
  `);

  const originalFetch = globalThis.fetch;
  let execCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/sprites/ts-josh") {
      return Response.json({ id: "s1", name: "ts-josh", status: "suspended" });
    }
    execCalls++;
    throw new Error("Should not wake sleeping Sprite");
  }) as typeof fetch;

  try {
    const res = await handleControlRequest(
      new Request("https://api.turbostart.dev/api/servers/josh/connections", {
        method: "POST",
        headers: {
          origin: "https://turbostart.dev",
          cookie: "turbostart_session=owner-cookie",
          "content-type": "application/json",
        },
        body: JSON.stringify({ serverId: "inst1", wake: false }),
      }),
      {
        db,
        kv: {
          get: async () => ({
            handle: "josh",
            orgSlug: "city",
            spriteName: "ts-josh",
            spriteUrl: "https://ts-josh.sprites.app",
            status: "active",
            updatedAt: "now",
          }),
        } as unknown as cf.KVNamespace,
        adminToken: "admin",
        sprites2ApiToken: "s2",
        stage: "prod",
        baseDomain: "turbostart.dev",
      },
    );
    expect(res.status).toBe(200);
    expect(execCalls).toBe(0);
    const body = (await res.json()) as {
      connections: unknown;
      recentActivity: Array<{ clientIp: string; city: string }>;
    };
    expect(body.connections).toBeNull();
    expect(body.recentActivity).toHaveLength(1);
    expect(body.recentActivity[0]).toMatchObject({
      clientIp: "203.0.113.25",
      city: "Oakland",
    });
  } finally {
    globalThis.fetch = originalFetch;
    sqlite.close();
  }
});
