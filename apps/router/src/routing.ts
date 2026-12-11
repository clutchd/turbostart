import { RESERVED_HANDLES, normalizeHandle } from "@turbostart/core";

export type HostClassification =
  | { readonly kind: "control" }
  | { readonly kind: "tenant"; readonly handle: string };

const CONTROL_SUBDOMAINS = new Set(["www", "api", "app", "admin", "dashboard"]);

/** Classify an incoming request host as control-plane vs customer tenant `<handle>.<baseDomain>`. */
export const classifyHost = (rawHost: string, baseDomain: string): HostClassification => {
  const host = rawHost.toLowerCase().split(":")[0]?.trim() ?? "";
  const domain = baseDomain.toLowerCase().trim();

  if (
    host === "" ||
    host === domain ||
    host === "localhost" ||
    host === "127.0.0.1" ||
    host.endsWith(".workers.dev") ||
    host.endsWith(".localhost")
  ) {
    return { kind: "control" };
  }

  const suffix = `.${domain}`;
  if (!host.endsWith(suffix)) {
    return { kind: "control" };
  }

  const label = host.slice(0, -suffix.length);
  if (
    label.includes(".") ||
    CONTROL_SUBDOMAINS.has(label) ||
    label.startsWith("api-") ||
    RESERVED_HANDLES.has(label)
  ) {
    return { kind: "control" };
  }

  return { kind: "tenant", handle: normalizeHandle(label) };
};

/** Rewrite an incoming browser or T3 Code mobile request onto the customer's Fly Sprite origin. */
export const buildUpstreamRequest = (request: Request, spriteUrl: string): Request => {
  const incomingUrl = new URL(request.url);
  const upstreamBase = new URL(spriteUrl);
  const targetUrl = new URL(incomingUrl.pathname + incomingUrl.search, upstreamBase);

  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.set("x-forwarded-host", incomingUrl.host);
  headers.set("x-forwarded-proto", incomingUrl.protocol.replace(":", "") || "https");

  // Fly.io overwrites Host and X-Forwarded-Host with *.sprites.app before T3 Code sees them.
  // Translate Origin ONLY when it strictly matches the tenant's own public origin so same-origin
  // browser cookies & WebSockets pass T3 Code's CSRF check while cross-origin sites still fail.
  const incomingOrigin = headers.get("origin");
  if (incomingOrigin && incomingOrigin.toLowerCase() === incomingUrl.origin.toLowerCase()) {
    headers.set("origin", upstreamBase.origin);
  }

  const init: RequestInit = {
    method: request.method,
    headers,
    redirect: "manual",
  };

  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
  }

  return new Request(targetUrl.toString(), init);
};

export const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

export const renderStatusPage = (input: {
  readonly status: number;
  readonly title: string;
  readonly message: string;
  readonly detail?: string;
}): Response => {
  const detailBlock = input.detail ? `<p class="detail">${escapeHtml(input.detail)}</p>` : "";

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(input.title)} · turbostart</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      background: #0a0a0b;
      color: #e4e4e7;
      font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    main {
      width: 100%;
      max-width: 440px;
      border: 1px solid #27272a;
      border-radius: 10px;
      padding: 24px;
      background: #111113;
    }
    .eyebrow {
      margin: 0 0 10px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      color: #a1a1aa;
      letter-spacing: 0.04em;
      text-transform: uppercase;
    }
    h1 { margin: 0 0 10px; font-size: 18px; font-weight: 600; color: #fafafa; }
    p { margin: 0; font-size: 14px; line-height: 1.55; color: #a1a1aa; }
    .detail {
      margin-top: 14px;
      padding-top: 14px;
      border-top: 1px solid #27272a;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      color: #71717a;
    }
  </style>
</head>
<body>
  <main>
    <p class="eyebrow">turbostart · HTTP ${input.status}</p>
    <h1>${escapeHtml(input.title)}</h1>
    <p>${escapeHtml(input.message)}</p>
    ${detailBlock}
  </main>
</body>
</html>`;

  return new Response(html, {
    status: input.status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    },
  });
};
