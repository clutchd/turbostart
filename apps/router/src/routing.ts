import { RESERVED_HANDLES, monthlyPriceUsd, type TenantRouteRecord } from "@turbostart/core";

export type HostClassification =
  | { readonly kind: "control" }
  | { readonly kind: "tenant"; readonly handle: string };

const CONTROL_SUBDOMAINS = new Set([
  "www",
  "api",
  "api-canary",
  "app",
  "admin",
  "canary",
  "dashboard",
]);

/** Reserved handles that intentionally route to a read-only public demo Sprite. */
const PUBLIC_DEMO_HANDLES = new Set(["studio"]);
export const isPublicDemoHandle = (handle: string) => PUBLIC_DEMO_HANDLES.has(handle);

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
  if (isPublicDemoHandle(label)) {
    return { kind: "tenant", handle: label };
  }

  if (
    label.includes(".") ||
    CONTROL_SUBDOMAINS.has(label) ||
    label.startsWith("api-") ||
    RESERVED_HANDLES.has(label)
  ) {
    return { kind: "control" };
  }

  return { kind: "tenant", handle: label };
};

export const SESSION_COOKIE_PATTERN = /(?:^|;\s*)t3_session(?:_[a-zA-Z0-9_-]+)?=[^\s;]{16,}/;
const AUTH_HEADER_PATTERN = /^(?:Bearer|DPoP)\s+\S{16,}$/i;
const DPOP_JWT_PATTERN = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;
export const T3_UPLOAD_PATH = /^\/api\/attachments\/upload\/eyJ[\w-]{32,}\.[\w-]{43}$/;
const T3_ASSET_PATH = /^\/api\/assets\/eyJ[\w-]{32,}\.[\w-]{43}\/[^/]+$/;

// T3 Desktop strips its synthetic Origin but keeps the requested method on preflights.
const isPreflightFor = (request: Request, method: "POST" | "GET"): boolean =>
  request.method === "OPTIONS" && request.headers.get("access-control-request-method") === method;

export const hasTenantCredential = (request: Request): boolean => {
  const cookie = request.headers.get("cookie") ?? "";
  if (SESSION_COOKIE_PATTERN.test(cookie)) return true;

  const authorization = request.headers.get("authorization")?.trim() ?? "";
  if (AUTH_HEADER_PATTERN.test(authorization)) return true;

  const dpop = request.headers.get("dpop")?.trim() ?? "";
  if (DPOP_JWT_PATTERN.test(dpop)) return true;

  return false;
};

/** Whether an incoming tenant request hits an unauthenticated T3 auth/pairing handshake route. */
export const isTenantAuthHandshakeRequest = (request: Request): boolean => {
  const method = request.method.toUpperCase();
  const path = new URL(request.url).pathname;
  if (
    (method === "GET" || method === "HEAD" || method === "OPTIONS") &&
    (path === "/pair" || path === "/pair/" || path === "/api/auth/session")
  ) {
    return true;
  }
  if (
    (method === "POST" || method === "OPTIONS") &&
    (path === "/api/auth/browser-session" || path === "/oauth/token")
  ) {
    return true;
  }
  return (
    isPreflightFor(request, "POST") &&
    /^\/api\/auth\/websocket-ticket(?:\/(?:rpc|media))?$/.test(path)
  );
};

/**
 * Edge wake-protection gate for `<handle>.turbostart.dev`:
 * Prevents unauthenticated bots, scanners, and random visits to `/` from waking
 * a sleeping Fly Sprite (and costing CPU/RAM). Legitimate paired browsers
 * (`t3_session_*` cookie), official mobile/desktop apps (`Authorization` / `DPoP`
 * headers), WebSocket ticket upgrades, and exact T3 pairing/metadata/asset routes
 * pass through.
 */
