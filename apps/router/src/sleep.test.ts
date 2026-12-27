import { expect, spyOn, test } from "bun:test";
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

test("wakeScheduledServers drives from scheduled_wakes_due without a temp B-tree", async () => {
  const f = fixture();
  try {
    const querySpy = spyOn(f.sqlite, "query");
    await f.tick(now);
    const executed = querySpy.mock.calls.map(([sql]) => sql);
    querySpy.mockRestore();
    const [selectSql] = executed;
    expect(selectSql).toBeDefined();
    if (!selectSql) return;
    const plan = f.sqlite
      .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${selectSql}`)
      .all()
      .map((row) => row.detail);
    expect(plan[0]).toContain("SEARCH scheduled_wakes USING INDEX scheduled_wakes_due");
    expect(plan.join("\n")).not.toContain("TEMP B-TREE");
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

test("configureStandby handles exec errors, custom services, fallback port 3773, and configureSleep checks live idle runtime", async () => {
  const original = globalThis.fetch;
  const sprites = new Sprites2Client("test");
  const servicePuts: Array<{ name: string; body: string }> = [];
  const deletedServices: string[] = [];
  const mutations: string[] = [];
  let probeExit = 0;
  let probeStdout = "3773\n";
  let buildPollsRemaining = 1;
  let readyResponseMode: "ok" | "error" | "missing_exit" | "malformed_trailing_exit" = "ok";
  let keepaliveStatus = 404;
  let idleExposure = "authenticated";
  let idleRuntime = { running: true, ready: true, circuit_open: false };
  let existingCustomServices:
    | Record<
        string,
        {
          exposure?: string;
          grants?: unknown[];
          endpoint?: { port: number };
          process?: { argv: string[] };
        }
      >
    | undefined;
  try {
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        const tail = url.pathname.split("/").at(-1)!;
        if (method !== "GET") mutations.push(`${method} ${url.pathname}`);
        if (method === "PUT" && url.pathname.endsWith("/fs/write")) {
          return new Response(null, { status: 204 });
        }
        if (method === "POST" && tail === "exec") {
          const cmd = url.searchParams.getAll("cmd").join(" ");
          if (cmd.includes("host-proxy")) {
            return Response.json({ type: "exec", stdout: probeStdout, exit_status: probeExit });
          }
          if (cmd.includes("echo started")) {
            return Response.json({ type: "exec", stdout: "started\n", exit_status: 0 });
          }
          if (cmd.includes("echo pending")) {
            if (buildPollsRemaining > 0) {
              buildPollsRemaining--;
              return Response.json({ type: "exec", stdout: "pending\n", exit_status: 0 });
            }
            return Response.json({ type: "exec", stdout: "0\n", exit_status: 0 });
          }
          if (cmd.includes("READY_OK")) {
            if (readyResponseMode === "error") {
              return new Response('{"type":"error","error":"exec_timeout"}\n', { status: 200 });
            }
            if (readyResponseMode === "missing_exit") {
              return new Response('{"type":"exec","stdout":"READY_OK\\n"}\n', { status: 200 });
            }
            if (readyResponseMode === "malformed_trailing_exit") {
              return new Response(
                '{"type":"exec","stdout":"READY_OK\\n","exit_status":0}\n{"type":"exec","exit_status":"1"}\n',
                { status: 200 },
              );
            }
            return Response.json({ type: "exec", stdout: "READY_OK\n", exit_status: 0 });
          }
          return Response.json({ type: "exec", stdout: "", exit_status: 0 });
        }
        if (method === "PUT" && url.pathname.includes("/services/")) {
          servicePuts.push({ name: tail, body: String(init?.body ?? "") });
          return Response.json({});
        }
        if (method === "POST" && tail === "restart") {
          return Response.json({});
        }
        if (method === "DELETE" && url.pathname.includes("/services/")) {
          deletedServices.push(tail);
          return new Response(null, { status: 204 });
        }
        if (method === "GET" && tail === "turbostart-keepalive") {
          return new Response(null, { status: keepaliveStatus });
        }
        if (method === "GET" && url.pathname.endsWith("/services/idle")) {
          return Response.json({ data: { runtime: idleRuntime } });
        }
        if (method === "PUT" && tail === "ts-alpha-111") {
          return Response.json({});
        }
        if (method === "GET" && tail === "ts-alpha-111") {
          return Response.json({
            name: "ts-alpha-111",
            config: { auto_idle: "suspend", idle_timeout_ms: 60_000 },
            services: existingCustomServices ?? {
              idle: {
                exposure: idleExposure,
                grants: [],
                endpoint: { port: 3792, protocol: "http" },
                public_url: "https://idle--ts-alpha-111--default--org.sprites.app",
                process: {
                  argv: [
                    "env",
                    "HOME=/home/sprite",
                    "RELAY_PORT=3792",
                    "RELAY_T3_PORT=3773",
                    "TURBOSTART_BASE_DOMAIN=turbostart.dev",
                    "TURBOSTART_WAKE_HANDLE=alpha",
                    "TURBOSTART_WAKE_DOMAIN=turbostart.dev",
                    "/home/sprite/.turbostart/idle-relay",
                  ],
                },
              },
            },
          });
        }
        return Response.json({});
      },
      { preconnect: original.preconnect },
    );

    // Custom customer idle (even wrapping our binary on port 3792) or keepalive services must abort with zero mutations.
    existingCustomServices = {
      idle: {
        exposure: "authenticated",
        grants: [],
        endpoint: { port: 3792 },
        process: { argv: ["/opt/customer/bin/supervise", "/home/sprite/.turbostart/idle-relay"] },
      },
    };
    await expect(
      sprites.configureStandby("ts-alpha-111", "alpha", "turbostart.dev", true),
    ).rejects.toThrow("custom idle service");
    await expect(
      sprites.configureSleep("ts-alpha-111", "alpha", "turbostart.dev", true),
    ).rejects.toThrow("custom sleep service");
    expect(mutations).toEqual([]);

    existingCustomServices = {
      "turbostart-keepalive": { process: { argv: ["bash", "custom.sh"] } },
    };
    await expect(
      sprites.configureStandby("ts-alpha-111", "alpha", "turbostart.dev", true),
    ).rejects.toThrow("custom sleep service");
    expect(mutations).toEqual([]);
    existingCustomServices = undefined;

    // Fly NDJSON exec_timeout, missing exit_status, or malformed trailing exit_status during /ready must fail BEFORE deleting keepalive.
    for (const mode of ["error", "missing_exit", "malformed_trailing_exit"] as const) {
      readyResponseMode = mode;
      await expect(
        sprites.configureStandby("ts-alpha-111", "alpha", "turbostart.dev", true),
      ).rejects.toThrow("did not become ready");
      expect(deletedServices).toHaveLength(0);
    }
    readyResponseMode = "ok";
    servicePuts.length = 0;

    // Happy path with fallback port 3773.
    const standby = await sprites.configureStandby("ts-alpha-111", "alpha", "turbostart.dev", true);
    expect(standby.relayHost).toBe("idle--ts-alpha-111--default--org.sprites.app");
    expect(servicePuts).toHaveLength(1);
    expect(servicePuts[0]?.body).toContain("RELAY_T3_PORT=3773");
    expect(deletedServices).toEqual(["turbostart-keepalive"]);

    // Legacy scheduled-sleep-v1 sees 404 on turbostart-keepalive and succeeds when live idle runtime is healthy.
    await sprites.configureSleep("ts-alpha-111", "alpha", "turbostart.dev", true);
    expect(servicePuts).toHaveLength(1);

    // Stopped / circuit-broken unified relay must fail scheduled-sleep-v1 verification.
    idleRuntime = { running: false, ready: false, circuit_open: true };
    await expect(
      sprites.configureSleep("ts-alpha-111", "alpha", "turbostart.dev", true),
    ).rejects.toThrow("custom sleep service");
    idleRuntime = { running: true, ready: true, circuit_open: false };

    // Wrong exposure also fails closed.
    idleExposure = "public";
    await expect(
      sprites.configureSleep("ts-alpha-111", "alpha", "turbostart.dev", true),
    ).rejects.toThrow("custom sleep service");

    const beforePublic = mutations.length;
    await expect(
      sprites.configureStandby("ts-alpha-111", "alpha", "turbostart.dev", true),
    ).rejects.toThrow("custom idle service");
    expect(mutations).toHaveLength(beforePublic);
    idleExposure = "authenticated";

    // If T3 upstream is unreachable on both 3774 and 3773, configureStandby fails before changing services.
    probeExit = 1;
    probeStdout = "";
    await expect(
      sprites.configureStandby("ts-alpha-111", "alpha", "turbostart.dev", true),
    ).rejects.toThrow("T3 upstream port");
  } finally {
    globalThis.fetch = original;
  }
});
