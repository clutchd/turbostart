const SPRITES_API_BASE = "https://api.sprites.dev/v1";

export interface WorkerSpriteInfo {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly status: "cold" | "warm" | "running";
  readonly labels: ReadonlyArray<string>;
}

export interface WorkerExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface WorkerCheckpoint {
  readonly id: string;
  readonly comment?: string;
  readonly createTime?: string;
}

interface CachedToken {
  readonly key: string;
  readonly token: string;
  readonly expiresAt: number;
}

let cachedSpritesToken: CachedToken | undefined;

function normalizeFlyAuthHeader(rawToken: string): string {
  const trimmed = rawToken.trim();
  if (trimmed.startsWith("FlyV1 ") || trimmed.startsWith("Bearer ")) {
    return trimmed;
  }
  return `Bearer ${trimmed}`;
}

function parseSpritesExecFrames(bytes: Uint8Array): WorkerExecResult | undefined {
  if (bytes.length === 0) return { stdout: "", stderr: "", exitCode: 0 };
  if ((bytes[0] ?? 255) > 3) return undefined;

  let end = bytes.length;
  let exitCode = 0;
  if (end >= 2 && bytes[end - 2] === 3) {
    exitCode = bytes[end - 1] ?? 0;
    end -= 2;
  }

  let stdout = "";
  let stderr = "";
  if (end > 1) {
    const channel = bytes[0];
    const decoded = new TextDecoder().decode(bytes.subarray(1, end));
    if (channel === 2) {
      stderr = decoded;
    } else {
      stdout = decoded;
    }
  }
  return { stdout, stderr, exitCode };
}

export class WorkerSpritesClient {
  readonly #flyApiToken: string;
  readonly #orgSlug: string;

  constructor(flyApiToken: string, orgSlug = "turbostart") {
    this.#flyApiToken = flyApiToken.trim();
    this.#orgSlug = orgSlug;
  }

  async #getBearer(): Promise<string> {
    const cacheKey = `${this.#orgSlug}:${this.#flyApiToken.slice(0, 16)}`;
    const now = Date.now();
    if (
      cachedSpritesToken &&
      cachedSpritesToken.key === cacheKey &&
      cachedSpritesToken.expiresAt > now
    ) {
      return cachedSpritesToken.token;
    }