export const shouldAllowTenantRequest = (request: Request): boolean => {
  if (hasTenantCredential(request)) return true;

  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (
    request.headers.get("upgrade")?.toLowerCase() === "websocket" &&
    (path === "/ws" || path.startsWith("/ws/")) &&
    ["token", "wsTicket", "dpop"].some((param) => (url.searchParams.get(param)?.length ?? 0) >= 8)
  ) {
    return true;
  }

  if (isTenantAuthHandshakeRequest(request)) return true;

  // Desktop sends the credential in the URL. T3 verifies the signature and expiry.
  if (T3_UPLOAD_PATH.test(path)) return method === "POST" || isPreflightFor(request, "POST");
  if (T3_ASSET_PATH.test(path)) return method === "GET" || isPreflightFor(request, "GET");

  if (
    (method === "GET" || method === "HEAD" || method === "OPTIONS") &&
    (path.startsWith("/.well-known/") ||
      path.startsWith("/assets/") ||
      path.startsWith("/favicon") ||
      path.startsWith("/icon") ||
      path.startsWith("/manifest") ||
      path.startsWith("/apple-touch-icon") ||
      path === "/robots.txt")
  ) {
    return true;
  }

  return false;
};

const PRIVATE_TENANT_ROBOTS_TXT = "User-agent: *\nDisallow: /\n";

/** Answer GET/HEAD /robots.txt for private tenants at the edge so crawlers do not wake sleeping Sprites. */
export const privateTenantRobotsResponse = (
  request: Request,
  route: Pick<TenantRouteRecord, "publicDemo">,
): Response | undefined => {
  if (route.publicDemo) return undefined;
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return undefined;
  if (new URL(request.url).pathname !== "/robots.txt") return undefined;
  return new Response(method === "HEAD" ? null : PRIVATE_TENANT_ROBOTS_TXT, {
    status: 200,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=86400",
    },
  });
};

export interface UpstreamRequestOptions {
  readonly originSecret?: string;
}

