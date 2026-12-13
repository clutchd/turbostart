import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";

const output = "dist/status";
const historyFile = output + "/history.json";
const api = "https://api.turbostart.dev/api";
const services = [
  {
    name: "Website",
    url: "https://turbostart.dev/",
    accepts: (text) => text.includes("<title>turbostart") && text.includes("/assets/"),
  },
  {
    name: "Hosting API",
    url: api + "/health",
    accepts: (text) => {
      const data = JSON.parse(text);
      return data.ok === true && data.stage === "prod" && data.service === "turbostart-router";
    },
  },
  {
    name: "Sign-in service",
    url: api + "/auth/me",
    accepts: (text) => {
      const data = JSON.parse(text);
      return data.account === null && data.emailDeliveryConfigured === true;
    },
  },
  {
    name: "Public workspace",
    url: "https://studio.turbostart.dev/",
    accepts: (text) => text.includes("<title>T3 Code"),
  },
];

async function probe(service) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await wait(2000);
    const start = performance.now();
    try {
      const response = await fetch(service.url, {
        signal: AbortSignal.timeout(10000),
        redirect: "error",
        headers: { "User-Agent": "TurboStart-Status/1.0 (+https://status.turbostart.dev)" },
      });
      if (response.ok && service.accepts(await response.text())) {
        return Math.round(performance.now() - start);
      }
    } catch {
      // Publish a failed check even when DNS or TLS is unavailable.
    }
  }
  return null;
}

async function previousChecks() {
  try {
    return JSON.parse(await readFile(historyFile, "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  // Recover the last public sample set if GitHub evicted the workflow cache.
  try {
    const response = await fetch("https://status.turbostart.dev/history.json", {
      signal: AbortSignal.timeout(6000),
      redirect: "error",
    });
    if (response.ok) return await response.json();
  } catch {
    console.warn("No earlier deployment available");
  }
  return [];
}

const [previous, times] = await Promise.all([previousChecks(), Promise.all(services.map(probe))]);
const now = Date.now();
const samples = previous.filter(
  (row) =>
    Array.isArray(row) &&
    row.length === services.length + 1 &&
    Number.isSafeInteger(row[0]) &&
    row[0] < now &&
    row[0] > now - 30 * 86400000 &&
    row.slice(1).every((value) => value === null || (Number.isSafeInteger(value) && value >= 0)),
);
samples.push([now, ...times]);
const template = await readFile("status/index.html", "utf8");
const data = { names: services.map((service) => service.name), samples };
const page = template.replace(/\/\*STATUS_DATA\*\/\s*null/, () => JSON.stringify(data));
if (page === template) throw new Error("Missing status data placeholder");
await mkdir(output, { recursive: true });
await Promise.all([
  writeFile(historyFile, JSON.stringify(samples)),
  writeFile(output + "/index.html", page),
  cp("apps/web/public/favicon.svg", output + "/favicon.svg"),
  cp("apps/web/public/fonts", output + "/fonts", { recursive: true }),
]);
console.log(
  new Date(now).toISOString(),
  Object.fromEntries(services.map((service, i) => [service.name, times[i]])),
);
