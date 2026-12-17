import { readFile } from "node:fs/promises";
import { zipSync, strToU8 } from "fflate";

async function build(entry: string, target: "browser" | "node") {
  const result = await Bun.build({
    entrypoints: [entry],
    target,
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    external: ["/fonts/*"],
  });
  if (!result.success) throw new AggregateError(result.logs, "Cannot bundle " + entry);
  const output = result.outputs.find((o) => o.path.endsWith(".js"));
  if (!output) throw new Error("Missing bundle for " + entry);
  return new Uint8Array(await output.arrayBuffer());
}
const html =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Turbostart</title><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><link rel="stylesheet" href="/style.css"><link href="/favicon.svg" rel="icon"></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>';
const files = {
  "host.mjs": await build("portable/host.ts", "node"),
  "app.js": await build("src/assistant/portable.tsx", "browser"),
  "style.css": await readFile("src/assistant/everyday.css"),
  "index.html": strToU8(html),
  "Read-me.txt": await readFile("portable/Read-me.txt"),
  "Start.sh": await readFile("portable/Start.sh"),
  LICENSE: await readFile("../../LICENSE"),
  "favicon.svg": await readFile("public/favicon.svg"),
  "fonts/geist-latin-wght-normal.woff2": await readFile(
    "public/fonts/geist-latin-wght-normal.woff2",
  ),
  "fonts/geist-LICENSE.txt": await readFile("public/fonts/geist-LICENSE.txt"),
};
await Bun.write("dist/assistant-base.zip", zipSync(files));
