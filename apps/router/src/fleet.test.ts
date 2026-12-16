import { expect, test } from "bun:test";
import type { KVNamespace } from "@cloudflare/workers-types";
import { T3_RELEASE } from "@turbostart/core";
import { runFleetBatch } from "./fleet.ts";
import { applyUpdate, providerUpdate, releaseDigest, serverUpdate } from "./server-updates.ts";
import { testDatabase } from "./test-database.ts";

async function fixture(count = 3) {
  const { sqlite, db } = testDatabase();
  const machines = Array.from({ length: count }, (_, index) => "host" + (100 + index));
  sqlite.exec(
    "INSERT INTO organizations(id,slug,name,kind,owner_email,created_at,updated_at) VALUES('org','team','team','business','test@example.invalid','now','now')",
  );
  sqlite.run(
    "INSERT INTO fleet_rollouts(id,release,digest,pilot,wake,state) VALUES('run',?,?,?,0,'running')",
    [serverUpdate.id, await releaseDigest(serverUpdate), machines[0]!],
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
  const installs: string[] = [];
  const checked = new Set<string>();
  const busy = new Set<string>();
  const sleeping = new Set<string>();
  const offline = new Set<string>();
  const kv = {
    get: async (key: string) => {
      const handle = key.slice(6);
      return { handle, orgSlug: "team", spriteName: "ts-" + handle, status: "active" };
    },
  } as unknown as KVNamespace;
  const sprites = {
    listSprites: async () =>
      machines.map((handle) => ({
        name: "ts-" + handle,
        status: sleeping.has(handle) ? ("suspended" as const) : ("running" as const),
        maxCpus: 4,
        maxRamGb: 4,
      })),
    createCheckpoint: async () => ({ id: "v9" }),
    restartService: async (name: string) => {
      if (!offline.has(name)) versions.set(name, T3_RELEASE);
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
          launcher: "t3 v" + (installs.includes(name) ? T3_RELEASE : version),
          busy: busy.has(name),
          providers: [],
        }),
      };
    },
  };
  const tick = async () => {
    await runFleetBatch({ db, kv, production: true, sprites });
    sqlite.exec("UPDATE fleet_rollouts SET next_batch_at=0");
  };
  const state = () => sqlite.query("SELECT state FROM fleet_rollouts").get();
  return { sqlite, versions, installs, busy, sleeping, offline, checked, sprites, tick, state };
}

test("100 targets advance from one pilot to five at a time, with overlapping ticks and no downgrades", async () => {
  const f = await fixture(100);
  try {
    f.versions.set("ts-host101", "0.2.0");
    await Promise.all([f.tick(), f.tick()]);
    expect(f.installs).toEqual(["ts-host100"]);
    await f.tick();
    expect(f.checked.size).toBe(6);
    expect(f.installs).not.toContain("ts-host101");
    for (let i = 0; i < 19; i++) await f.tick();
    expect(f.state()).toEqual({ state: "complete" });
    expect(f.checked.size).toBe(100);
    expect(new Set(f.installs).size).toBe(99);
    expect(f.installs.length).toBe(99);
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
  const f = await fixture();
  try {
    for (const status of ["custom", "ready"]) {
      const result = await applyUpdate(
        {
          ...f.sprites,
          exec: async () => ({
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              launcher: "t3 v0.1.15",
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
  } finally {
    f.sqlite.close();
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
