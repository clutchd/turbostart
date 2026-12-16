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
    return new Response(new URL(request.url).pathname === "/index.html" ? newShell : "chunk");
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
  expect(body).toContain("https://github.com/pingdotgg/t3code/releases/tag/v0.1.16");
  expect(body.match(/<script/g)).toHaveLength(1);
  expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
  expect(res.headers.get("cache-control")).toContain("no-store");
  expect(res.headers.get("etag")).toBeNull();
});

test("stock mode serves the verified shell byte for byte", async () => {
  const res = await hostedDocument(
    documentRequest,
    source(),
    assets,
    "stock",
    async () => "0.1.15",
    release,
  );
  expect(await res.text()).toBe(newShell);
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
  expect(await chunk?.text()).toBe("chunk");
  for (const path of ["/ws", "/api/auth/session", "/index.html", "/pair", "/assets/%2e%2e/api"]) {
    expect(await hostedAsset(get(path), assets)).toBeUndefined();
  }
  expect(
    await hostedAsset(get("/assets/other-abcdefgh.js"), {
      fetch: async () => new Response(null, { status: 404 }),
    }),
  ).toBeUndefined();
});
