import {
  DEFAULT_SPRITE_IDLE_TIMEOUT_MS,
  MACHINE_TIER_SPECS,
  normalizeSpriteStatus,
  readSpriteInventory,
  readSpriteUsage,
  SPRITES2_BETA_HEADER,
} from "@turbostart/core";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { type GuestStore, guestArgs, installBloodGuest, t3Launcher } from "./blood-guest.ts";
import {
  KEEPALIVE_SERVICE_NAME,
  REMOTE_HOST_PROXY_BIN,
  REMOTE_KEEPALIVE_PATH,
  REMOTE_ORIGIN_SECRET_PATH,
  REMOTE_RUN_T3_PATH,
  REMOTE_STANDBY_BIN,
  REMOTE_STANDBY_SRC,
  STANDBY_SERVICE_NAME,
  STANDBY_SERVICE_PORT,
  T3_HEALTH_PATH,
  T3_SERVICE_PORT,
  T3_UPSTREAM_PORT,
  TURBOSTART_KEEPALIVE_SCRIPT,
} from "./blueprint.ts";
import {
  type WorkerCheckpoint,
  type WorkerExecResult,
  type WorkerSpriteInfo,
  parseSpritesExecFrames,
} from "./sprites-worker.ts";
import { STANDBY_RELAY_GO } from "./standby-relay-source.ts";
import { isValidRelayHost } from "./standby.ts";

const SPRITES_API_BASE = "https://api.sprites.dev/v1";
export { DEFAULT_SPRITE_IDLE_TIMEOUT_MS, SPRITES2_BETA_HEADER };
export const DEFAULT_SPRITE_MAX_CPUS = MACHINE_TIER_SPECS.starter.maxCpus;
export const DEFAULT_SPRITE_MAX_RAM_GB = MACHINE_TIER_SPECS.starter.maxRamGb;

// Exported so standby-relay-v1's fleet release digest covers both guest source and installer contract.
export const STANDBY_INSTALL_SPEC = {
  serviceName: STANDBY_SERVICE_NAME,
  servicePort: STANDBY_SERVICE_PORT,
  serviceCmd: "env",
  serviceDir: "/home/sprite",
  upstreamPorts: [T3_UPSTREAM_PORT, T3_SERVICE_PORT],
  sourcePath: REMOTE_STANDBY_SRC,
  binaryPath: REMOTE_STANDBY_BIN,
  checkArgs: [REMOTE_STANDBY_BIN, "--check"],
  verifyArgs: [REMOTE_STANDBY_BIN, "--verify"],
  replacesService: KEEPALIVE_SERVICE_NAME,
  portProbeScript: [
    "set -euo pipefail",
    `if [ -x ${REMOTE_HOST_PROXY_BIN} ] && curl -fsS --max-time 2 http://127.0.0.1:${T3_UPSTREAM_PORT}${T3_HEALTH_PATH} >/dev/null 2>&1; then`,
    `  echo ${T3_UPSTREAM_PORT}`,
    `elif curl -fsS --max-time 2 http://127.0.0.1:${T3_SERVICE_PORT}${T3_HEALTH_PATH} >/dev/null 2>&1; then`,
    `  echo ${T3_SERVICE_PORT}`,
    "else",
    "  exit 1",
    "fi",
  ].join("\n"),
  buildScript: [
    "set -euo pipefail",
    'export HOME=/home/sprite PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/share/mise/shims:/usr/local/go/bin:/usr/local/bin:$PATH"',
    "command -v go >/dev/null 2>&1",
    "tmp=$(mktemp -d /home/sprite/.turbostart/relay-build.XXXXXXXX)",
    "trap 'rm -rf \"$tmp\"' EXIT",
    `go build -trimpath -ldflags="-s -w" -o "$tmp/idle-relay" ${REMOTE_STANDBY_SRC}`,
    'chmod 755 "$tmp/idle-relay"',
    `mv -fT "$tmp/idle-relay" ${REMOTE_STANDBY_BIN}`,
  ].join("; "),
  // Cold Go stdlib builds can exceed Fly's per-exec stream window. Run detached on the VM and poll completion.
  buildLaunch: `set -eu
umask 077
mkdir "$1"
nohup setsid bash -c '
  flock -n /home/sprite/.turbostart/relay-build.lock timeout -k 10 240 bash -c "$2"
  echo "$?" > "$1/status"
  mv "$1/status" "$1/done"
' relay-build "$1" "$2" </dev/null >/dev/null 2>&1 &
echo started`,
  buildWait: `set -eu
test -d "$1"
for _ in {1..12}; do
  if test -f "$1/done"; then
    cat "$1/done"
    rm "$1/done"
    rmdir "$1"
    exit
  fi
  sleep 1
done
echo pending`,
  readyCheckScript: [
    "set -euo pipefail",
    `secret=$(tr -d '\\r\\n' < ${REMOTE_ORIGIN_SECRET_PATH})`,
    'test "${#secret}" -ge 32',
    "for _ in $(seq 1 20); do",
    `  body=$(curl -fsS --max-time 2 -H "X-Turbostart-Origin-Secret: $secret" http://127.0.0.1:${STANDBY_SERVICE_PORT}/ready 2>/dev/null || true)`,
    '  if printf "%s" "$body" | grep -q \'"running":true\' && printf "%s" "$body" | grep -q \'"t3Ready":true\'; then echo READY_OK; exit 0; fi',
    "  sleep 0.5",
    "done",
    "exit 1",
  ].join("\n"),
} as const;

function standbyServiceArgs(handle: string, domain: string, t3Port: number): string[] {
  return [
    "HOME=/home/sprite",
    `RELAY_PORT=${STANDBY_SERVICE_PORT}`,
    `RELAY_T3_PORT=${t3Port}`,
    `TURBOSTART_BASE_DOMAIN=${domain}`,
    `TURBOSTART_WAKE_HANDLE=${handle}`,
    `TURBOSTART_WAKE_DOMAIN=${domain}`,
    REMOTE_STANDBY_BIN,
  ];
}

