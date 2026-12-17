import assert from "node:assert/strict";

const domain = process.env.DOMAIN ?? "turbostart.dev";
const get = (url: string) => fetch(url, { redirect: "manual", signal: AbortSignal.timeout(15000) });

async function check() {
  if (process.env.STAGE === "prod") {
    const api = await get(`https://api.${domain}/api/health`);
    assert(api.ok, "Router health failed");
    assert.partialDeepStrictEqual(await api.json(), {
      ok: true,
      service: "turbostart-router",
      stage: "prod",
      domain,
    });
    assert.equal((await get(`https://${domain}/`)).status, 200);
  } else {
    for (const url of [`https://canary.${domain}/`, `https://api.canary.${domain}/api/health`]) {
      const response = await get(url);
      assert(
        response.status === 403 ||
          (response.status === 302 &&
            response.headers.get("location")?.match(/^https:\/\/[^/]+\.cloudflareaccess\.com\//)),
        `Expected Access on ${url}`,
      );
    }
  }
}

// Allow time for the new Worker to reach the edge.
for (let attempt = 1; ; attempt++) {
  try {
    await check();
    break;
  } catch (error) {
    if (attempt === 6) throw error;
    await Bun.sleep(3000);
  }
}
