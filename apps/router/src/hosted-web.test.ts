import { expect, test } from "bun:test";
import { sha256Hex } from "./auth.ts";
import { hostedDocument, hostedAsset, type WebAssets } from "./hosted-web.ts";

const oldShell =
  '<html><body><div id="root"></div><script src="/assets/old.js"></script></body></html>';
const newShell = oldShell.replace("old.js", "new.js");
const release = {
  from: "0.1.15",
  sourceHash: await sha256Hex(oldShell),
  clientHash: await sha256Hex(newShell),
};
const origin = "https://test.turbostart.dev";
const documentRequest = new Request(origin + "/pair?x=private", {
  headers: { "sec-fetch-dest": "document", cookie: "t3_session=local-fixture" },
});
const source = (body = oldShell) =>
  new Response(body, {
    headers: {
      "content-type": "text/html",
      "content-security-policy": "frame-ancestors 'none'",
      etag: '"old"',
    },
  });
const assets: WebAssets = {
  async fetch(request) {
    expect(request.headers.has("cookie")).toBe(false);
    expect(new URL(request.url).search).toBe("");
    const { pathname } = new URL(request.url);
    if (pathname === "/index.html") {
      return new Response(newShell, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (pathname.endsWith(".css")) {
      return new Response("body{}", {
        headers: {
          "content-type": "text/css; charset=utf-8",
          etag: '"css-v1"',
        },
      });
    }
    return new Response("chunk", {
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        etag: '"js-v1"',
      },
    });
  },
};

test("an older managed server loads the reviewed web client and preserves frame protection", async () => {
  const res = await hostedDocument(
    documentRequest,
    source(),
    assets,
    "notes",
    async () => "0.1.15",
    release,
  );
  const body = await res.text();
  expect(body).toContain("/assets/new.js");
  expect(body).toContain('id="ts-notes"');
  expect(body.match(/<script/g)).toHaveLength(1);
  expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
  expect(res.headers.get("cache-control")).toContain("no-store");
  expect(res.headers.get("etag")).toBeNull();
  const stock = await hostedDocument(
    documentRequest,
    source(),
    assets,
    "stock",
    async () => "0.1.15",
    release,
  );
  expect(await stock.text()).toBe(newShell);
});

test("keep the original page for unknown builds, unsupported hosts and unavailable assets", async () => {
  for (const version of ["0.1.16", "0.1.17", "0.1.16-nightly", undefined]) {
    const page = source();
    expect(
      await hostedDocument(documentRequest, page, assets, "notes", async () => version, release),
    ).toBe(page);
  }
  const custom = source("custom");
  expect(
    await hostedDocument(documentRequest, custom, assets, "notes", async () => "0.1.15", release),
  ).toBe(custom);
  const original = source();
  const broken = { fetch: async () => new Response("wrong bundle") };
  expect(
    await hostedDocument(documentRequest, original, broken, "notes", async () => "0.1.15", release),
  ).toBe(original);
  expect(await original.text()).toBe(oldShell);
});

test("only public assets use the static binding and never forward credentials", async () => {
  const get = (path: string) => new Request(origin + path, { headers: documentRequest.headers });
  const chunk = await hostedAsset(get("/assets/index-abcdefgh.js?view=private"), assets);
  expect(chunk?.status).toBe(200);
  expect(await chunk?.text()).toBe("chunk");
  expect(chunk?.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
  expect(chunk?.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  expect(chunk?.headers.get("etag")).toBe('"js-v1"');
  for (const path of ["/ws", "/api/auth/session", "/index.html", "/pair", "/assets/%2e%2e/api"]) {
    expect(await hostedAsset(get(path), assets)).toBeUndefined();
  }
  expect(
    await hostedAsset(get("/assets/other-abcdefgh.js"), {
      fetch: async () => new Response(null, { status: 404 }),
    }),
  ).toBeUndefined();
});

test("caches verified hashed css and js assets as immutable and falls through on unexpected mime types", async () => {
  const get = (path: string) => new Request(origin + path);

  const css = await hostedAsset(get("/assets/style-12345678.css"), assets);
  expect(css?.status).toBe(200);
  expect(await css?.text()).toBe("body{}");
  expect(css?.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  expect(css?.headers.get("etag")).toBe('"css-v1"');

  const appJs = await hostedAsset(get("/assets/vendor-12345678.js"), {
    fetch: async () =>
      new Response("export {};", {
        headers: {
          "content-type": "APPLICATION/JAVASCRIPT; charset=utf-8",
          etag: '"vendor-v1"',
        },
      }),
  });
  expect(appJs?.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  expect(appJs?.headers.get("etag")).toBe('"vendor-v1"');

  expect(
    await hostedAsset(get("/assets/index-12345678.js"), {
      fetch: async () =>
        new Response("<!doctype html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    }),
  ).toBeUndefined();

  expect(
    await hostedAsset(get("/assets/style-12345678.css"), {
      fetch: async () =>
        new Response("console.log(1)", {
          status: 200,
          headers: { "content-type": "text/javascript; charset=utf-8" },
        }),
    }),
  ).toBeUndefined();
});