function isManagedStandbyArgv(argv: ReadonlyArray<string>, handle: string, domain: string) {
  const actual = JSON.stringify(argv);
  return STANDBY_INSTALL_SPEC.upstreamPorts.some(
    (port) =>
      actual ===
      JSON.stringify([
        STANDBY_INSTALL_SPEC.serviceCmd,
        ...standbyServiceArgs(handle, domain, port),
      ]),
  );
}

export interface Sprites2UsageBucketPoint {
  readonly start: string;
  readonly cpuSeconds: number;
  readonly ramGbHours: number;
}

export interface Sprites2UsageSummary {
  readonly cpuSeconds: number;
  readonly ramGbHours: number;
  readonly storageGbAvg: number;
  readonly partial: boolean;
  readonly series24h?: ReadonlyArray<Sprites2UsageBucketPoint>;
}

export interface Sprites2ListItem {
  readonly name: string;
  readonly status: "running" | "suspended" | "cold";
  readonly maxCpus: number;
  readonly maxRamGb: number;
  readonly idleSeconds?: number;
}

export interface SpriteLiveMetrics {
  readonly cpus: number;
  readonly memTotalMb: number;
  readonly memUsedMb: number;
  readonly memAvailableMb: number;
  readonly t3RssMb: number;
  readonly diskUsedPercent: string;
  readonly diskUsed: string;
  readonly diskTotal: string;
  readonly loadAvg: string;
  readonly uptimeSeconds: number;
  readonly spriteStatus?: string;
  readonly usage?: Sprites2UsageSummary;
}

const RawSpriteMetadata = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  name: Schema.String,
  url: Schema.optionalKey(Schema.NullOr(Schema.String)),
  status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  labels: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  services: Schema.optionalKey(
    Schema.NullOr(
      Schema.Record(
        Schema.String,
        Schema.Struct({ public_url: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
      ),
    ),
  ),
});

const RawSpriteResponse = Schema.Union([
  Schema.Struct({ data: RawSpriteMetadata }),
  RawSpriteMetadata,
]);
type RawSpriteResponse = typeof RawSpriteResponse.Type;

const NdjsonEventSchema = Schema.Struct({
  status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  type: Schema.optionalKey(Schema.NullOr(Schema.String)),
  error: Schema.optionalKey(Schema.NullOr(Schema.String)),
  message: Schema.optionalKey(Schema.NullOr(Schema.String)),
  stdout: Schema.optionalKey(Schema.NullOr(Schema.String)),
  stderr: Schema.optionalKey(Schema.NullOr(Schema.String)),
  data: Schema.optionalKey(Schema.Unknown),
  exit_status: Schema.optionalKey(Schema.Unknown),
  sprite: Schema.optionalKey(RawSpriteMetadata),
});
type NdjsonEvent = typeof NdjsonEventSchema.Type;

const SleepServiceResponse = Schema.Struct({
  data: Schema.optionalKey(
    Schema.Struct({
      process: Schema.optionalKey(
        Schema.Struct({
          argv: Schema.optionalKey(Schema.Array(Schema.String)),
        }),
      ),
      runtime: Schema.optionalKey(
        Schema.Struct({
          running: Schema.optionalKey(Schema.Boolean),
          ready: Schema.optionalKey(Schema.Boolean),
          circuit_open: Schema.optionalKey(Schema.Boolean),
        }),
      ),
    }),
  ),
});

const IdlePolicyReadback = Schema.Struct({
  config: Schema.optionalKey(
    Schema.Struct({
      auto_idle: Schema.optionalKey(Schema.Union([Schema.String, Schema.Boolean])),
      idle_timeout_ms: Schema.optionalKey(Schema.Number),
    }),
  ),
  services: Schema.optionalKey(
    Schema.NullOr(
      Schema.Record(
        Schema.String,
        Schema.Struct({
          exposure: Schema.optionalKey(Schema.NullOr(Schema.String)),
          grants: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Unknown))),
          public_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
          process: Schema.optionalKey(
            Schema.NullOr(
              Schema.Struct({
                argv: Schema.optionalKey(Schema.Array(Schema.String)),
              }),
            ),
          ),
          endpoint: Schema.optionalKey(
            Schema.NullOr(
              Schema.Struct({
                port: Schema.optionalKey(Schema.Number),
              }),
            ),
          ),
        }),
      ),
    ),
  ),
});

