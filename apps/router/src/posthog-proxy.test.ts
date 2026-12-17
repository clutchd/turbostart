import { expect, test } from "bun:test";
import type { Fetcher, Response as CfResponse } from "@cloudflare/workers-types";
import { handleAssistantRequest } from "./assistant/worker.ts";
import { handleWebRequest, type WebEnv } from "./web-worker.ts";

type AssistantEnv = Parameters<typeof handleAssistantRequest>[1];

const webEnv: WebEnv = {
  ASSETS: {
    async fetch(request: Request) {
      return new Response(new URL(request.url).pathname, {
        headers: { "content-type": "text/html" },
      });
    },
  },
};

const request = (path: string, init?: RequestInit) =>
  new Request(`https://turbostart.dev${path}`, init);

test("ingestion strips credentials and forwards only cf-connecting-ip to PostHog", async () => {
  const input = request("/ingest/e/?v=1", {
    method: "POST",
    body: "event",
    headers: {
      "content-type": "application/json",
      cookie: "private",
      authorization: "Bearer secret",
      "cf-access-jwt-assertion": "private",
      "cf-access-client-secret": "private",
      "x-api-key": "private",
      "cf-connecting-ip": "192.0.2.10",
      "x-forwarded-for": "spoofed",
    },
  });

  const response = await handleWebRequest(input, webEnv, async (url, init) => {
    expect(url.href).toBe("https://us.i.posthog.com/e/?v=1");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    expect(await new Response(init.body).text()).toBe("event");
    expect(Object.fromEntries(new Headers(init.headers))).toEqual({
      "content-type": "application/json",
      "x-forwarded-for": "192.0.2.10",
    });
    return new Response("ok", { status: 202, headers: { "set-cookie": "upstream" } });
  });

  expect(response.status).toBe(202);
  expect(response.headers.has("set-cookie")).toBeFalse();
  expect(response.headers.get("cache-control")).toBe("no-store");
});

test("PostHog assets and events stay pinned to their fixed hosts and cache rules", async () => {
  for (const path of [
    "/static/recorder.js",
    "/array/key/config.js",
    "//other.example/test",
    "/flags/",
    "",
  ]) {
    const response = await handleWebRequest(
      request(`/ingest${path}`),
      webEnv,
      async (url) =>
        new Response(url.host, {
          headers: { "cache-control": "public, max-age=3600" },
        }),
    );
    const asset = path.startsWith("/static/") || path.startsWith("/array/");
    expect(await response.text()).toBe(asset ? "us-assets.i.posthog.com" : "us.i.posthog.com");
    expect(response.headers.get("cache-control")).toBe(asset ? "public, max-age=3600" : "no-store");
  }

  const head = await handleWebRequest(
    request("/ingest/static/recorder.js", { method: "HEAD" }),
    webEnv,
    async () => new Response("ignored", { headers: { "cache-control": "public, max-age=3600" } }),
  );
  expect(head.body).toBeNull();
  expect(head.headers.get("cache-control")).toBe("no-store");
});

test("non-ingest routes fall through to static assets in both web and canary workers", async () => {
  expect(await (await handleWebRequest(request("/ingested"), webEnv)).text()).toBe("/ingested");

  const assetsStub = {
    async fetch(input: string): Promise<Pick<CfResponse, "status" | "text">> {
      return new Response(new URL(input).pathname);
    },
  };
  const canaryEnvStub: Partial<AssistantEnv> = {
    // SAFETY: posthog-proxy tests only invoke ASSETS.fetch(request.url, ...) and read the response text.
    ASSETS: assetsStub as Fetcher,
    ASSISTANT_ORIGIN: "https://canary.turbostart.dev",
  };
  // SAFETY: posthog-proxy tests only exercise the ASSETS and ASSISTANT_ORIGIN bindings of handleAssistantRequest.
  const canaryEnv = canaryEnvStub as AssistantEnv;

  const canaryIngest = await handleAssistantRequest(
    new Request("https://canary.turbostart.dev/ingest/e/", {
      method: "POST",
      body: "ping",
      headers: { cookie: "cf_auth=secret", "cf-access-jwt-assertion": "jwt" },
    }),
    canaryEnv,
    async (url, init) => {
      expect(url.href).toBe("https://us.i.posthog.com/e/");
      expect(new Headers(init.headers).has("cookie")).toBeFalse();
      expect(new Headers(init.headers).has("cf-access-jwt-assertion")).toBeFalse();
      return new Response("ok", { status: 202 });
    },
  );
  expect(canaryIngest.status).toBe(202);

  const canaryAsset = await handleAssistantRequest(
    new Request("https://canary.turbostart.dev/ingested"),
    canaryEnv,
  );
  expect(await canaryAsset.text()).toBe("/ingested");
});
