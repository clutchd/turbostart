import { expect, test } from "bun:test";
import type { KVNamespace } from "@cloudflare/workers-types";
import { T3_RELEASE } from "@turbostart/core";
import { drizzle } from "drizzle-orm/d1";
import { runFleetBatch } from "./fleet.ts";
import {
  applyUpdate,
  nativeUpdates,
  observeServerVersion,
  providerUpdate,
  releaseDigest,
  serverUpdate,
  sleepPolicy,
  standbyRelay,
  type Release,
} from "./server-updates.ts";
import { testDatabase, testKv } from "./test-database.ts";

async function fixture(count = 3, release: Release = serverUpdate) {
  const { sqlite, db } = testDatabase();
  const machines = Array.from({ length: count }, (_, index) => "host" + (100 + index));
  sqlite.exec(
    "INSERT INTO organizations(id,slug,name,kind,owner_email,created_at,updated_at) VALUES('org','team','team','business','test@example.invalid','now','now')",
  );
  sqlite.run(
    "INSERT INTO fleet_rollouts(id,release,digest,pilot,wake,state) VALUES('run',?,?,?,0,'running')",
    [release.id, await releaseDigest(release), machines[0]!],
  );
  for (const handle of machines) {
    sqlite.run(
      `INSERT INTO instances(id,handle,org_id,owner_email,display_name,provider,sprite_name,sprite_url,public_url,status,created_at,updated_at)
     VALUES(?,?,'org','test@example.invalid','test','fly-sprite-v2',?,'','', 'running','now','now')`,
      [handle, handle, "ts-" + handle],
    );
    sqlite.run(
      "INSERT INTO fleet_targets(rollout,instance,org,handle,sprite) VALUES('run',?,'org',?,?)",
      [handle, handle, "ts-" + handle],
    );
  }
  const versions = new Map<string, string>();
  const managed = new Set<string>();
  const installs: string[] = [];
  const checked = new Set<string>();
  const busy = new Set<string>();
  const sleeping = new Set<string>();
  const offline = new Set<string>();
  const routes = new Map<string, Record<string, string | boolean>>();
  for (const handle of machines) {
    routes.set("route:" + handle, {
      handle,
      orgSlug: "team",
      spriteName: "ts-" + handle,
      spriteUrl: `https://ts-${handle}.sprites.app`,
      originSecret: "secret-" + handle,
      status: "active",
      updatedAt: "now",
    });
  }
  const kvStub = {
    get: async (key: string, _type?: "json") => routes.get(key) ?? null,
    put: async (key: string, value: string) => {
      routes.set(key, JSON.parse(value));
    },
  };
  // SAFETY: fleet rollout tests only call kv.get(key, "json") and kv.put(key, value).
  const kv = kvStub as KVNamespace;
  const sleepInstalls: string[][] = [];
  const standbyInstalls: Array<{
    name: string;
    handle: string;
    domain: string;
    verify: boolean;
  }> = [];
  let badRelayHostFor: string | undefined;
  const sprites = {
    configureSleep: async (name: string, handle: string, domain: string, verify: boolean) => {
      if (!verify || offline.has(name)) throw Error("Registration failed");
      sleepInstalls.push([name, handle, domain]);
    },
    configureStandby: async (name: string, handle: string, domain: string, verify: boolean) => {
      if (offline.has(name)) throw Error("Standby setup failed");
      standbyInstalls.push({ name, handle, domain, verify });
      return {
        relayHost:
          badRelayHostFor === name
            ? "idle--ts-wrong--default--org.sprites.app"
            : `idle--${name}--default--org.sprites.app`,
      };
    },
    listSprites: async () =>
      machines.map((handle) => ({
        name: "ts-" + handle,
        status: sleeping.has(handle) ? ("suspended" as const) : ("running" as const),
        maxCpus: 4,
        maxRamGb: 4,
      })),
    createCheckpoint: async () => ({ id: "v9" }),
    restartService: async (name: string) => {
      if (offline.has(name)) return;
      if (release.kind === "launcher") managed.add(name);
      else versions.set(name, T3_RELEASE);
    },
    exec: async ({ name, cmd }: { name: string; cmd: readonly string[] }) => {
      const version = versions.get(name) ?? "0.1.15";
      if (cmd[0] === "bash") {
        if (cmd[5]) installs.push(name);
        return { exitCode: 0, stderr: "", stdout: cmd[5] ? "started" : "0" };
      }
      checked.add(name);
      return {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          version,
          launcher:
            "t3 v" +
            (installs.includes(name) && release.kind === "server" && !managed.has(name)
              ? T3_RELEASE
              : version),
          managed: managed.has(name),
          busy: busy.has(name),
          providers: [],
        }),
      };
    },
  };
  const tick = async () => {
    await runFleetBatch({ db, kv, production: true, tenantDomain: "example.test", sprites });
    sqlite.exec("UPDATE fleet_rollouts SET next_batch_at=0");
  };
  const state = () => sqlite.query("SELECT state FROM fleet_rollouts").get();
  return {
    sqlite,
    db,
    routes,
    managed,
    versions,
    sleepInstalls,
    standbyInstalls,
    setBadRelayHost(name: string) {
      badRelayHostFor = name;
    },
    installs,
    busy,
    sleeping,
    offline,
    checked,
    sprites,
    tick,
    state,
  };
}