const RawS2Checkpoint = Schema.Struct({
  id: Schema.String,
  comment: Schema.optionalKey(Schema.NullOr(Schema.String)),
  create_time: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const RawS2CheckpointList = Schema.Array(RawS2Checkpoint);
const RawS2CheckpointsEnvelope = Schema.Struct({
  checkpoints: Schema.optionalKey(RawS2CheckpointList),
});

const RawUsageBucket = Schema.Struct({
  start: Schema.optionalKey(Schema.String),
  cpu_time_sec: Schema.optionalKey(Schema.Number),
  reserved_memory_byte_sec: Schema.optionalKey(Schema.Number),
  hot_storage_byte_sec: Schema.optionalKey(Schema.Number),
  storage_byte_sec: Schema.optionalKey(Schema.Number),
});

const RawUsagePayload = Schema.Struct({
  partial: Schema.optionalKey(Schema.Boolean),
  usage: Schema.optionalKey(Schema.Array(RawUsageBucket)),
});

interface Sprites2ServiceBody {
  process: {
    argv: string[];
    cwd: string;
  };
  desired_state: "running";
  restart: "always";
  endpoint?: {
    port: number;
    protocol: "http";
  };
}

function parseNdjsonEvents(text: string): ReadonlyArray<NdjsonEvent> {
  const events: NdjsonEvent[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const decoded = Schema.decodeUnknownOption(NdjsonEventSchema)(JSON.parse(trimmed));
      if (Option.isSome(decoded)) events.push(decoded.value);
    } catch {
      // Ignore non-JSON preamble/progress lines
    }
  }
  return events;
}

function toWorkerSpriteStatus(raw?: string | null): "cold" | "warm" | "running" {
  if (raw === "running") return "running";
  if (raw === "warm" || raw === "warm_stopped" || raw === "suspended") return "warm";
  return "cold";
}

function normalizeSpritePayload(raw: RawSpriteResponse): WorkerSpriteInfo {
  const sprite = "data" in raw ? raw.data : raw;
  const serviceUrl = sprite.services?.http?.public_url ?? sprite.services?.t3code?.public_url;
  const url = (sprite.url ?? serviceUrl ?? "").replace(/\/+$/, "");
  return {
    id: sprite.id ?? "",
    name: sprite.name,
    url,
    status: toWorkerSpriteStatus(sprite.status),
    labels: sprite.labels ?? [],
  };
}

function sanitizeSprites2Labels(labels: ReadonlyArray<string>): string[] {
  const sanitized = new Set<string>();
  for (const label of labels) {
    const normalized = label
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
    if (normalized.length > 0) sanitized.add(normalized);
  }
  return Array.from(sanitized);
}

/**
 * Pure Web `fetch` client for Fly.io Sprites 2 (`Sprites-Api-Beta: 2026-12-01`).
 * Supports instant checkpoint forking (up to 10,000 forks per golden checkpoint),
 * `auto_idle: "suspend"` with configurable `idle_timeout_ms`, private/authenticated
 * Sprite URLs, and per-Sprite usage metering.
 */
export class Sprites2Client {
  readonly #token: string;

  constructor(token: string) {
    this.#token = token.trim();
  }

  get bearerToken(): string {
    return this.#token;
  }

  async #request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${this.#token}`);
    headers.set("Sprites-Api-Beta", SPRITES2_BETA_HEADER);
    return fetch(`${SPRITES_API_BASE}${path}`, { ...init, headers });
  }

  async getSprite(name: string): Promise<WorkerSpriteInfo | undefined> {
    const res = await this.#request(`/sprites/${encodeURIComponent(name)}`);
    if (res.status === 404) return undefined;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`S2 getSprite(${name}) failed (${res.status}): ${text.slice(0, 200)}`);
    }
    const raw = Schema.decodeUnknownSync(RawSpriteResponse)(await res.json());
    return normalizeSpritePayload(raw);
  }

  /** Lists all Sprites in the org with real-time state & machine sizing without waking sleeping VMs. */
  async listSprites(): Promise<ReadonlyArray<Sprites2ListItem>> {
    const sprites = await readSpriteInventory(this.#token);
    return sprites.map((item) => {
      const entry: Sprites2ListItem = {
        name: item.name,
        status: normalizeSpriteStatus(item.status),
        maxCpus: item.config?.max_cpus ?? DEFAULT_SPRITE_MAX_CPUS,
        maxRamGb: item.config?.max_ram_gb ?? DEFAULT_SPRITE_MAX_RAM_GB,
      };
      if (item.config.auto_idle === "suspend" && item.config.idle_timeout_ms) {
        return { ...entry, idleSeconds: item.config.idle_timeout_ms / 1000 };
      }
      return entry;
    });
  }

  async ensureSprite(
    name: string,
    labels: ReadonlyArray<string>,
    options?: {
      readonly publicUrl?: boolean;
      readonly maxCpus?: number;
      readonly maxRamGb?: number;
      readonly idleTimeoutMs?: number;
    },
  ): Promise<WorkerSpriteInfo> {
    const existing = await this.getSprite(name);
    if (existing) return existing;

    const res = await this.#request("/sprites", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name,
        labels: sanitizeSprites2Labels(labels),
        url_settings: { auth: options?.publicUrl ? "public" : "sprite" },
        config: {
          max_cpus: options?.maxCpus ?? DEFAULT_SPRITE_MAX_CPUS,
          max_ram_gb: options?.maxRamGb ?? DEFAULT_SPRITE_MAX_RAM_GB,
          auto_idle: "suspend",
          idle_timeout_ms: options?.idleTimeoutMs ?? DEFAULT_SPRITE_IDLE_TIMEOUT_MS,
        },
      }),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`S2 createSprite(${name}) failed (${res.status}): ${text.slice(0, 240)}`);
    }
    const events = parseNdjsonEvents(text);
    const errEvent = events.find((e) => e.type === "error");
    if (errEvent) {
      throw new Error(
        `S2 createSprite(${name}) error: ${errEvent.error ?? errEvent.message ?? "unknown"}`,
      );
    }
    const spriteEvent = [...events].reverse().find((e) => e.sprite);
    if (spriteEvent?.sprite) {
      return normalizeSpritePayload(spriteEvent.sprite);
    }
    const fetched = await this.getSprite(name);
    if (!fetched) throw new Error(`S2 createSprite(${name}) completed without sprite metadata`);
    return fetched;
  }

  /**
   * Forks an independent customer Sprite from a pre-built golden checkpoint in seconds.
   * Inherits the checkpoint's filesystem, services, config, and egress policy.
   */
  async forkFromCheckpoint(input: {
    readonly sourceName: string;
    readonly checkpointId: string;
    readonly newSpriteName: string;
    readonly labels: ReadonlyArray<string>;
    readonly publicUrl?: boolean;
  }): Promise<WorkerSpriteInfo> {
    const res = await this.#request(`/sprites/${encodeURIComponent(input.sourceName)}/fork`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: input.checkpointId,
        new_sprite_name: input.newSpriteName,
        labels: sanitizeSprites2Labels(input.labels),
        url_settings: { auth: input.publicUrl ? "public" : "sprite" },
      }),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(
        `S2 fork(${input.sourceName}@${input.checkpointId}) failed (${res.status}): ${text.slice(0, 240)}`,
      );
    }
    const events = parseNdjsonEvents(text);
    const errEvent = events.find((e) => e.type === "error");
    if (errEvent) {
      throw new Error(`S2 fork error: ${errEvent.error ?? errEvent.message ?? "unknown"}`);
    }
    const forkEvent = [...events].reverse().find((e) => e.sprite);
    if (forkEvent?.sprite) {
      return normalizeSpritePayload(forkEvent.sprite);
    }
    const fetched = await this.getSprite(input.newSpriteName);
    if (!fetched) throw new Error(`S2 fork(${input.newSpriteName}) produced no sprite`);
    return fetched;
  }

  async updateSpriteConfig(
    name: string,
    labels: ReadonlyArray<string>,
    config: {
      readonly maxCpus?: number;
      readonly maxRamGb?: number;
      readonly idleTimeoutMs?: number;
    },
  ): Promise<void> {
    const res = await this.#request(`/sprites/${encodeURIComponent(name)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        labels: sanitizeSprites2Labels(labels),
        config: {
          max_cpus: config.maxCpus ?? DEFAULT_SPRITE_MAX_CPUS,
          max_ram_gb: config.maxRamGb ?? DEFAULT_SPRITE_MAX_RAM_GB,
          auto_idle: "suspend",
          idle_timeout_ms: config.idleTimeoutMs ?? DEFAULT_SPRITE_IDLE_TIMEOUT_MS,
        },
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `S2 updateSpriteConfig(${name}) failed (${res.status}): ${text.slice(0, 200)}`,
      );
    }
    await res.text().catch(() => undefined);
  }

  async setUrlAuth(name: string, auth: "public" | "sprite"): Promise<void> {
    const res = await this.#request(`/sprites/${encodeURIComponent(name)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url_settings: { auth } }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`S2 setUrlAuth(${name}) failed (${res.status}): ${text.slice(0, 200)}`);
    }
    await res.text().catch(() => undefined);
  }

  async deleteSprite(name: string): Promise<void> {
    const res = await this.#request(`/sprites/${encodeURIComponent(name)}`, {
      method: "DELETE",
    });
    if (res.status === 404) return;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`S2 deleteSprite(${name}) failed (${res.status}): ${text.slice(0, 200)}`);
    }
  }

  async #serviceStatus(name: string, serviceName: string) {
    const response = await this.#request(
      `/sprites/${encodeURIComponent(name)}/services/${encodeURIComponent(serviceName)}`,
    );
    if (response.status === 404) return undefined;
    if (!response.ok) throw Error(`Could not inspect ${serviceName} service`);
    const { data } = Schema.decodeUnknownSync(SleepServiceResponse)(await response.json());
    return data;
  }

  async #sleepService(name: string) {
    return this.#serviceStatus(name, KEEPALIVE_SERVICE_NAME);
  }

  async #readIdlePolicyState(name: string) {
    const readback = await this.#request(`/sprites/${encodeURIComponent(name)}`);
    if (!readback.ok) throw Error("Could not verify idle policy");
    return Schema.decodeUnknownSync(IdlePolicyReadback)(await readback.json());
  }

  async #applyIdlePolicy(name: string) {
    const response = await this.#request(`/sprites/${encodeURIComponent(name)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        config: { auto_idle: "suspend", idle_timeout_ms: DEFAULT_SPRITE_IDLE_TIMEOUT_MS },
      }),
    });
    if (!response.ok) throw Error("Could not apply idle policy");
    await response.text();
    const state = await this.#readIdlePolicyState(name);
    if (
      state.config?.auto_idle !== "suspend" ||
      state.config.idle_timeout_ms !== DEFAULT_SPRITE_IDLE_TIMEOUT_MS
    ) {
      throw Error("Fly did not apply idle policy");
    }
    return state;
  }

  async hasBloodGuest(name: string) {
    const state = await this.#readIdlePolicyState(name);
    const argv = state.services?.idle?.process?.argv;
    return argv?.[3] === "guest" && argv[2]?.startsWith("/home/sprite/.turbostart/turbostart-");
  }

  async configureSleep(name: string, handle: string, domain: string, verifyRegistration: boolean) {
    if (!/^[a-z0-9-]+$/.test(handle) || !/^[a-z0-9.-]+$/.test(domain))
      throw Error("Invalid wake registration");
    const path = "/home/sprite/.turbostart/scheduled-sleep.py";
    const args = ["-I", "-B", path, handle, domain];
    const expected = JSON.stringify(["python3", ...args]);
    if (verifyRegistration) {
      const existingKeepalive = await this.#sleepService(name);
      if (!existingKeepalive) {
        // Both supported standby services own the idle lease.
        const [state, idleRuntime] = await Promise.all([
          this.#readIdlePolicyState(name),
          this.#serviceStatus(name, STANDBY_SERVICE_NAME),
        ]);
        const idleService = state.services?.[STANDBY_SERVICE_NAME];
        const argv = idleService?.process?.argv ?? [];
        const runtime = idleRuntime?.runtime;
        const blood =
          JSON.stringify(argv) === JSON.stringify(["env", ...guestArgs(handle, domain)]);
        const hasManagedRelay =
          idleService?.exposure === "authenticated" &&
          (idleService.grants?.length ?? 0) === 0 &&
          idleService.endpoint?.port === STANDBY_SERVICE_PORT &&
          (blood || isManagedStandbyArgv(argv, handle, domain)) &&
          Boolean(runtime?.running && runtime.ready && !runtime.circuit_open);
        if (!hasManagedRelay) {
          throw Error("Check custom sleep service before updating");
        }
        const verify = await this.exec({
          name,
          cmd: blood
            ? ["bash", "-c", STANDBY_INSTALL_SPEC.readyCheckScript]
            : STANDBY_INSTALL_SPEC.verifyArgs,
          env: [
            "HOME=/home/sprite",
            `TURBOSTART_WAKE_HANDLE=${handle}`,
            `TURBOSTART_WAKE_DOMAIN=${domain}`,
          ],
        });
        if (verify.exitCode !== 0) throw Error("Sleep policy check failed");
        await this.#applyIdlePolicy(name);
        return;
      }
      const current = JSON.stringify(existingKeepalive.process?.argv);
      if (current !== JSON.stringify(["python3", REMOTE_KEEPALIVE_PATH]) && current !== expected)
        throw Error("Check custom sleep service before updating");
    }
    await this.writeFile({ name, path, content: TURBOSTART_KEEPALIVE_SCRIPT, mode: "0644" });
    const probe = await this.exec({
      name,
      cmd: [
        "python3",
        "-I",
        "-B",
        path,
        verifyRegistration ? "--verify" : "--check",
        handle,
        domain,
      ],
    });
    if (probe.exitCode !== 0) throw Error("Sleep policy check failed");
    await this.putService({ name, serviceName: KEEPALIVE_SERVICE_NAME, cmd: "python3", args });
    await this.restartService(name, KEEPALIVE_SERVICE_NAME);
    for (let attempt = 0; ; attempt++) {
      const service = await this.#sleepService(name);
      const runtime = service?.runtime;
      if (
        JSON.stringify(service?.process?.argv) === expected &&
        runtime?.running &&
        runtime.ready &&
        !runtime.circuit_open
      )
        break;
      if (attempt >= 5 || runtime?.circuit_open) throw Error("Sleep service did not start");
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    await this.#applyIdlePolicy(name);
  }

  async #runDetachedBuild(name: string, script: string): Promise<boolean> {
    const job = "/tmp/turbostart-relay-build-" + crypto.randomUUID();
    const started = await this.exec({
      name,
      cmd: ["bash", "-c", STANDBY_INSTALL_SPEC.buildLaunch, "relay-build", job, script],
    });
    if (started.exitCode !== 0 || started.stdout.trim() !== "started") return false;
    for (let i = 0; i < 24; i++) {
      const check = await this.exec({
        name,
        cmd: ["bash", "-c", STANDBY_INSTALL_SPEC.buildWait, "relay-build", job],
      });
      if (check.exitCode !== 0 && check.stderr.includes("exec_stream_lost")) continue;
      if (check.exitCode !== 0) return false;
      const status = check.stdout.trim();
      if (status !== "pending") return status === "0";
    }
    return false;
  }

  async configureStandby(
    name: string,
    handle: string,
    domain: string,
    verifyRegistration: boolean,
    bloodGuest?: GuestStore,
  ): Promise<{ readonly relayHost: string }> {
    if (!/^[a-z0-9-]+$/.test(handle) || !/^[a-z0-9.-]+$/.test(domain)) {
      throw Error("Invalid standby target");
    }

    // Inspect existing services before modifying or deleting anything so customer services are never clobbered.
    const existingState = await this.#readIdlePolicyState(name);
    const existingIdle = existingState.services?.[STANDBY_SERVICE_NAME];
    const idleArgv = existingIdle?.process?.argv ?? [];
    const hasBlood =
      JSON.stringify(idleArgv) === JSON.stringify(["env", ...guestArgs(handle, domain)]);
    if (
      existingIdle &&
      ((!isManagedStandbyArgv(idleArgv, handle, domain) && !hasBlood) ||
        existingIdle.endpoint?.port !== STANDBY_SERVICE_PORT ||
        existingIdle.exposure !== "authenticated" ||
        (existingIdle.grants?.length ?? 0) > 0)
    ) {
      throw Error("Check custom idle service before updating");
    }
    const existingKeepalive = existingState.services?.[KEEPALIVE_SERVICE_NAME];
    if (existingKeepalive) {
      const keepaliveArgv = JSON.stringify(existingKeepalive.process?.argv ?? []);
      const allowedKeepalive = [
        JSON.stringify(["python3", REMOTE_KEEPALIVE_PATH]),
        JSON.stringify([
          "python3",
          "-I",
          "-B",
          "/home/sprite/.turbostart/scheduled-sleep.py",
          handle,
          domain,
        ]),
      ];
      if (!allowedKeepalive.includes(keepaliveArgv)) {
        throw Error("Check custom sleep service before updating");
      }
    }

    if (hasBlood) {
      // An older standby rollout must never replace a live Blood proxy with the relay alone.
      if (
        JSON.stringify(existingState.services?.http?.process?.argv) !==
        JSON.stringify(t3Launcher(domain))
      )
        throw Error("Check custom T3 launcher before updating");
    } else if (bloodGuest) {
      const current = existingState.services?.http?.process?.argv;
      const managed = [
        ["env", "TURBOSTART_BASE_DOMAIN=" + domain, "bash", REMOTE_RUN_T3_PATH],
        ["bash", REMOTE_RUN_T3_PATH],
        t3Launcher(domain),
      ];
      if (!managed.some((args) => JSON.stringify(current) === JSON.stringify(args)))
        throw Error("Check custom T3 launcher before updating");
      await installBloodGuest(this, name, handle, domain, bloodGuest);
    } else {
      // Detect whether T3 listens behind host-proxy (3774) or on the fallback launcher port (3773).
      const portProbe = await this.exec({
        name,
        cmd: ["bash", "-c", STANDBY_INSTALL_SPEC.portProbeScript],
      });
      const detectedPort = portProbe.stdout.trim();
      const t3Port =
        portProbe.exitCode === 0 &&
        (detectedPort === String(T3_UPSTREAM_PORT) || detectedPort === String(T3_SERVICE_PORT))
          ? Number(detectedPort)
          : undefined;
      if (t3Port === undefined) {
        throw Error("Could not verify T3 upstream port for standby relay");
      }

      await this.writeFile({
        name,
        path: REMOTE_STANDBY_SRC,
        content: STANDBY_RELAY_GO,
        mode: "0644",
      });
      if (!(await this.#runDetachedBuild(name, STANDBY_INSTALL_SPEC.buildScript))) {
        throw Error("Standby relay build failed");
      }

      const check = await this.exec({
        name,
        cmd: verifyRegistration ? STANDBY_INSTALL_SPEC.verifyArgs : STANDBY_INSTALL_SPEC.checkArgs,
        env: [
          "HOME=/home/sprite",
          `TURBOSTART_WAKE_HANDLE=${handle}`,
          `TURBOSTART_WAKE_DOMAIN=${domain}`,
        ],
      });
      if (check.exitCode !== 0) {
        throw Error(
          `Standby relay check failed (${check.exitCode}): ${(check.stderr || check.stdout).slice(-200)}`,
        );
      }

      await this.putService({
        name,
        serviceName: STANDBY_INSTALL_SPEC.serviceName,
        cmd: STANDBY_INSTALL_SPEC.serviceCmd,
        args: standbyServiceArgs(handle, domain, t3Port),
        dir: STANDBY_INSTALL_SPEC.serviceDir,
        httpPort: STANDBY_INSTALL_SPEC.servicePort,
      });
      await this.restartService(name, STANDBY_SERVICE_NAME);
    }
    const ready = await this.exec({
      name,
      cmd: ["bash", "-c", STANDBY_INSTALL_SPEC.readyCheckScript],
    });
    if (ready.exitCode !== 0 || ready.stdout.trim() !== "READY_OK") {
      throw Error("Standby relay did not become ready");
    }

    // Verify Fly service exposure, port, and DNS-safe hostname BEFORE removing legacy keepalive.
    const prePolicyState = await this.#readIdlePolicyState(name);
    const idleService = prePolicyState.services?.[STANDBY_SERVICE_NAME];
    if (
      !idleService ||
      idleService.exposure !== "authenticated" ||
      (idleService.grants?.length ?? 0) !== 0 ||
      idleService.endpoint?.port !== STANDBY_SERVICE_PORT ||
      !idleService.public_url
    ) {
      throw Error("Standby service exposure or port check failed");
    }
    const relayHost = new URL(idleService.public_url).host;
    if (!isValidRelayHost(relayHost, name)) {
      throw Error("Fly returned an unexpected standby hostname");
    }

    // The standby service now owns the keep-awake lease.
    await this.deleteService(name, KEEPALIVE_SERVICE_NAME);
    await this.#applyIdlePolicy(name);
    return { relayHost };
  }

  async startSprite(name: string): Promise<void> {
    const res = await this.#request(`/sprites/${encodeURIComponent(name)}/start`, {
      method: "POST",
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`S2 startSprite(${name}) failed (${res.status}): ${text.slice(0, 200)}`);
    }
    const events = parseNdjsonEvents(await res.text());
    const last = events.at(-1);
    if (
      events.some((event) => event.type === "error" || event.error) ||
      (last?.type !== "vm" && last?.type !== "sprite_resumed") ||
      last.status !== "running"
    )
      throw Error("Fly did not confirm a running server");
  }

  async suspendSprite(name: string): Promise<void> {
    const res = await this.#request(`/sprites/${encodeURIComponent(name)}/suspend`, {
      method: "POST",
    });
    if (!res.ok) {
      // Fall back to /stop if suspend is not allowed (e.g. >16 GB RAM).
      const stopRes = await this.#request(`/sprites/${encodeURIComponent(name)}/stop`, {
        method: "POST",
      });
      if (!stopRes.ok) {
        const text = await stopRes.text().catch(() => "");
        throw new Error(
          `S2 suspendSprite(${name}) failed (${stopRes.status}): ${text.slice(0, 200)}`,
        );
      }
      await stopRes.text().catch(() => undefined);
      return;
    }
    await res.text().catch(() => undefined);
  }

  async writeFile(input: {
    readonly name: string;
    readonly path: string;
    readonly content: string | Uint8Array<ArrayBuffer>;
    readonly mode?: string;
  }): Promise<void> {
    const params = new URLSearchParams({
      path: input.path,
      workingDir: "/",
      mkdirParents: "true",
    });
    if (input.mode) params.set("mode", input.mode);

    const res = await this.#request(
      `/sprites/${encodeURIComponent(input.name)}/fs/write?${params.toString()}`,
      {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        body: Predicate.isString(input.content)
          ? new TextEncoder().encode(input.content)
          : input.content,
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`S2 writeFile(${input.path}) failed (${res.status}): ${text.slice(0, 200)}`);
    }
  }

  async exec(input: {
    readonly name: string;
    readonly cmd: ReadonlyArray<string>;
    readonly env?: ReadonlyArray<string>;
    readonly dir?: string;
  }): Promise<WorkerExecResult> {
    const params = new URLSearchParams();
    for (const part of input.cmd) params.append("cmd", part);
    for (const entry of input.env ?? []) params.append("env", entry);
    if (input.dir) params.set("dir", input.dir);

    const res = await this.#request(
      `/sprites/${encodeURIComponent(input.name)}/exec?${params.toString()}`,
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
      },
    );
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!res.ok) {
      const text = new TextDecoder().decode(bytes);
      throw new Error(`S2 exec(${input.name}) failed (${res.status}): ${text.slice(0, 240)}`);
    }

    const framed = parseSpritesExecFrames(bytes);
    if (framed) return framed;

    const text = new TextDecoder().decode(bytes);
    const events = parseNdjsonEvents(text);
    if (events.length > 0) {
      const stdout = events
        .flatMap((e) => (e.type === "stdout" && Predicate.isString(e.data) ? [e.data] : []))
        .join("");
      const stderr = events
        .flatMap((e) => (e.type === "stderr" && Predicate.isString(e.data) ? [e.data] : []))
        .join("");
      const errEvent = [...events].reverse().find((e) => e.type === "error" || Boolean(e.error));
      if (errEvent) {
        const detail = errEvent.error ?? errEvent.message ?? "exec_error";
        return {
          stdout,
          stderr: stderr ? `${stderr}\n${detail}` : detail,
          exitCode: 1,
        };
      }
      const finalExec = [...events].reverse().find((e) => e.type === "exec");
      if (finalExec) {
        if (!Predicate.isNumber(finalExec.exit_status)) {
          return {
            stdout: finalExec.stdout ?? stdout,
            stderr: finalExec.stderr ?? (stderr || "exec_missing_exit_status"),
            exitCode: 1,
          };
        }
        return {
          stdout: finalExec.stdout ?? "",
          stderr: finalExec.stderr ?? "",
          exitCode: finalExec.exit_status,
        };
      }
      const exitEvent = [...events].reverse().find((e) => Predicate.isNumber(e.exit_status));
      if (exitEvent && Predicate.isNumber(exitEvent.exit_status)) {
        return { stdout, stderr, exitCode: exitEvent.exit_status };
      }
      return {
        stdout,
        stderr: stderr || "exec_stream_incomplete",
        exitCode: 1,
      };
    }
    return { stdout: text, stderr: "", exitCode: 0 };
  }

  async putService(input: {
    readonly name: string;
    readonly serviceName: string;
    readonly cmd: string;
    readonly args: ReadonlyArray<string>;
    readonly dir?: string;
    readonly httpPort?: number;
  }): Promise<void> {
    // In Sprites 2, registering the built-in `http` service serves the Sprite's main URL.
    const serviceKey = input.serviceName === "t3code" ? "http" : input.serviceName;
    const body: Sprites2ServiceBody = {
      process: {
        argv: [input.cmd, ...input.args],
        cwd: input.dir ?? "/home/sprite/workspace",
      },
      desired_state: "running",
      restart: "always",
    };
    if (input.httpPort !== undefined) {
      body.endpoint = { port: input.httpPort, protocol: "http" };
    }
    const res = await this.#request(
      `/sprites/${encodeURIComponent(input.name)}/services/${encodeURIComponent(serviceKey)}`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`S2 putService(${serviceKey}) failed (${res.status}): ${text.slice(0, 200)}`);
    }
    await res.text().catch(() => undefined);
  }

  async restartService(name: string, serviceName: string): Promise<void> {
    const serviceKey = serviceName === "t3code" ? "http" : serviceName;
    const res = await this.#request(
      `/sprites/${encodeURIComponent(name)}/services/${encodeURIComponent(serviceKey)}/restart`,
      { method: "POST" },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `S2 restartService(${serviceKey}) failed (${res.status}): ${text.slice(0, 200)}`,
      );
    }
    await res.text().catch(() => undefined);
  }

  async deleteService(name: string, serviceName: string): Promise<void> {
    const serviceKey = serviceName === "t3code" ? "http" : serviceName;
    const res = await this.#request(
      `/sprites/${encodeURIComponent(name)}/services/${encodeURIComponent(serviceKey)}`,
      { method: "DELETE" },
    );
    if (res.status === 404) return;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `S2 deleteService(${serviceKey}) failed (${res.status}): ${text.slice(0, 200)}`,
      );
    }
    await res.text().catch(() => undefined);
  }

  async listCheckpoints(name: string): Promise<ReadonlyArray<WorkerCheckpoint>> {
    const res = await this.#request(`/sprites/${encodeURIComponent(name)}/checkpoints`);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`S2 listCheckpoints(${name}) failed (${res.status}): ${text.slice(0, 200)}`);
    }
    const raw = await res.json();
    const list = Schema.decodeUnknownOption(RawS2CheckpointList)(raw);
    const items = Option.isSome(list)
      ? list.value
      : (Schema.decodeUnknownSync(RawS2CheckpointsEnvelope)(raw).checkpoints ?? []);
    return items.map((item) => ({
      id: item.id,
      comment: item.comment ?? undefined,
      createTime: item.create_time ?? undefined,
    }));
  }

  async createCheckpoint(name: string, comment: string): Promise<WorkerCheckpoint> {
    const res = await this.#request(`/sprites/${encodeURIComponent(name)}/checkpoint`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ comment }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`S2 createCheckpoint(${name}) failed (${res.status}): ${text.slice(0, 200)}`);
    }
    const events = parseNdjsonEvents(await res.text());
    if (events.some((event) => event.type === "error" || event.error)) {
      throw new Error(`S2 checkpoint failed for ${name}`);
    }
    // Sprites can return checkpoints oldest first. Prefer the ID in the creation stream.
    for (const event of events) {
      if (!Predicate.isString(event.data)) continue;
      const id = event.data.trim().match(/^ID:\s*(v\d+)$/)?.[1];
      if (id) return { id, comment };
    }
    const listed = await this.listCheckpoints(name);
    const matching = listed
      .filter((c) => c.comment === comment && /^v\d+$/.test(c.id))
      .sort((a, b) => Number(b.id.slice(1)) - Number(a.id.slice(1)));
    if (!matching[0]) throw new Error(`S2 did not confirm a checkpoint for ${name}`);
    return matching[0];
  }

  async restoreCheckpoint(name: string, checkpointId: string): Promise<void> {
    const res = await this.#request(
      `/sprites/${encodeURIComponent(name)}/checkpoints/${encodeURIComponent(checkpointId)}/restore`,
      { method: "POST" },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `S2 restoreCheckpoint(${checkpointId}) failed (${res.status}): ${text.slice(0, 200)}`,
      );
    }
    await res.text().catch(() => undefined);
  }

  async getUsage(name: string): Promise<Sprites2UsageSummary | undefined> {
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const dayStart = new Date(now.getTime() - 24 * 3600 * 1000);

    const [monthRes, seriesRes] = await Promise.all([
      this.#request(
        `/usage/${encodeURIComponent(name)}?${new URLSearchParams({
          start: monthStart.toISOString(),
          end: now.toISOString(),
        }).toString()}`,
      ),
      this.#request(
        `/usage/${encodeURIComponent(name)}?${new URLSearchParams({
          start: dayStart.toISOString(),
          end: now.toISOString(),
          interval: "1h",
        }).toString()}`,
      ).catch(() => null),
    ]);

    if (!monthRes.ok) return undefined;
    const payload = Schema.decodeUnknownSync(RawUsagePayload)(await monthRes.json());
    const GiB = 1024 ** 3;

    let cpuSeconds = 0;
    let memByteSec = 0;
    let coldStorageByteSec = 0;
    for (const bucket of payload.usage ?? []) {
      cpuSeconds += bucket.cpu_time_sec ?? 0;
      memByteSec += bucket.reserved_memory_byte_sec ?? 0;
      coldStorageByteSec += bucket.storage_byte_sec ?? 0;
    }
    const ramGbHours = memByteSec / (GiB * 3600);
    const elapsedSec = Math.max(1, (now.getTime() - monthStart.getTime()) / 1000);
    const storageGbAvg = coldStorageByteSec / (GiB * elapsedSec);

    let series24h: Sprites2UsageBucketPoint[] | undefined;
    if (seriesRes?.ok) {
      const seriesPayload = Schema.decodeUnknownOption(RawUsagePayload)(
        await seriesRes.json().catch(() => null),
      );
      if (Option.isSome(seriesPayload) && seriesPayload.value.usage) {
        series24h = seriesPayload.value.usage.map((b) => ({
          start: b.start ?? "",
          cpuSeconds: Math.round((b.cpu_time_sec ?? 0) * 10) / 10,
          ramGbHours: Math.round(((b.reserved_memory_byte_sec ?? 0) / (GiB * 3600)) * 1000) / 1000,
        }));
      }
    }

    const summary: Sprites2UsageSummary = {
      cpuSeconds: Math.round(cpuSeconds * 10) / 10,
      ramGbHours: Math.round(ramGbHours * 100) / 100,
      storageGbAvg: Math.round(storageGbAvg * 100) / 100,
      partial: Boolean(payload.partial),
    };
    return series24h ? { ...summary, series24h } : summary;
  }

  /** Organization-wide month-to-date usage grouped by Sprite (for Grafana / Prometheus export). */
  async getOrgUsageBySprite() {
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const { byName } = await readSpriteUsage(this.#token, monthStart, now);
    return Array.from(byName, ([spriteName, usage]) => ({
      spriteName,
      cpuSeconds: usage.cpuSeconds,
      ramGbHours: usage.ramGbHours,
      storageGbAvg: usage.storageGbAvg,
      estimatedMonthlyUsd: usage.costUsd,
    }));
  }
}