/** Rewrite an incoming browser or T3 Code mobile request onto the customer's Fly Sprite origin. */
export const buildUpstreamRequest = (
  request: Request,
  spriteUrl: string,
  options?: UpstreamRequestOptions,
): Request => {
  const incomingUrl = new URL(request.url);
  const upstreamBase = new URL(spriteUrl);
  const targetUrl = new URL(upstreamBase);
  targetUrl.pathname = incomingUrl.pathname;
  targetUrl.search = incomingUrl.search;

  const headers = new Headers(request.headers);
  // The tenant needs T3 credentials only. Keep Cloudflare Access, dashboard sessions, and client-forged edge headers out.
  for (const key of Array.from(headers.keys())) {
    if (key.startsWith("cf-access-") || key.startsWith("x-turbostart-")) headers.delete(key);
  }
  const tenantCookies = headers
    .get("cookie")
    ?.split(";")
    .filter(
      (cookie) => !/^(?:(?:__Host-)?turbostart_session|CF_Authorization=)/i.test(cookie.trim()),
    )
    .join(";");
  if (tenantCookies) headers.set("cookie", tenantCookies);
  else headers.delete("cookie");
  headers.delete("host");
  headers.set("x-forwarded-host", incomingUrl.host);
  headers.set("x-turbostart-host", incomingUrl.host);
  headers.set("x-forwarded-proto", incomingUrl.protocol.replace(":", "") || "https");

  const clientIp = headers.get("cf-connecting-ip")?.trim();
  if (clientIp && /^[\da-fA-F.:]{2,45}$/.test(clientIp)) {
    headers.set("x-turbostart-client-ip", clientIp);
  }
  const cfRay = headers.get("cf-ray")?.trim();
  if (cfRay && /^[a-zA-Z0-9-]{4,64}$/.test(cfRay)) {
    headers.set("x-turbostart-cf-ray", cfRay);
  }
  if (options?.originSecret) {
    headers.set("x-turbostart-origin-secret", options.originSecret);
  }

  // Fly.io overwrites Host and X-Forwarded-Host with *.sprites.app before reaching the Sprite.
  // Translate Origin ONLY when it strictly matches the tenant's public origin so legacy Sprites
  // without host-proxy still pass CSRF, and signal host-proxy to restore the real public Origin.
  const incomingOrigin = headers.get("origin");
  if (incomingOrigin && incomingOrigin.toLowerCase() === incomingUrl.origin.toLowerCase()) {
    headers.set("origin", upstreamBase.origin);
    headers.set("x-turbostart-origin-same", "1");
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

/**
 * Edge method/path guard for a read-only public demo Sprite (e.g. `studio.turbostart.dev`).
 * Only read requests and T3 Code's short-lived WebSocket ticket mint are allowed; T3 Code's
 * scoped `orchestration:read` + `filesystem:read` token enforces read-only on the WS itself.
 */
export const isAllowedPublicDemoRequest = (request: Request): boolean => {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return true;
  }
  const url = new URL(request.url);
  if (method === "POST" && url.pathname === "/api/auth/websocket-ticket") {
    return true;
  }
  return false;
};

/** Build an upstream request for a read-only demo Sprite with edge-injected bearer auth. */
export const buildPublicDemoUpstreamRequest = (
  request: Request,
  spriteUrl: string,
  bearerToken: string,
  options?: UpstreamRequestOptions,
): Request => {
  const upstream = buildUpstreamRequest(request, spriteUrl, options);
  const headers = new Headers(upstream.headers);
  headers.delete("cookie");
  headers.set("authorization", `Bearer ${bearerToken}`);
  const init: RequestInit = {
    method: upstream.method,
    headers,
    redirect: "manual",
  };
  if (upstream.method !== "GET" && upstream.method !== "HEAD") {
    init.body = upstream.body;
  }
  return new Request(upstream.url, init);
};

const buildDemoHeadSnippet = (baseDomain: string): string => {
  const origins = JSON.stringify([`https://${baseDomain}`, `https://canary.${baseDomain}`]);
  return [
    "<style data-turbostart-demo>.chat-banner-lane{display:none!important}</style>",
    `<style data-turbostart-demo>
      #turbostart-demo-bar {display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 16px;height:44px;background:#17141f;color:#d9d5e4;font:500 13px/1.2 system-ui,sans-serif}
      #turbostart-demo-bar a {display:flex;align-items:center;height:100%;color:#ccb4ff;text-decoration:none;font-weight:600}
      #turbostart-demo-bar a:hover {text-decoration:underline}
      #turbostart-demo-bar + #root {height:calc(100dvh - 44px)!important;min-height:0!important;contain:layout paint}
      #turbostart-demo-bar + #root :is([class~="h-dvh!"], [class~="h-svh"], [class~="h-dvh"]) {max-height:calc(100dvh - 44px)!important;min-height:0!important}
    </style>
    <script data-turbostart-demo>
      if (window.self === window.top) document.addEventListener("DOMContentLoaded", function () {
        var root = document.getElementById("root");
        if (!root) return;
        var bar = document.createElement("aside");
        bar.id = "turbostart-demo-bar";
        bar.textContent = "Read-only demo";
        var link = document.createElement("a");
        link.href = ${JSON.stringify(`https://${baseDomain}/?start=1`)};
        link.textContent = "Host yours from $${monthlyPriceUsd("starter")}/mo →";
        bar.append(link);
        root.before(bar);
      });
    </script>`,
    `<script data-turbostart-demo>(function(){var allowed=${origins};var isLocal=function(o){return /^http:\\/\\/(localhost|127\\.0\\.0\\.1)(:\\d+)?$/.test(o);};var okOrigin=function(o){return allowed.indexOf(o)!==-1||isLocal(o);};var parentOrigin="";if(document.referrer){try{var ro=new URL(document.referrer).origin;if(okOrigin(ro))parentOrigin=ro;}catch(e){}}if(window.self!==window.top){var interacted=false;var lastPing=0;var pingParent=function(){if(!parentOrigin)return;var now=Date.now();if(now-lastPing<5000)return;lastPing=now;try{window.parent.postMessage({type:"turbostart:activity"},parentOrigin);}catch(e){}};window.addEventListener("pointerdown",function(){interacted=true;pingParent();},true);["pointermove","wheel","keydown"].forEach(function(evt){window.addEventListener(evt,pingParent,{capture:true,passive:true});});var origFocus=HTMLElement.prototype.focus;HTMLElement.prototype.focus=function(){if(!interacted)return;return origFocus.apply(this,arguments);};}function apply(t,notify){if(t!=="dark"&&t!=="light")return;try{localStorage.setItem("t3code:theme",t);localStorage.setItem("t3code:theme-appearance-mode",t);localStorage.setItem("t3code:theme-follow-system","false");}catch(e){}document.documentElement.classList.toggle("dark",t==="dark");document.documentElement.style.colorScheme=t;if(notify){try{window.dispatchEvent(new StorageEvent("storage",{key:"t3code:theme",newValue:t}));window.dispatchEvent(new StorageEvent("storage",{key:"t3code:theme-appearance-mode",newValue:t}));}catch(e){}}}var q=new URLSearchParams(location.search).get("theme");if(q==="dark"||q==="light")apply(q,false);window.addEventListener("message",function(ev){if(!ev.data||ev.data.type!=="turbostart:theme")return;if(!okOrigin(ev.origin))return;parentOrigin=ev.origin;apply(ev.data.theme,true);});})();</script>`,
  ].join("");
};

/**
 * Allow framing of the read-only demo workspace strictly from turbostart origins,
 * strip upstream cookies, and inject demo banner hiding + theme sync into the SPA HTML.
 */
export const decoratePublicDemoResponse = async (
  response: Response,
  request: Request,
  baseDomain: string,
): Promise<Response> => {
  if (response.status === 101) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.delete("x-frame-options");
  headers.delete("set-cookie");

  const frameAncestors = `frame-ancestors 'self' https://${baseDomain} https://canary.${baseDomain} http://localhost:* http://127.0.0.1:*`;
  const existingCsp = headers.get("content-security-policy");
  if (existingCsp) {
    headers.set(
      "content-security-policy",
      /frame-ancestors\s+[^;]+/i.test(existingCsp)
        ? existingCsp.replace(/frame-ancestors\s+[^;]+/i, frameAncestors)
        : `${existingCsp}; ${frameAncestors}`,
    );
  } else {
    headers.set("content-security-policy", frameAncestors);
  }

  const contentType = headers.get("content-type") ?? "";
  const pathname = new URL(request.url).pathname;
  const isSpaHtml =
    contentType.toLowerCase().includes("text/html") &&
    !pathname.startsWith("/api/") &&
    !pathname.startsWith("/attachments/");

  if (!isSpaHtml) {
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const html = await response.text();
  const snippet = buildDemoHeadSnippet(baseDomain);
  const patched = html.includes("<head>")
    ? html.replace("<head>", `<head>${snippet}`)
    : `${snippet}${html}`;
  headers.delete("content-length");
  headers.delete("content-encoding");

  return new Response(patched, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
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
  readonly actionHref?: string;
  readonly actionLabel?: string;
}): Response => {
  const detailBlock = input.detail ? `<p class="detail">${escapeHtml(input.detail)}</p>` : "";
  const actionBlock =
    input.actionHref && input.actionLabel
      ? `<a class="action" href="${escapeHtml(input.actionHref)}">${escapeHtml(input.actionLabel)}</a>`
      : "";

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="icon" href="data:,">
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
      border-radius: 8px;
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
    .action {
      display: inline-block;
      margin-top: 16px;
      padding: 9px 14px;
      border-radius: 6px;
      background: #fafafa;
      color: #0a0a0b;
      font-size: 13px;
      font-weight: 500;
      text-decoration: none;
    }
  </style>
</head>
<body>
  <main>
    <p class="eyebrow">turbostart · HTTP ${input.status}</p>
    <h1>${escapeHtml(input.title)}</h1>
    <p>${escapeHtml(input.message)}</p>
    ${actionBlock}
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