test("targets advance from one pilot to five at a time, with overlapping ticks and no downgrades", async () => {
  const f = await fixture(12);
  try {
    f.versions.set("ts-host101", "0.2.0");
    await Promise.all([f.tick(), f.tick()]);
    expect(f.installs).toEqual(["ts-host100"]);
    await f.tick();
    expect(f.checked.size).toBe(6);
    expect(f.installs).not.toContain("ts-host101");
    for (let i = 0; i < 2; i++) await f.tick();
    expect(f.state()).toEqual({ state: "complete" });
    expect(f.checked.size).toBe(12);
    expect(new Set(f.installs).size).toBe(11);
    expect(f.installs.length).toBe(11);
    expect(
      f.sqlite.query("SELECT COUNT(*) AS n FROM fleet_targets WHERE state!='verified'").get(),
    ).toEqual({ n: 0 });
  } finally {
    f.sqlite.close();
  }
});

test("sleeping and busy targets stay pending, a failed health check stops further updates", async () => {
  const f = await fixture();
  try {
    f.sleeping.add("host100");
    await f.tick();
    expect(f.checked.size).toBe(0);
    f.busy.add("ts-host100");
    f.sqlite.exec("UPDATE fleet_rollouts SET wake=1;UPDATE fleet_targets SET updated_at=0");
    await f.tick();
    expect(f.installs).toEqual([]);
    f.busy.clear();
    f.sqlite.exec("UPDATE fleet_targets SET updated_at=0");
    await f.tick();
    f.offline.add("ts-host101");
    await f.tick();
    await f.tick();
    expect(f.state()).toEqual({ state: "paused" });
    expect(f.checked.has("ts-host102")).toBe(false);
    expect(
      f.sqlite.query("SELECT checkpoint,state FROM fleet_targets WHERE instance='host101'").get(),
    ).toEqual({ checkpoint: "v9", state: "failed" });
  } finally {
    f.sqlite.close();
  }
});

test.each([
  "UPDATE fleet_rollouts SET digest='changed'",
  "UPDATE instances SET sprite_name='ts-replaced' WHERE id='host100'",
  "UPDATE organizations SET slug='other'",
  "UPDATE fleet_targets SET state='working',updated_at=0",
])("stop before VM access on changed identity, patch or lost worker: %s", async (sql) => {
  const f = await fixture();
  try {
    f.sqlite.exec(sql);
    await f.tick();
    expect(f.state()).toEqual({ state: "paused" });
    expect(f.checked.size).toBe(0);
  } finally {
    f.sqlite.close();
  }
});

test("provider repair refuses custom installations and never touches a working one", async () => {
  for (const status of ["custom", "ready"]) {
    const result = await applyUpdate(
      {
        configureSleep: async () => {},
        configureStandby: async () => ({ relayHost: "" }),
        createCheckpoint: async () => ({ id: "v9" }),
        restartService: async () => {},
        exec: async () => ({
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            launcher: "t3 v0.1.15",
            managed: false,
            version: "0.1.15",
            busy: false,
            providers: [status, "ready"],
          }),
        }),
      },
      "ts-host100",
      providerUpdate,
      async () => {
        throw Error("unexpected checkpoint");
      },
    );
    expect(result.status).toBe(status === "custom" ? "failed" : "verified");
  }
});