/** Collects live CPU, memory, disk, load, and T3 RSS metrics from any Sprite in one exec call. */
export async function collectSpriteLiveMetrics(
  execFn: (input: {
    readonly name: string;
    readonly cmd: ReadonlyArray<string>;
  }) => Promise<WorkerExecResult>,
  spriteName: string,
  extra?: { readonly spriteStatus?: string; readonly usage?: Sprites2UsageSummary },
): Promise<SpriteLiveMetrics> {
  const script = [
    "cpus=$(nproc 2>/dev/null || echo 1)",
    'mem_line=$(free -m | awk "/^Mem:/ {print \\$2,\\$3,\\$7}")',
    'rss_kb=$(ps -eo rss,args | awk "/t3 serve/ && !/awk/ {sum+=\\$1} END {print sum+0}")',
    'df_line=$(df -h /home/sprite | awk "NR==2 {print \\$2,\\$3,\\$5}")',
    'load=$(cut -d" " -f1-3 /proc/loadavg)',
    "up=$(cut -d. -f1 /proc/uptime)",
    'printf "%s|%s|%s|%s|%s|%s\\n" "$cpus" "$mem_line" "$rss_kb" "$df_line" "$load" "$up"',
  ].join("; ");

  const res = await execFn({ name: spriteName, cmd: ["bash", "-c", script] });
  if (res.exitCode !== 0) {
    throw new Error(`Metrics probe failed (${res.exitCode}): ${res.stderr.slice(0, 160)}`);
  }
  const line = res.stdout.trim().split("\n").at(-1) ?? "";
  const [cpusStr, memStr = "", rssStr = "0", dfStr = "", loadAvg = "", upStr = "0"] =
    line.split("|");
  const [memTotal = "0", memUsed = "0", memAvail = "0"] = memStr.trim().split(/\s+/);
  const [diskTotal = "0G", diskUsed = "0G", diskPct = "0%"] = dfStr.trim().split(/\s+/);

  let metrics: SpriteLiveMetrics = {
    cpus: Number.parseInt(cpusStr || "1", 10) || 1,
    memTotalMb: Number.parseInt(memTotal, 10) || 0,
    memUsedMb: Number.parseInt(memUsed, 10) || 0,
    memAvailableMb: Number.parseInt(memAvail, 10) || 0,
    t3RssMb: Math.round((Number.parseInt(rssStr, 10) || 0) / 1024),
    diskTotal,
    diskUsed,
    diskUsedPercent: diskPct,
    loadAvg: loadAvg.trim(),
    uptimeSeconds: Number.parseInt(upStr, 10) || 0,
  };
  if (extra?.spriteStatus) metrics = { ...metrics, spriteStatus: extra.spriteStatus };
  if (extra?.usage) metrics = { ...metrics, usage: extra.usage };
  return metrics;
}
