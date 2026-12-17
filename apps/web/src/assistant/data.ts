import {
  instructions,
  listText,
  readAssistant,
  type Assistant,
  type Report,
} from "@turbostart/core";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

export interface Host {
  kind: "canary" | "local" | "device";
  ai: boolean;
  offline?: boolean;
  googleClient?: string;
  revision: string | null;
  report: Report | null;
  state: Assistant | null;
}
export const device: Host = {
  kind: "device",
  ai: false,
  revision: null,
  report: null,
  state: null,
};
export type AssistantRequestBody =
  | { readonly note: string; readonly model?: Assistant["model"] }
  | { readonly revision: string | null; readonly state: Assistant };

export async function call(
  path: string,
  method = "GET",
  data?: AssistantRequestBody,
  signal?: AbortSignal,
) {
  const init: RequestInit = {
    method,
    signal,
    redirect: "error",
    cache: "no-store",
  };
  if (data) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(data);
  }
  const r = await fetch("/assistant-api/" + path, init);
  if (!r.headers.get("content-type")?.includes("application/json"))
    throw new Error("Reconnect to the assistant to use this feature.");
  const payload = await r.json();
  if (!r.ok) throw new Error(payload.error ?? "Couldn’t save your changes. Try again.");
  return payload;
}

export async function connect(signal?: AbortSignal): Promise<Host> {
  const host: Host = await call("state", "GET", undefined, signal);
  if (!["local", "canary"].includes(host.kind) || (host.state && !readAssistant(host.state)))
    throw new Error("Couldn’t read your assistant.");
  return host;
}
export function download(name: string, data: Uint8Array) {
  const a = document.createElement("a");
  const url = URL.createObjectURL(
    new Blob([new Uint8Array(data)], { type: "application/octet-stream" }),
  );
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
}
function offlinePage(files: Record<string, Uint8Array>, json: Uint8Array) {
  function asset(name: string, mime: string) {
    const bytes = files[name];
    if (!bytes) throw new Error("Download incomplete. Please try again.");
    return "data:" + mime + ";base64," + btoa(strFromU8(bytes, true));
  }
  const css = strFromU8(files["style.css"] ?? new Uint8Array()).replace(
    "/fonts/geist-latin-wght-normal.woff2",
    asset("fonts/geist-latin-wght-normal.woff2", "font/woff2"),
  );
  // JSON in a raw text element must never be able to close the element.
  const snapshot = strFromU8(json).replaceAll("<", "\\u003c");
  return strToU8(`<!doctype html><html lang="en"><head><meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src data:; style-src 'unsafe-inline'; font-src data:; img-src data:; base-uri 'none'; form-action 'none'">
  <meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Turbostart · Offline</title><style>${css}</style></head><body><div id="root"></div>
  <script type="application/json" id="assistant-backup" data-id="${crypto.getRandomValues(new Uint32Array(4)).join("-")}">${snapshot}</script>
  <script type="module" src="${asset("app.js", "text/javascript")}"></script></body></html>`);
}
export async function backup(state: Assistant, local: boolean) {
  const bytes = strToU8(JSON.stringify(readAssistant(state), null, 2) + "\n");
  if (local) return download("assistant.json", bytes);
  const r = await fetch("/assistant-base.zip", { redirect: "error", cache: "no-store" });
  if (!r.ok) throw new Error("Couldn’t download the Linux files. Try again.");
  const files = unzipSync(new Uint8Array(await r.arrayBuffer()));
  if (!files["host.mjs"] || !files["Start.sh"])
    throw new Error("The Linux files aren’t available in this build.");
  download(
    "turbostart.zip",
    zipSync({
      ...files,
      "Start.sh": [files["Start.sh"], { os: 3, attrs: 0o100755 << 16 }],
      "Start with my app.sh": [
        strToU8('#!/bin/sh\ncd "$(dirname "$0")" || exit 1\nexec sh ./Start.sh --with-app\n'),
        { os: 3, attrs: 0o100755 << 16 },
      ],
      "assistant.json": bytes,
      "Turbostart.html": offlinePage(files, bytes),
      "AGENTS.md": strToU8(instructions(state)),
      "Groceries.md": strToU8(listText(state)),
    }),
  );
}
export async function restore(file: File) {
  if (file.size > 10000000) throw new Error("Choose a Turbostart backup under 10 MB.");
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const json = file.name.toLowerCase().endsWith(".zip")
      ? unzipSync(bytes, {
          filter: (entry) => entry.name === "assistant.json" && entry.originalSize <= 240000,
        })["assistant.json"]
      : bytes;
    if (json && json.byteLength <= 240000) {
      const state = readAssistant(JSON.parse(strFromU8(json)));
      if (state) return state;
    }
  } catch {
    /* Never execute or extract files supplied by an import. */
  }
  throw new Error("Choose a valid Turbostart zip or assistant.json file.");
}
