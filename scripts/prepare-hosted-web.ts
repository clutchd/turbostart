import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { T3_RELEASE } from "@turbostart/core";
import * as Schema from "effect/Schema";
import { webAssetPath, webAssetsDir, webRelease } from "../apps/router/src/hosted-web.ts";

// SHA256SUMS from the official Linux x64 release. Never execute the archive.
const checksum = "f1ba7ef3a640126cfdffd328e2ddbc3d634aa251189889f10b2242a481d413ca";
const manifestPath = `${webAssetsDir}.manifest.json`;
const assetPatternKey = `${webAssetPath.source}/${webAssetPath.flags}`;

const HostedWebManifestFromJson = Schema.fromJsonString(
  Schema.Struct({
    checksum: Schema.String,
    clientHash: Schema.String,
    assetPattern: Schema.String,
    files: Schema.Record(Schema.String, Schema.String),
  }),
);

async function sha256File(path: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

async function collectVerifiedTree(dir: string): Promise<Record<string, string> | null> {
  const rootEntries = await readdir(dir, { withFileTypes: true });
  if (rootEntries.length !== 2) return null;
  const byName = new Map(rootEntries.map((entry) => [entry.name, entry]));
  if (!byName.get("index.html")?.isFile() || !byName.get("assets")?.isDirectory()) return null;

  const assetEntries = await readdir(join(dir, "assets"), { withFileTypes: true });
  if (assetEntries.length === 0) return null;
  for (const entry of assetEntries) {
    if (!entry.isFile() || !webAssetPath.test("/assets/" + entry.name)) return null;
  }

  const relativePaths = [
    "index.html",
    ...assetEntries.map((entry) => `assets/${entry.name}`).toSorted(),
  ];
  const digests = await Promise.all(
    relativePaths.map(async (rel) => [rel, await sha256File(join(dir, rel))] as const),
  );
  const files: Record<string, string> = Object.create(null);
  for (const [rel, digest] of digests) files[rel] = digest;
  return files;
}

export async function hasVerifiedHostedWeb(
  dir = webAssetsDir,
  manifestFile = manifestPath,
): Promise<boolean> {
  try {
    const manifest = Schema.decodeUnknownSync(HostedWebManifestFromJson)(
      await readFile(manifestFile, "utf8"),
    );
    if (
      manifest.checksum !== checksum ||
      manifest.clientHash !== webRelease.clientHash ||
      manifest.assetPattern !== assetPatternKey ||
      manifest.files["index.html"] !== webRelease.clientHash
    ) {
      return false;
    }
    const actual = await collectVerifiedTree(dir);
    if (!actual) return false;
    const expectedKeys = Object.keys(manifest.files);
    const actualKeys = Object.keys(actual);
    if (expectedKeys.length !== actualKeys.length) return false;
    return expectedKeys.every(
      (key) => Object.hasOwn(actual, key) && actual[key] === manifest.files[key],
    );
  } catch {
    return false;
  }
}

export async function prepareHostedWeb() {
  if (await hasVerifiedHostedWeb()) return;
  const root = `t3-${T3_RELEASE}-linux-x64`;
  const archive = `.alchemy/${root}.tar.gz`;
  await mkdir(".alchemy", { recursive: true });
  const tmp = await mkdtemp(".alchemy/hosted-web-");
  const manifestTmp = `${manifestPath}.${randomUUID()}.tmp`;
  try {
    const cached = await access(archive).then(
      () => true,
      () => false,
    );
    const file = cached ? archive : join(tmp, "release.tar.gz");
    if (!cached) {
      execFileSync("curl", [
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "-fsSL",
        "--max-time",
        "180",
        "-o",
        file,
        `https://github.com/pingdotgg/t3code/releases/download/v${T3_RELEASE}/${root}.tar.gz`,
      ]);
    }
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    if (hash.digest("hex") !== checksum)
      throw new Error(`Unexpected T3 archive checksum. Check ${archive} and the release pin.`);
    if (!cached) await rename(file, archive);
    execFileSync("tar", [
      "-xzf",
      archive,
      "-C",
      tmp,
      "--strip-components=2",
      `${root}/client/index.html`,
      `${root}/client/assets`,
    ]);
    const index = await readFile(join(tmp, "index.html"));
    if (createHash("sha256").update(index).digest("hex") !== webRelease.clientHash) {
      throw new Error("T3 browser build does not match the tested release.");
    }
    // Both tested builds use identical fonts, WASM and other large files.
    for (const name of await readdir(join(tmp, "assets"))) {
      if (!webAssetPath.test("/assets/" + name))
        await rm(join(tmp, "assets", name), { recursive: true });
    }
    const files = await collectVerifiedTree(tmp);
    if (!files || files["index.html"] !== webRelease.clientHash) {
      throw new Error("Extracted T3 browser assets failed verification.");
    }
    await rm(manifestPath, { force: true });
    await rm(webAssetsDir, { recursive: true, force: true });
    await rename(tmp, webAssetsDir);
    await writeFile(
      manifestTmp,
      JSON.stringify({
        checksum,
        clientHash: webRelease.clientHash,
        assetPattern: assetPatternKey,
        files,
      }),
    );
    await rename(manifestTmp, manifestPath);
  } finally {
    await rm(tmp, { recursive: true, force: true });
    await rm(manifestTmp, { force: true });
  }
}
