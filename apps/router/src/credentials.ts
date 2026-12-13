import { routeKeyForHandle } from "@turbostart/core";
import type { AuthenticatedAccount } from "./auth.ts";
import { REMOTE_RUN_T3_PATH, T3_SERVICE_NAME, shellQuote } from "./blueprint.ts";
import type { ActiveSpritesClient, OnboardingDeps } from "./onboarding.ts";
import { isPublicDemoHandle } from "./routing.ts";
import { WorkerSpritesClient } from "./sprites-worker.ts";
import { Sprites2Client } from "./sprites2-worker.ts";
import type { TeamRow } from "./team-access.ts";

type Stored = { version: number; sealed: string };
type Keys = Record<string, string>;
type Server = {
  id: string;
  handle: string;
  sprite_name: string;
  provider: string;
  credentials_version: number;
};
const encode = new TextEncoder();
const allowedName = /^[A-Z][A-Z0-9_]{0,47}_API_KEY$/;
const validValue = /^[!-~]{1,4096}$/;

async function cipher(
  deps: OnboardingDeps,
  org: string,
  version: number,
  iv: Uint8Array<ArrayBuffer>,
) {
  if (!deps.credentialsKey) throw new Error("Missing encryption key");
  const bytes = await crypto.subtle.digest("SHA-256", encode.encode(deps.credentialsKey));
  const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
  return {
    key,
    params: {
      name: "AES-GCM",
      iv,
      additionalData: encode.encode(JSON.stringify([deps.stage, org, version])),
    },
  };
}

async function seal(deps: OnboardingDeps, org: string, version: number, values: Keys) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const { key, params } = await cipher(deps, org, version, iv);
  const bytes = new Uint8Array(
    await crypto.subtle.encrypt(params, key, encode.encode(JSON.stringify(values))),
  );
  return btoa(String.fromCharCode(...iv, ...bytes));
}

async function load(deps: OnboardingDeps, org: string) {
  const row = await deps.db
    .prepare("SELECT version,sealed FROM workspace_credentials WHERE org_id=?")
    .bind(org)
    .first<Stored>();
  if (!row) return { version: 0, values: {} as Keys };
  const bytes = Uint8Array.from(atob(row.sealed), (c) => c.charCodeAt(0));
  const { key, params } = await cipher(deps, org, row.version, bytes.slice(0, 12));
  const plaintext = await crypto.subtle.decrypt(params, key, bytes.slice(12));
  return { version: row.version, values: JSON.parse(new TextDecoder().decode(plaintext)) as Keys };
}

// The key file is data, never a shell program. Keep secrets out of exec URLs, logs and command arguments.
const keyPath = "/home/sprite/.turbostart/provider-keys.env";
const loader = `if [[ -f ${keyPath} ]]; then
  while IFS= read -r entry; do
    if [[ "$entry" =~ ^[A-Z][A-Z0-9_]*_API_KEY= ]]; then export "$entry"; fi
  done < ${keyPath}
  unset entry
fi`;

// Add the loader once, including on older private servers forked before key sharing existed.
function installKeysCommand(temp: string, version: number) {
  return `set -euo pipefail
umask 077
tmp=${shellQuote(temp)}
dest=${keyPath}
runner=${REMOTE_RUN_T3_PATH}
trap 'rm -f -- "$tmp" "$tmp.runner"' EXIT
exec 9>"$dest.lock"
flock -x 9
if [[ -f "$dest" ]]; then
  read -r marker old < "$dest"
  if [[ "$marker" == "#" && "$old" =~ ^[0-9]+$ ]] && (( old > ${version} )); then exit 1; fi
fi
if ! grep -Fq "$dest" "$runner"; then
  grep -Fq "exec t3 serve" "$runner"
  { head -1 "$runner"; printf '%s\\n' ${shellQuote(loader)}; tail -n +2 "$runner"; } > "$tmp.runner"
  chmod 700 "$tmp.runner"
  mv -fT "$tmp.runner" "$runner"
fi
chmod 600 "$tmp"
mv -fT "$tmp" "$dest"`;
}

async function apply(
  deps: OnboardingDeps,
  org: string,
  slug: string,
  server: Server,
  version: number,
  values: Keys,
) {
  const name = server.sprite_name;
  if (isPublicDemoHandle(server.handle)) return false;
  try {
    const route = await deps.kv.get(routeKeyForHandle(server.handle), "json");
    if (
      !route ||
      typeof route !== "object" ||
      !("orgSlug" in route) ||
      route.orgSlug !== slug ||
      !("spriteName" in route) ||
      route.spriteName !== name ||
      ("publicDemo" in route && route.publicDemo)
    )
      return false;
    const sprites: ActiveSpritesClient | undefined =
      server.provider === "fly-sprite-v2" && deps.sprites2ApiToken
        ? new Sprites2Client(deps.sprites2ApiToken)
        : server.provider === "fly-sprite" && deps.flyApiToken
          ? new WorkerSpritesClient(deps.flyApiToken, deps.flyOrg)
          : undefined;
    if (!sprites) return false;
    const temp = keyPath + "." + crypto.randomUUID();
    const content = [
      "# " + version,
      ...Object.entries(values).map(([k, v]) => k + "=" + v),
      "",
    ].join("\n");
    await sprites.writeFile({ name, path: temp, content, mode: "0600" });
    const result = await sprites.exec({
      name,
      cmd: ["bash", "-c", installKeysCommand(temp, version)],
    });
    if (result.exitCode !== 0) return false;
    await sprites.restartService(name, T3_SERVICE_NAME);
    const saved = await deps.db
      .prepare(`UPDATE instances SET credentials_version=? WHERE id=? AND org_id=? AND sprite_name=? AND status!='deleted'
   AND EXISTS (SELECT 1 FROM workspace_credentials WHERE org_id=? AND version=?)`)
      .bind(version, server.id, org, name, org, version)
      .run();
    return !!saved.meta.changes;
  } catch {
    return false;
  }
}

