// Workers HTTP, Durable Object storage and the WebAssembly ABI. The same
// Blood entry point renders HTML and handles API requests without browser JS.
import wasm from "./dist/edge.wasm";

const utf8 = new TextEncoder();
const box = "__Host-turbostart_sandbox_preview";
const session = "__Host-turbostart_session_preview";
const lifetime = 86400000;
const cookie = (name, value) =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${value ? "86400" : "0"}`;
const hex = (bytes) => Array.from(bytes, (x) => x.toString(16).padStart(2, "0")).join("");
const deny = (status) => new Response(null, { status, headers: { "Cache-Control": "no-store" } });

function invoke(request, state, metadata) {
  const e = new WebAssembly.Instance(wasm, {}).exports;
  e.__wasm_call_ctors();
  const bytes = utf8.encode(JSON.stringify({ request, state, ...metadata }));
  const capacity = 2097152;
  const input = e.blood_alloc(bytes.length, 16) >>> 0;
  const output = e.blood_alloc(capacity, 16) >>> 0;
  new Uint8Array(e.memory.buffer).set(bytes, input);
  const size = Number(e.turbostart_public(input, bytes.length, output, capacity));
  if (size <= 0 || size > capacity) throw new Error("Invalid Blood response");
  return JSON.parse(new TextDecoder().decode(new Uint8Array(e.memory.buffer, output, size)));
}

async function readBody(request) {
  if (!request.body) return "{}";
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let length = 0,
    text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    length += value.length;
    if (length > 65536) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

function render({ reply, csp }, method, identifier) {
  const headers = new Headers({
    "content-type": reply.html ? "text/html; charset=utf-8" : "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-turbostart-sandbox": "simulated",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy": csp,
  });
  if (reply.code) {
    headers.set("x-turbostart-preview-code", reply.code);
    headers.append("set-cookie", cookie(box, identifier));
  }
  if (reply.session)
    headers.append("set-cookie", cookie(session, reply.session === "-" ? "" : reply.session));
  return new Response(method === "HEAD" ? null : reply.body, { status: reply.status, headers });
}

async function registry(ns, key) {
  const bytes = await crypto.subtle.digest("SHA-256", utf8.encode(key));
  return ns.get(ns.idFromName("agent/" + hex(new Uint8Array(bytes))));
}

export class PreviewControl {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.ns = env.PREVIEW_CONTROL;
  }
  async alarm() {
    await this.ctx.storage.deleteAll();
  }
  async fetch(req) {
    const storage = this.ctx.storage;
    if (req.url === "https://agent.internal/") {
      if (req.method === "PUT") {
        await storage.put("box", await req.text());
        await storage.setAlarm(Date.now() + lifetime);
        return deny(204);
      }
      return new Response((await storage.get("box")) ?? "");
    }
    const request = await req.json();
    const id = this.ctx.id.toString();
    // No network calls inside the exclusive read/transition/write section.
    const result = await this.ctx.blockConcurrencyWhile(async () => {
      const record = await storage.get("blood-v1");
      const current = record?.expires > Date.now() ? record : undefined;
      const outcome = invoke(request, current?.state);
      if (!["GET", "HEAD"].includes(request.method) && (current || outcome.reply.code)) {
        const expires = current?.expires ?? Date.now() + lifetime;
        if (utf8.encode(JSON.stringify(outcome.state)).length > 1048576) return null;
        await storage.put("blood-v1", { state: outcome.state, expires });
        if (!current) await storage.setAlarm(expires);
      }
      return outcome;
    });
    if (!result) return deny(413);
    if (result.reply.token) {
      const key = await registry(this.ns, result.reply.token);
      await key.fetch("https://agent.internal/", { method: "PUT", body: id });
    }
    return render(result, request.method, id);
  }
}

export class AddressIndex {
  constructor(ctx) {
    this.ctx = ctx;
  }
  async fetch(req) {
    const key = new URL(req.url).pathname.slice(1);
    const store = this.ctx.storage;
    if (req.method === "GET") {
      const names = (await store.get("directory"))?.names;
      return deny(!names ? 503 : names.includes(key) ? 409 : 204);
    }
    if (key === "begin") {
      const revision = crypto.randomUUID();
      await store.put("directory", { revision, names: null });
      return new Response(revision);
    }
    const raw = await readBody(req);
    if (raw === null) return deny(413);
    const names = raw ? raw.split("\n") : [];
    if (!names.every((name) => /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/.test(name))) return deny(400);
    const accepted = await store.transaction(async (tx) => {
      const entry = await tx.get("directory");
      if (entry?.revision !== key || entry.names !== null) return false;
      await tx.put("directory", { revision: key, names });
      return true;
    });
    return deny(accepted ? 204 : 409);
  }
}

const origin = "https://ts-blood-preview-b7t4l.sprites.app";
async function handle(request, env) {
  const { origin: site, pathname: path, search } = new URL(request.url);
  const method = request.method;
  const write = !["GET", "HEAD"].includes(method);
  const directory = () =>
    env.ADDRESS_INDEX.get(env.ADDRESS_INDEX.idFromName("preview"), { locationHint: "wnam" });
  if (method === "POST" && path.startsWith("/api/_address-index/")) {
    const op = path.slice("/api/_address-index/".length);
    const token = request.headers.get("x-index-token");
    if (
      !/^[0-9a-f]{64}$/.test(token) ||
      !/^[0-9a-f]{64}$/.test(env.INDEX_TOKEN) ||
      !crypto.subtle.timingSafeEqual(utf8.encode(token), utf8.encode(env.INDEX_TOKEN))
    )
      return deny(404);
    if (op !== "begin" && !/^[a-f0-9-]{36}$/.test(op)) return deny(400);
    return directory().fetch("https://index/" + op, { method, body: request.body });
  }
  if (search.length > 4097) return deny(413);
  const body = await readBody(request);
  if (body === null) return deny(413);
  const prepared = invoke(
    {
      method,
      path,
      query: search.slice(1),
      body,
      now: Math.floor(Date.now() / 1000),
      random: write ? hex(crypto.getRandomValues(new Uint8Array(32))) : "",
      origin: site,
    },
    undefined,
    {
      prepare: true,
      cookies: request.headers.get("cookie") ?? "",
      authorization: request.headers.get("authorization") ?? "",
      source: request.headers.get("origin") ?? "",
    },
  );
  if (prepared.reply) return render(prepared, method, "");
  const { access, request: input } = prepared;
  if (!access.allowed) return deny(403);
  const ns = env.PREVIEW_CONTROL;
  let identifier = access.box;
  let indexed = false;
  if (input.bearer) {
    const bearer = input.bearer;
    const key = await registry(ns, bearer);
    identifier = await (await key.fetch("https://agent.internal/")).text();
    if (!identifier)
      return Response.json(
        { error: "Sign in required." },
        {
          status: 401,
          headers: { "x-turbostart-sandbox": "simulated", "cache-control": "no-store" },
        },
      );
  }
  for (const name of access.handles) {
    const result = await directory().fetch("https://index/" + name);
    if (result.status === 503) {
      const response = await fetch(origin + "/api/_native/availability?handle=" + name, {
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) return deny(503);
      input.taken = !(await response.json()).available;
    } else if ([204, 409].includes(result.status)) {
      indexed = true;
      input.taken = result.status === 409;
    } else return deny(503);
    if (input.taken) break;
  }
  let id;
  if (/^[0-9a-f]{64}$/.test(identifier)) {
    try {
      id = ns.idFromString(identifier);
    } catch {
      return deny(400);
    }
  }
  if (!id && access.fresh) id = ns.newUniqueId();
  if (!id || path === "/api/health") {
    const response = render(invoke(input), method, "");
    if (indexed) response.headers.set("X-Blood-Source", "index");
    return response;
  }
  return ns
    .get(id, { locationHint: "wnam" })
    .fetch("https://control.internal/", { method: "POST", body: JSON.stringify(input) });
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch {
      return deny(503);
    }
  },
};
