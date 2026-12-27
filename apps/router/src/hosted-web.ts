import { T3_RELEASE } from "@turbostart/core";
import { sha256Hex } from "./auth.ts";
import { readSmallResponse } from "./response-text.ts";
import { webReleaseNotes } from "./web-release-notes.ts";

export const webAssetsDir = `.alchemy/t3-web-${T3_RELEASE}`;

export interface WebAssets {
  fetch(request: Request): Promise<Response>;
}

export const webAssetPath = /^\/assets\/[\w.-]+-[\w-]{8}\.(js|css)$/;

export const webRelease = {
  from: "0.1.15",
  sourceHash: "5b7fc8e5524023a97b10bf0599841734941a41760f68b7d0421b60f3d5c77ce6",
  clientHash: "3a391f2ed19a3661b8813a950f12fe1d08369dd0c2876099ef37c080f7a25f75",
};

const immutableAssetCacheControl = "public, max-age=31536000, immutable";

function hasExpectedAssetType(pathname: string, contentType: string | null) {
  const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  if (pathname.endsWith(".js")) {
    return mediaType === "application/javascript" || mediaType === "text/javascript";
  }
  if (pathname.endsWith(".css")) {
    return mediaType === "text/css";
  }
  return false;
}

// The binding receives static paths only. Never pass tenant headers, cookies or query strings.
export async function hostedAsset(request: Request, assets: WebAssets) {
  if (request.method !== "GET" || request.headers.has("range")) return;
  const { pathname } = new URL(request.url);
  if (!webAssetPath.test(pathname)) return;
  try {
    const asset = await assets.fetch(new Request("https://assets.invalid" + pathname));
    if (
      asset.status !== 200 ||
      !hasExpectedAssetType(pathname, asset.headers.get("content-type"))
    ) {
      return;
    }
    const headers = new Headers(asset.headers);
    headers.set("cache-control", immutableAssetCacheControl);
    return new Response(asset.body, {
      status: asset.status,
      statusText: asset.statusText,
      headers,
    });
  } catch {
    // A missing chunk or unavailable binding falls through to the original host.
  }
}

// The stock web updater targets its own build. Only move the browser ahead on
// tested combinations, after the running host has served its own official page.
export async function hostedDocument(
  request: Request,
  response: Response,
  assets: WebAssets,
  mode: "stock" | "notes",
  readVersion: () => Promise<string | undefined>,
  release = webRelease,
) {
  if (
    request.method !== "GET" ||
    response.status !== 200 ||
    request.headers.get("sec-fetch-dest") !== "document" ||
    !response.headers.get("content-type")?.startsWith("text/html") ||
    /^\/(api|ws|assets|\.well-known)(\/|$)/.test(new URL(request.url).pathname)
  )
    return response;
  try {
    const html = await readSmallResponse(response.clone().body, 64 * 1024);
    if (!html || (await sha256Hex(html)) !== release.sourceHash) return response;
    if ((await readVersion()) !== release.from) return response;
    const asset = await assets.fetch(new Request("https://assets.invalid/index.html"));
    if (asset.status !== 200) return response;
    const client = await asset.text();
    if ((await sha256Hex(client)) !== release.clientHash) return response;

    const headers = new Headers(response.headers);
    for (const name of [
      "content-length",
      "content-encoding",
      "etag",
      "last-modified",
      "content-md5",
      "digest",
    ])
      headers.delete(name);
    headers.set("cache-control", "private, no-store");
    headers.set("x-turbostart-web-version", T3_RELEASE);
    const page =
      mode === "notes"
        ? client.replace('<div id="root">', (root) => webReleaseNotes + root)
        : client;
    return new Response(page, { headers });
  } catch {
    return response;
  }
}
