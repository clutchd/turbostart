import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import {
  applications,
  instructions,
  listText,
  plannerPrompt,
  readProposal,
  readAssistant,
  review,
  shoppingPrompt,
  modelText,
  suggestions,
  type Assistant,
  type Proposal,
  type Report,
} from "@turbostart/core";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

type HostResponse =
  | { readonly error: string }
  | {
      readonly state: Assistant;
      readonly revision: string;
      readonly report: Report | null;
      readonly kind: "local";
      readonly ai: boolean;
    }
  | { readonly proposal: Proposal | undefined }
  | { readonly items: readonly string[] }
  | { readonly revision: string };

const NotePayloadSchema = Schema.Struct({
  note: Schema.String.check(Schema.isMaxLength(1200)),
});

process.chdir(fileURLToPath(new URL(".", import.meta.url)));
process.umask(0o077);
const options = process.env;
const port = Number(options.PORT ?? "4317");
const host = "127.0.0.1:" + port;
const origin = "http://" + host;
const parsed = readAssistant(JSON.parse(readFileSync("assistant.json", "utf8")));
if (!parsed) throw new Error("Choose a valid assistant.json file.");
let state: Assistant = parsed;
let revision = randomUUID();
let report: Report | null = null;

function write(name: string, data: string) {
  const tmp = name + "." + randomUUID();
  writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
  renameSync(tmp, name);
}
function save(next: Assistant) {
  write("Groceries.md", listText(next));
  write("AGENTS.md", instructions(next));
  write("assistant.json", JSON.stringify(next, null, 2) + "\n");
  state = next;
  revision = randomUUID();
}
function check() {
  const next = review(state, Date.now(), report);
  if (next !== report) {
    write("daily-check.json", JSON.stringify(next, null, 2) + "\n");
    report = next;
  }
}

const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript"]],
  ["/style.css", ["style.css", "text/css"]],
  ["/fonts/geist-latin-wght-normal.woff2", ["fonts/geist-latin-wght-normal.woff2", "font/woff2"]],
  ["/favicon.svg", ["favicon.svg", "image/svg+xml"]],
] as const);
const endpoint = options.AI_BASE_URL?.replace(/\/+$/, "");
const model = options.AI_MODEL;
async function suggest(note: string, plan: boolean) {
  if (!endpoint || !model) throw new Error("AI isn't configured.");
  const url = new URL(endpoint + "/chat/completions");
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  )
    throw new Error("Choose HTTPS or a local service.");
  const headers = new Headers({ "content-type": "application/json" });
  if (options.AI_KEY) headers.set("Authorization", "Bearer " + options.AI_KEY);
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    headers,
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: plan ? plannerPrompt : shoppingPrompt },
        { role: "user", content: note },
      ],
      max_tokens: 300,
    }),
  });
  if (!response.ok) throw new Error("Check your AI settings.");
  const text = modelText(await response.json());
  return plan ? { proposal: readProposal(text) } : { items: suggestions(text) };
}

let companion: ChildProcess | undefined;
function launch() {
  if (state.application === "builtin") return;
  if (companion) return;
  const env = { ...options };
  delete env.AI_BASE_URL;
  delete env.AI_KEY;
  delete env.AI_MODEL;
  const app = applications[state.application];
  const port = options.COMPANION_PORT ?? String(app.port);
  companion = spawn(app.executable, app.args(port, process.cwd()), { env, stdio: "inherit" });
  companion.on("error", () =>
    console.error("Install " + app.name + " from " + app.home + " and try again."),
  );
  companion.on("close", () => {
    companion = undefined;
  });
}

async function serve(req: IncomingMessage, res: ServerResponse) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  );
  const send = (value: HostResponse, status = 200) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(value));
  };
  const path = req.url?.split("?")[0] ?? "";
  if (
    req.headers.host !== host ||
    (req.headers.origin && req.headers.origin !== origin) ||
    (req.headers["sec-fetch-site"] === "cross-site" && path !== "/")
  )
    return send({ error: "Use the local address." }, 403);
  if (req.method === "GET") {
    if (path === "/assistant-api/state")
      return send({ state, revision, report, kind: "local", ai: !!endpoint && !!model });
    const file = [...assets].find(([url]) => url === path)?.[1];
    if (!file) return send({ error: "Not found." }, 404);
    const bytes = readFileSync(file[0]);
    res.writeHead(200, { "Content-Type": file[1] });
    res.end(bytes);
    return;
  }
  if (req.headers.origin !== origin || req.headers["content-type"] !== "application/json")
    return send({ error: "Open your local assistant." }, 403);
  let body = "";
  req.setEncoding("utf8");
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 240000) return send({ error: "File is too large." }, 413);
  }
  const payload: unknown = JSON.parse(body);
  if (!Predicate.isObjectOrArray(payload)) return send({ error: "Invalid request." }, 400);
  const plan = path === "/assistant-api/plan";
  if ((plan || path === "/assistant-api/suggest") && req.method === "POST") {
    const noteRequest = Schema.decodeUnknownOption(NotePayloadSchema)(payload);
    if (Option.isSome(noteRequest)) return send(await suggest(noteRequest.value.note, plan));
  }
  if (
    path === "/assistant-api/state" &&
    req.method === "PUT" &&
    Predicate.hasProperty(payload, "state")
  ) {
    if (!Predicate.hasProperty(payload, "revision") || payload.revision !== revision)
      return send({ error: "Reload to get the latest list." }, 409);
    const next = readAssistant(payload.state);
    if (!next) return send({ error: "Check your settings." }, 400);
    save(next);
    check();
    return send({ revision });
  }
  send({ error: "Not found." }, 404);
}
const server = createServer((req, res) => {
  serve(req, res).catch(() => {
    if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Check the settings and permissions on this computer." }));
  });
});
server.on("error", () => {
  console.error("Cannot start. Choose a free port with PORT=4318 sh Start.sh.");
  process.exitCode = 1;
});
server.listen(port, "127.0.0.1", () => {
  check();
  setInterval(check, 60000).unref();
  console.log("Your assistant is ready at " + origin);
  if (process.argv.includes("--with-app")) launch();
  if (options.DISPLAY || options.WAYLAND_DISPLAY)
    spawn("xdg-open", [origin], { stdio: "ignore" }).on("error", () => {});
});
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => {
    companion?.kill();
    server.close();
  });