test("a new active turn defers restart and the next attempt uses the staged release", async () => {
  const f = await fixture(1);
  try {
    const original = f.sprites.exec;
    f.sprites.exec = async (input) => {
      if (input.cmd[0] === "bash" && input.cmd[5]) f.busy.add(input.name);
      return original(input);
    };
    await f.tick();
    expect(f.installs.length).toBe(1);
    expect(f.versions.size).toBe(0);
    expect(f.sqlite.query("SELECT state FROM fleet_targets").get()).toEqual({ state: "busy" });
    f.busy.clear();
    f.sqlite.run("UPDATE fleet_targets SET updated_at=0");
    await f.tick();
    expect(f.installs.length).toBe(1);
    expect(f.state()).toEqual({ state: "complete" });
  } finally {
    f.sqlite.close();
  }
});

test("launcher rollout keeps each server version, skips enabled servers and requires the capability after restart", async () => {
  const f = await fixture(3, nativeUpdates);
  try {
    f.managed.add("ts-host101");
    f.offline.add("ts-host102");
    await f.tick();
    expect(f.managed.has("ts-host100")).toBe(true);
    expect(f.sqlite.query("SELECT t3_version FROM instances WHERE handle='host100'").get()).toEqual(
      { t3_version: "t3 v0.1.15" },
    );
    await f.tick();
    expect(f.installs).toEqual(["ts-host100", "ts-host102"]);
    expect(f.state()).toEqual({ state: "paused" });
  } finally {
    f.sqlite.close();
  }
});

test("a hosted update prepares the exact release, rechecks for work and lets T3 do its own restart", async () => {
  const f = await fixture(1);
  try {
    const name = "ts-host100";
    f.managed.add(name);
    const commands: string[] = [];
    const exec = f.sprites.exec;
    f.sprites.restartService = async () => {
      throw Error("unexpected outer restart");
    };
    f.sprites.exec = async (input) => {
      const script = input.cmd[5];
      if (input.cmd[0] === "bash" && script) {
        commands.push(script);
        if (commands.length === 1) f.busy.add(name);
        if (script === serverUpdate.activate) f.versions.set(name, T3_RELEASE);
      }
      return exec(input);
    };
    await f.tick();
    expect(commands).toEqual([serverUpdate.prepare]);
    expect(f.versions.has(name)).toBe(false);
    f.busy.clear();
    f.sqlite.exec("UPDATE fleet_targets SET updated_at=0");
    await f.tick();
    expect(commands.slice(1)).toEqual([serverUpdate.prepare, serverUpdate.activate]);
    expect(f.state()).toEqual({ state: "complete" });
  } finally {
    f.sqlite.close();
  }
});

test("a reconnect updates only the matching server and ready session from the public version field", async () => {
  const f = await fixture(2);
  try {
    f.sqlite
      .exec(`INSERT INTO onboarding_sessions(id,access_token,handle,display_name,owner_email,org_slug,status,sprite_name,created_at,updated_at)
      VALUES('one','unused','host100','test','test@example.invalid','team','ready','ts-host100','now','now')`);
    const route = { handle: "host100", spriteName: "ts-host100", orgSlug: "team" };
    const description = (serverVersion: string) => {
      const body = JSON.stringify({
        serverVersion,
        capabilities: { serverSelfUpdate: "boot-service" },
      });
      return new Response(body, {
        headers: { "content-type": "application/json", "content-length": String(body.length) },
      });
    };
    await observeServerVersion(
      f.db,
      { ...route, spriteName: "ts-host101" },
      description(T3_RELEASE),
    );
    await observeServerVersion(f.db, route, description("invalid"));
    expect(f.sqlite.query("SELECT COUNT(t3_version) AS n FROM instances").get()).toEqual({ n: 0 });
    const payload = await description(T3_RELEASE).text();
    const stream = (body: string) =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const part of [body.slice(0, 10), body.slice(10)]) {
              controller.enqueue(new TextEncoder().encode(part));
            }
            controller.close();
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    await observeServerVersion(f.db, route, stream(payload.padEnd(16385)));
    expect(f.sqlite.query("SELECT COUNT(t3_version) AS n FROM instances").get()).toEqual({ n: 0 });
    const response = stream(payload);
    expect(response.headers.has("content-length")).toBe(false);
    await observeServerVersion(f.db, route, response);
    expect(await response.text()).toBe(payload);
    for (const table of ["instances", "onboarding_sessions"]) {
      expect(
        f.sqlite.query("SELECT t3_version FROM " + table + " WHERE t3_version IS NOT NULL").all(),
      ).toEqual([{ t3_version: "t3 v" + T3_RELEASE }]);
    }
  } finally {
    f.sqlite.close();
  }
});