// Apply after creating a private baseline, never to a golden image or unassigned warm pool.
export async function syncPrivateServer(
  deps: OnboardingDeps,
  handle: string,
  name: string,
  restored = false,
) {
  if (!deps.credentialsKey || isPublicDemoHandle(handle)) return false;
  const server = await deps.db
    .prepare(`SELECT i.*,o.slug,o.id AS workspace_id FROM instances i JOIN organizations o ON i.org_id=o.id
 JOIN workspace_credentials c ON c.org_id=o.id WHERE i.handle=? AND i.sprite_name=? AND i.status!='deleted'`)
    .bind(handle, name)
    .first<Server & { workspace_id: string; slug: string }>();
  if (!server) return false;
  if (restored)
    await deps.db
      .prepare("UPDATE instances SET credentials_version=0 WHERE id=?")
      .bind(server.id)
      .run();
  const { values, version } = await load(deps, server.workspace_id);
  if (!version || (!restored && server.credentials_version === version)) return false;
  if (!restored && !Object.keys(values).length) {
    await deps.db
      .prepare("UPDATE instances SET credentials_version=? WHERE id=? AND credentials_version=0")
      .bind(version, server.id)
      .run();
    return false;
  }
  if (!(await apply(deps, server.workspace_id, server.slug, server, version, values)))
    throw new Error("Shared API keys need another sync from Workspace settings.");
  return true;
}

export async function workspaceCredentials(
  request: Request,
  deps: OnboardingDeps,
  team: TeamRow,
  account: AuthenticatedAccount,
) {
  if (
    account.agent ||
    account.email !== team.owner_email.toLowerCase() ||
    request.headers.has("authorization")
  )
    return {
      status: 403,
      body: { error: "Only the signed-in workspace owner can manage shared API keys." },
    };
  if (!deps.credentialsKey)
    return { status: 503, body: { error: "Shared keys are unavailable in this environment." } };
  try {
    const org = team.id;
    const current = await load(deps, org);
    const values = current.values;
    let version = current.version;
    if (request.method === "POST") {
      const input = (await request.json().catch(() => null)) as {
        version?: unknown;
        action?: unknown;
        name?: unknown;
        value?: unknown;
      } | null;
      const stale = {
        status: 409,
        body: { error: "These keys have changed. Refresh before editing." },
      };
      if (!input || input.version !== version) return stale;
      if (input.action !== "retry") {
        const name = input.name;
        if (typeof name !== "string" || !allowedName.test(name))
          return {
            status: 400,
            body: { error: "Use an uppercase environment variable ending in _API_KEY." },
          };
        if (input.action === "remove" && Object.hasOwn(values, name)) delete values[name];
        else if (
          input.action === "save" &&
          typeof input.value === "string" &&
          validValue.test(input.value)
        )
          values[name] = input.value;
        else
          return {
            status: 400,
            body: { error: "Enter a valid single-line API key without spaces." },
          };
        if (Object.keys(values).length > 10 || JSON.stringify(values).length > 32768)
          return { status: 400, body: { error: "Store up to ten keys, totaling 32 KB." } };
        const sealed = await seal(deps, org, version + 1, values);
        const saved = await deps.db
          .prepare(`INSERT INTO workspace_credentials(org_id,version,sealed) VALUES(?,?,?)
    ON CONFLICT(org_id) DO UPDATE SET version=excluded.version,sealed=excluded.sealed WHERE workspace_credentials.version=?`)
          .bind(org, version + 1, sealed, version)
          .run();
        if (!saved.meta.changes) return stale;
        version++;
      }
    } else if (request.method !== "GET")
      return { status: 405, body: { error: "Unsupported operation." } };
    const rows = await deps.db
      .prepare(
        "SELECT id,handle,sprite_name,provider,credentials_version FROM instances WHERE org_id=? AND status!='deleted' ORDER BY handle",
      )
      .bind(org)
      .all<Server>();
    const servers = rows.results.filter((row) => !isPublicDemoHandle(row.handle));
    const pending = servers.filter((server) => server.credentials_version !== version);
    if (request.method === "POST" && version) {
      for (let i = 0; i < pending.length; i += 3) {
        await Promise.all(
          pending.slice(i, i + 3).map(async (server) => {
            if (await apply(deps, org, team.slug, server, version, values))
              server.credentials_version = version;
          }),
        );
      }
    }
    return {
      status: 200,
      body: {
        version,
        names: Object.keys(values).sort(),
        total: servers.length,
        pending: pending
          .filter((server) => server.credentials_version !== version)
          .map((s) => s.handle),
      },
    };
  } catch {
    return {
      status: 503,
      body: { error: "Couldn’t access shared keys. Refresh and check sync status." },
    };
  }
}
