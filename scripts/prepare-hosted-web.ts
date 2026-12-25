import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdir, mkdtemp, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { T3_RELEASE } from "@turbostart/core";
import { webAssetPath, webAssetsDir, webRelease } from "../apps/router/src/hosted-web.ts";

// SHA256SUMS from the official Linux x64 release. Never execute the archive.
const checksum = "f1ba7ef3a640126cfdffd328e2ddbc3d634aa251189889f10b2242a481d413ca";

async function hasVerifiedHostedWeb(): Promise<boolean> {
  try {
    const [index, assets] = await Promise.all([
      readFile(join(webAssetsDir, "index.html")),
      readdir(join(webAssetsDir, "assets")),
    ]);
    if (createHash("sha256").update(index).digest("hex") !== webRelease.clientHash) return false;
    return assets.length > 0 && assets.every((name) => webAssetPath.test("/assets/" + name));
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
    await rm(webAssetsDir, { recursive: true, force: true });
    await rename(tmp, webAssetsDir);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