test("the sleep patch waits for work, verifies the target, and never restarts T3", async () => {
  const f = await fixture(2, sleepPolicy);
  try {
    f.busy.add("ts-host100");
    await f.tick();
    expect(f.sleepInstalls).toEqual([]);
    f.busy.clear();
    f.sqlite.exec("UPDATE fleet_targets SET updated_at=0");
    await f.tick();
    expect(f.sleepInstalls).toEqual([["ts-host100", "host100", "example.test"]]);
    f.offline.add("ts-host101");
    await f.tick();
    expect(f.state()).toEqual({ state: "paused" });
    expect(f.versions.size).toBe(0);
    expect(f.installs).toEqual([]);
  } finally {
    f.sqlite.close();
  }
});

test("the standby rollout writes sprite-scoped standby KV without touching route:<handle> or restarting T3", async () => {
  const f = await fixture(2, standbyRelay);
  try {
    f.busy.add("ts-host100");
    await f.tick();
    expect(f.standbyInstalls).toEqual([]);
    f.busy.clear();
    f.sqlite.exec("UPDATE fleet_targets SET updated_at=0");
    // Simulate a concurrent billing suspension arriving while configureStandby runs.
    const origStandby = f.sprites.configureStandby;
    f.sprites.configureStandby = async (name, handle, domain, verify) => {
      const res = await origStandby(name, handle, domain, verify);
      if (handle === "host100") {
        f.routes.set("route:host100", {
          ...f.routes.get("route:host100")!,
          status: "suspended",
        });
      }
      return res;
    };
    await f.tick();
    expect(f.standbyInstalls).toEqual([
      { name: "ts-host100", handle: "host100", domain: "example.test", verify: true },
    ]);
    expect(f.routes.get("standby:ts-host100")?.relayHost).toBe(
      "idle--ts-host100--default--org.sprites.app",
    );
    // Billing suspension on route:host100 must NEVER be overwritten by the rollout.
    expect(f.routes.get("route:host100")?.status).toBe("suspended");
    // Reject a mismatched relayHost on host101 without writing it to KV.
    f.setBadRelayHost("ts-host101");
    await f.tick();
    expect(f.state()).toEqual({ state: "paused" });
    expect(f.routes.get("standby:ts-host101")).toBeUndefined();
    expect(f.versions.size).toBe(0);
    expect(f.installs).toEqual([]);
  } finally {
    f.sqlite.close();
  }
});

test("runFleetBatch claim query uses the fleet_one_open partial index", async () => {
  const { sqlite, binding } = testDatabase();
  try {
    const queries: string[] = [];
    const db = drizzle(binding, {
      logger: {
        logQuery(query) {
          queries.push(query);
        },
      },
    });
    const { kv } = testKv();
    await runFleetBatch({
      db,
      kv,
      production: true,
      tenantDomain: "example.test",
      sprites: {
        listSprites: async () => [],
        exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        restartService: async () => {},
        createCheckpoint: async () => ({ id: "v0" }),
        configureSleep: async () => {},
      },
    });
    const claimSql = queries.find((q) => /^update\s+"fleet_rollouts"/i.test(q));
    expect(claimSql).toBeDefined();
    if (!claimSql) throw new Error("Expected runFleetBatch to execute UPDATE fleet_rollouts");
    const plan = sqlite
      .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${claimSql}`)
      .all()
      .map((row) => row.detail);
    expect(plan.some((detail) => detail.includes("USING INDEX fleet_one_open"))).toBe(true);
  } finally {
    sqlite.close();
  }
});