    const res = await fetch(
      `${SPRITES_API_BASE}/organizations/${encodeURIComponent(this.#orgSlug)}/tokens`,
      {
        method: "POST",
        headers: {
          authorization: normalizeFlyAuthHeader(this.#flyApiToken),
          "content-type": "application/json",
        },
        body: "{}",
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Fly Sprites token exchange failed (${res.status}): ${text.slice(0, 200)}`);
    }
    const payload = (await res.json()) as { readonly token?: string };
    if (!payload.token) {
      throw new Error("Fly Sprites token exchange returned no token");
    }

    cachedSpritesToken = {
      key: cacheKey,
      token: payload.token,
      expiresAt: now + 5 * 60 * 1000,
    };
    return payload.token;
  }

  async #request(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.#getBearer();
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    return fetch(`${SPRITES_API_BASE}${path}`, { ...init, headers });
  }

  async getSprite(name: string): Promise<WorkerSpriteInfo | undefined> {
    const res = await this.#request(`/sprites/${encodeURIComponent(name)}`);
    if (res.status === 404) return undefined;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`getSprite(${name}) failed (${res.status}): ${text.slice(0, 200)}`);
    }
    const raw = (await res.json()) as {
      readonly id: string;
      readonly name: string;
      readonly url: string;
      readonly status: "cold" | "warm" | "running";
      readonly labels?: ReadonlyArray<string>;
    };
    return {
      id: raw.id,
      name: raw.name,
      url: raw.url,
      status: raw.status,
      labels: raw.labels ?? [],
    };
  }

  async ensureSprite(name: string, labels: ReadonlyArray<string>): Promise<WorkerSpriteInfo> {
    const existing = await this.getSprite(name);
    if (existing) return existing;

    const res = await this.#request("/sprites", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name,
        url_settings: { auth: "public" },
        labels: [...labels],
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`createSprite(${name}) failed (${res.status}): ${text.slice(0, 200)}`);
    }
    const raw = (await res.json()) as {
      readonly id: string;
      readonly name: string;
      readonly url: string;
      readonly status: "cold" | "warm" | "running";
      readonly labels?: ReadonlyArray<string>;
    };
    return {
      id: raw.id,
      name: raw.name,
      url: raw.url,
      status: raw.status,
      labels: raw.labels ?? [],
    };
  }

  async writeFile(input: {
    readonly name: string;
    readonly path: string;
    readonly content: string;
    readonly mode?: string;
  }): Promise<void> {
    const params = new URLSearchParams({
      path: input.path,
      workingDir: "/",
      mkdir: "true",
    });
    if (input.mode) params.set("mode", input.mode);

    const res = await this.#request(
      `/sprites/${encodeURIComponent(input.name)}/fs/write?${params.toString()}`,
      {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        body: new TextEncoder().encode(input.content),
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`writeFile(${input.path}) failed (${res.status}): ${text.slice(0, 200)}`);
    }
  }

  async readFile(name: string, path: string): Promise<string | undefined> {
    const params = new URLSearchParams({ path, workingDir: "/" });
    const res = await this.#request(
      `/sprites/${encodeURIComponent(name)}/fs/read?${params.toString()}`,
    );
    if (res.status === 404) return undefined;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`readFile(${path}) failed (${res.status}): ${text.slice(0, 200)}`);
    }
    return res.text();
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
      throw new Error(`exec(${input.name}) failed (${res.status}): ${text.slice(0, 240)}`);
    }

    const framed = parseSpritesExecFrames(bytes);
    if (framed) return framed;

    const text = new TextDecoder().decode(bytes);
    try {
      const parsed = JSON.parse(text) as {
        readonly stdout?: string;
        readonly stderr?: string;
        readonly exit_code?: number;
      };
      return {
        stdout: parsed.stdout ?? "",
        stderr: parsed.stderr ?? "",
        exitCode: parsed.exit_code ?? 0,
      };
    } catch {
      return { stdout: text, stderr: "", exitCode: 0 };
    }
  }

  async putService(input: {
    readonly name: string;
    readonly serviceName: string;
    readonly cmd: string;
    readonly args: ReadonlyArray<string>;
    readonly dir?: string;
    readonly httpPort: number;
  }): Promise<void> {
    const res = await this.#request(
      `/sprites/${encodeURIComponent(input.name)}/services/${encodeURIComponent(input.serviceName)}`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cmd: input.cmd,
          args: [...input.args],
          dir: input.dir,
          http_port: input.httpPort,
        }),
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `putService(${input.serviceName}) failed (${res.status}): ${text.slice(0, 200)}`,
      );
    }
    await res.text().catch(() => undefined);
  }

  async restartService(name: string, serviceName: string): Promise<void> {
    const res = await this.#request(
      `/sprites/${encodeURIComponent(name)}/services/${encodeURIComponent(serviceName)}/restart`,
      { method: "POST" },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `restartService(${serviceName}) failed (${res.status}): ${text.slice(0, 200)}`,
      );
    }
    await res.text().catch(() => undefined);
  }

  async listCheckpoints(name: string): Promise<ReadonlyArray<WorkerCheckpoint>> {
    const res = await this.#request(`/sprites/${encodeURIComponent(name)}/checkpoints`);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`listCheckpoints(${name}) failed (${res.status}): ${text.slice(0, 200)}`);
    }
    const items = (await res.json()) as ReadonlyArray<{
      readonly id: string;
      readonly comment?: string;
      readonly create_time?: string;
    }>;
    return items.map((item) => ({
      id: item.id,
      comment: item.comment,
      createTime: item.create_time,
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
      throw new Error(`createCheckpoint(${name}) failed (${res.status}): ${text.slice(0, 200)}`);
    }
    await res.text().catch(() => undefined);
    const listed = await this.listCheckpoints(name);
    const latest = listed.at(-1);
    return latest ?? { id: "v1", comment };
  }

  async restoreCheckpoint(name: string, checkpointId: string): Promise<void> {
    const res = await this.#request(
      `/sprites/${encodeURIComponent(name)}/checkpoints/${encodeURIComponent(checkpointId)}/restore`,
      { method: "POST" },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `restoreCheckpoint(${checkpointId}) failed (${res.status}): ${text.slice(0, 200)}`,
      );
    }
    await res.text().catch(() => undefined);
  }
}
