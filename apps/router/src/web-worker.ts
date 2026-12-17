import { isPostHogIngestPath, proxyPostHog, type FetchUpstream } from "./posthog-proxy.ts";

export interface WebEnv {
  readonly ASSETS: {
    fetch(request: Request): Promise<Response>;
  };
}

export async function handleWebRequest(
  request: Request,
  env: WebEnv,
  upstream: FetchUpstream = fetch,
): Promise<Response> {
  const url = new URL(request.url);
  if (isPostHogIngestPath(url.pathname)) {
    return proxyPostHog(request, url, upstream);
  }
  return env.ASSETS.fetch(request);
}

export default {
  fetch(request: Request, env: WebEnv) {
    return handleWebRequest(request, env);
  },
};
