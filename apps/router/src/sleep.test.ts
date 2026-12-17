import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { KVNamespace } from "@cloudflare/workers-types";
import { TURBOSTART_KEEPALIVE_SCRIPT } from "./blueprint.ts";
import { registerWake, wakeScheduledServers } from "./scheduled-wakes.ts";
import { Sprites2Client } from "./sprites2-worker.ts";
import { testDatabase } from "./test-database.ts";

test("the guest reads T3 v2 work and the next timed task without reading task contents", () => {
  const test = Bun.spawnSync(
    [
      "python3",
      "-I",
      "-c",
      TURBOSTART_KEEPALIVE_SCRIPT.replace('if __name__ == "__main__":', "if False:") +
        `
db = sqlite3.connect(":memory:")
db.executescript("""
CREATE TABLE orchestration_v2_projection_runs(status TEXT);
CREATE TABLE orchestration_v2_projection_threads(deleted_at TEXT,archived_at TEXT,payload_json TEXT);
CREATE TABLE workflow_runs(status TEXT, ended_at TEXT);
CREATE TABLE scheduled_tasks(enabled INTEGER, next_run_at TEXT, last_run_status TEXT);
CREATE TABLE scheduled_task_webhook_pending(state TEXT,due_at INTEGER);
INSERT INTO scheduled_tasks VALUES (1,'2029-12-31T00:02:00.000Z','idle'), (0,'2030-01-01T00:02:00.000Z','idle'), (1,NULL,'idle'),
 (1,'2030-01-01T00:04:00.000Z','idle'), (1,'2030-01-01T00:06:00.000Z','idle');
""")
now=1893456000
assert work_state(db,now) == (False, now + 240)
db.execute("INSERT INTO orchestration_v2_projection_runs VALUES ('running')")
assert work_state(db,now)[0]
db.execute("UPDATE orchestration_v2_projection_runs SET status='completed'")
db.execute("UPDATE scheduled_tasks SET last_run_status='running' WHERE next_run_at LIKE '%04:00.000Z'")
assert work_state(db,now) == (True, now + 360)
db.execute("DELETE FROM scheduled_tasks")
db.execute("INSERT INTO scheduled_task_webhook_pending VALUES ('pending',1893456120000)")
assert work_state(db,now) == (False, now + 120)
db.execute("DELETE FROM scheduled_task_webhook_pending")
assert work_state(db,now) == (False, None)
db.execute("INSERT INTO orchestration_v2_projection_threads VALUES(NULL,NULL,?)", ('{"pullRequests":[{"watch":{"checksPending":true}}]}',))
assert work_state(db,now)[0]
db.execute("UPDATE orchestration_v2_projection_threads SET archived_at='then'")
assert not work_state(db,now)[0]
`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(test.stderr.toString()).toBe("");
  expect(test.exitCode).toBe(0);
});

test("sleep holds for work or an unacknowledged deadline, then stops renewing on idle", () => {
  const guest = Bun.spawnSync(
    [
      "python3",
      "-I",
      "-c",
      TURBOSTART_KEEPALIVE_SCRIPT.replace('if __name__ == "__main__":', "if False:") +
        `
sys.argv = ["agent","alpha","example.invalid"]
T3_DB_PATH = "/dev/null"
class Finished(Exception): pass
t = 0
schedules = [(False,900),(False,900),(False,950),(False,900),(False,150),(True,None),(False,None)]
reports,holds = [],[]
def confirm(handle,domain,due,now):
    reports.append(due)
    return due != 950
def next_tick(seconds):
    global t
    t += 1
    if t == len(schedules):raise Finished()
time.time = lambda: t*POLL_SECONDS
time.sleep = next_tick
process_ticks = lambda: {}
read_work = lambda: schedules[t]
publish = confirm
keep_awake = lambda: holds.append(t)
try:main()
except Finished:pass
assert reports == [900,950,900,150,None],reports
assert holds == [2,4,5],holds
`,
    ],
    { stderr: "pipe" },
  );
  expect(guest.stderr.toString()).toBe("");
  expect(guest.exitCode).toBe(0);
});

const now = 1893456000;
function fixture() {
  const { db, sqlite } = testDatabase();
  sqlite.exec(`
  INSERT INTO organizations(id,slug,name,kind,owner_email,created_at,updated_at)
    VALUES ('o','team','team','business','test@example.invalid','now','now');
  INSERT INTO instances(id,handle,org_id,owner_email,display_name,provider,sprite_name,sprite_url,public_url,status,created_at,updated_at)
    VALUES('test','alpha','o','test@example.invalid','test','fly-sprite-v2','ts-alpha','','','sleeping','now','now');`);
  const route = {
    handle: "alpha",
    orgSlug: "team",
    spriteName: "ts-alpha",
    originSecret: "secret",
    status: "active",
  };
  const kvStub = {
    get: async (key: string, _type?: "json") => (key === "route:alpha" ? route : null),
  };
  // SAFETY: scheduled wake tests only call kv.get(key, "json") to look up the alpha route.
  const kv = kvStub as KVNamespace;
  const wakes: string[] = [];
  const ctx = {
    db,
    kv,
    production: true,
    sprites: {
      async startSprite(name: string) {
        wakes.push(name);
      },
    },
  };
  const report = async (due: number, ts = now, secret = route.originSecret) => {
    const payload = "alpha " + ts + " " + due;
    const sig = createHmac("sha256", secret)
      .update("wake-v1 " + payload)
      .digest("hex");
    const req = new Request("https://api.example.invalid/api/hosting/next-wake", {
      method: "POST",
      headers: { "x-turbostart-wake": payload + " " + sig },
    });
    return (await registerWake(req, ctx, now)).status;
  };
  return {
    ctx,
    route,
    wakes,
    report,
    sqlite,
    tick: (time: number) => wakeScheduledServers(ctx, time),
  };
}

test("only a signed, fresh deadline wakes its own server once, even with overlapping ticks", async () => {
  const f = fixture();
  try {
    expect(await f.report(now + 600, now, "wrong")).toBe(404);
    expect(await f.report(now + 600, now - 300)).toBe(404);
    expect(await f.report(now + 600)).toBe(204);
    await f.tick(now + 509);
    expect(f.wakes).toEqual([]);
    await Promise.all([f.tick(now + 510), f.tick(now + 510)]);
    await f.tick(now + 610);
    expect(f.wakes).toEqual(["ts-alpha"]);
  } finally {
    f.sqlite.close();
  }
});

test("cancellation survives replay and a replacement, billing hold or wrong stage blocks the wake", async () => {
  const f = fixture();
  try {
    await f.report(now + 10);
    await f.report(0, now + 1);
    expect(await f.report(now + 10)).toBe(409);
    await f.tick(now + 2);
    await f.report(now + 120, now + 4);
    f.ctx.production = false;
    await f.tick(now + 50);
    f.ctx.production = true;
    f.route.status = "suspended";
    await f.tick(now + 60);
    f.route.status = "active";
    f.sqlite.exec("UPDATE instances SET status='suspended'");
    await f.tick(now + 70);
    f.sqlite.exec("UPDATE instances SET status='running', sprite_name='ts-replacement'");
    await f.tick(now + 80);
    expect(f.wakes).toEqual([]);
  } finally {
    f.sqlite.close();
  }
});

test("a failed start retries and completion cannot clear a newer registration", async () => {
  const f = fixture();
  try {
    await f.report(now + 30);
    const start = f.ctx.sprites.startSprite;
    f.ctx.sprites.startSprite = async () => {
      throw Error();
    };
    await expect(f.tick(now)).rejects.toThrow("wake failed");
    f.ctx.sprites.startSprite = async (name) => {
      await start(name);
      await f.report(now + 600, now + 61);
    };
    await f.tick(now + 60);
    f.ctx.sprites.startSprite = start;
    await f.tick(now + 550);
    expect(f.wakes).toEqual(["ts-alpha", "ts-alpha"]);
    expect(
      f.sqlite
        .query("SELECT status_code FROM health_events WHERE event_type='wake' ORDER BY rowid")
        .all(),
    ).toEqual([{ status_code: 503 }, { status_code: 200 }, { status_code: 200 }]);
  } finally {
    f.sqlite.close();
  }
});

test("Fly must confirm a running machine before a scheduled wake is cleared", async () => {
  const original = globalThis.fetch;
  const sprites = new Sprites2Client("test");
  const lines = [{ type: "sprite_status", accepted: "start", status: "resuming" }];
  try {
    globalThis.fetch = Object.assign(
      async () => new Response(lines.map((line) => JSON.stringify(line)).join("\n")),
      { preconnect: original.preconnect },
    );
    await expect(sprites.startSprite("ts-qa")).rejects.toThrow("did not confirm");
    lines.push({ type: "error", accepted: "", status: "stopped" });
    await expect(sprites.startSprite("ts-qa")).rejects.toThrow("did not confirm");
    lines.pop();
    for (const type of ["vm", "sprite_resumed"]) {
      lines.push({ type, status: "running", accepted: "" });
      await sprites.startSprite("ts-qa");
      lines.pop();
    }
  } finally {
    globalThis.fetch = original;
  }
});
