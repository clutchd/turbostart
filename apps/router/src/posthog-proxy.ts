export type FetchUpstream = (url: URL, init: RequestInit) => Promise<Response>;

const FORWARDED_HEADERS = [
  "accept",
  "accept-language",
  "content-type",
  "content-encoding",
  "user-agent",
  "origin",
] as const;

export function isPostHogIngestPath(pathname: string): boolean {
  return pathname === "/ingest" || pathname.startsWith("/ingest/");
}

export async function proxyPostHog(
  request: Request,
  url: URL,
  upstream: FetchUpstream = fetch,
): Promise<Response> {
  const path = url.pathname.slice("/ingest".length) || "/";
  const assets = path.startsWith("/static/") || path.startsWith("/array/");
  const target = new URL(assets ? "https://us-assets.i.posthog.com" : "https://us.i.posthog.com");
  target.pathname = path;
  target.search = url.search;

  const headers = new Headers();
  for (const name of FORWARDED_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const ip = request.headers.get("cf-connecting-ip");
  if (ip) headers.set("x-forwarded-for", ip);

  const response = await upstream(target, {
    method: request.method,
    headers,
    body: request.body,
    redirect: "manual",
  });
  const result = new Response(request.method === "HEAD" ? null : response.body, response);
  result.headers.delete("set-cookie");
  if (!assets || request.method !== "GET") result.headers.set("cache-control", "no-store");
  return result;
}
