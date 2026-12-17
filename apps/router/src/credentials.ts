import { databaseFields, type DatabaseRow } from "@turbostart/core/fields";
import {
  instances,
  organizations,
  workspaceCredentials as credentialTable,
} from "@turbostart/core/schema";
import { and, asc, eq, exists, ne, sql } from "drizzle-orm";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { AuthenticatedAccount } from "./auth.ts";
import { REMOTE_RUN_T3_PATH, T3_SERVICE_NAME, shellQuote } from "./blueprint.ts";
import { excluded } from "./database.ts";
import type { OnboardingDeps } from "./onboarding.ts";
import { privateServerClient } from "./private-server.ts";
import { isPublicDemoHandle } from "./routing.ts";
import type { TeamRow } from "./team-access.ts";

type Keys = Record<string, string>;
const KeysSchema = Schema.Record(Schema.String, Schema.String);
const VersionEnvelope = Schema.Struct({ version: Schema.Number });
const RetryAction = Schema.Struct({ action: Schema.Literal("retry") });
const NamedAction = Schema.Struct({ name: Schema.String });
const RemoveAction = Schema.Struct({ action: Schema.Literal("remove") });
const SaveAction = Schema.Struct({ action: Schema.Literal("save"), value: Schema.String });
type Server = Pick<
  DatabaseRow<typeof instances>,
  "id" | "handle" | "sprite_name" | "provider" | "credentials_version"
>;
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
    .select({ version: credentialTable.version, sealed: credentialTable.sealed })
    .from(credentialTable)
    .where(eq(credentialTable.orgId, org))
    .limit(1)
    .get();
  if (!row) {
    const values: Keys = {};
    return { version: 0, values };
  }
  const bytes = Uint8Array.from(atob(row.sealed), (c) => c.charCodeAt(0));
  const { key, params } = await cipher(deps, org, row.version, bytes.slice(0, 12));
  const plaintext = await crypto.subtle.decrypt(params, key, bytes.slice(12));
  const decoded = Schema.decodeUnknownSync(KeysSchema)(
    JSON.parse(new TextDecoder().decode(plaintext)),
  );
  return { version: row.version, values: { ...decoded } };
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
  try {
    const sprites = await privateServerClient(deps, slug, server);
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
      .update(instances)
      .set({ credentialsVersion: version })
      .where(
        and(
          eq(instances.id, server.id),
          eq(instances.orgId, org),
          eq(instances.spriteName, name),
          ne(instances.status, "deleted"),
          exists(
            deps.db
              .select({ one: sql`1` })
              .from(credentialTable)
              .where(and(eq(credentialTable.orgId, org), eq(credentialTable.version, version))),
          ),
        ),
      )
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
    .select({
      ...databaseFields(instances),
      slug: organizations.slug,
      workspace_id: organizations.id,
    })
    .from(instances)
    .innerJoin(organizations, eq(instances.orgId, organizations.id))
    .innerJoin(credentialTable, eq(credentialTable.orgId, organizations.id))
    .where(
      and(
        eq(instances.handle, handle),
        eq(instances.spriteName, name),
        ne(instances.status, "deleted"),
      ),
    )
    .limit(1)
    .get();
  if (!server) return false;
  if (restored)
    await deps.db
      .update(instances)
      .set({ credentialsVersion: 0 })
      .where(eq(instances.id, server.id))
      .run();
  const { values, version } = await load(deps, server.workspace_id);
  if (!version || (!restored && server.credentials_version === version)) return false;
  if (!restored && !Object.keys(values).length) {
    await deps.db
      .update(instances)
      .set({ credentialsVersion: version })
      .where(and(eq(instances.id, server.id), eq(instances.credentialsVersion, 0)))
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
      const rawInput = await request.json().catch(() => null);
      const stale = {
        status: 409,
        body: { error: "These keys have changed. Refresh before editing." },
      };
      const envelope = Schema.decodeUnknownOption(VersionEnvelope)(rawInput);
      if (Option.isNone(envelope) || envelope.value.version !== version) return stale;
      if (!Schema.is(RetryAction)(rawInput)) {
        const named = Schema.decodeUnknownOption(NamedAction)(rawInput);
        if (Option.isNone(named) || !allowedName.test(named.value.name))
          return {
            status: 400,
            body: { error: "Use an uppercase environment variable ending in _API_KEY." },
          };
        const name = named.value.name;
        const save = Schema.decodeUnknownOption(SaveAction)(rawInput);
        if (Schema.is(RemoveAction)(rawInput) && Object.hasOwn(values, name)) delete values[name];
        else if (Option.isSome(save) && validValue.test(save.value.value))
          values[name] = save.value.value;
        else
          return {
            status: 400,
            body: { error: "Enter a valid single-line API key without spaces." },
          };
        if (Object.keys(values).length > 10 || JSON.stringify(values).length > 32768)
          return { status: 400, body: { error: "Store up to ten keys, totaling 32 KB." } };
        const sealed = await seal(deps, org, version + 1, values);
        const saved = await deps.db
          .insert(credentialTable)
          .values({ orgId: org, version: version + 1, sealed })
          .onConflictDoUpdate({
            target: credentialTable.orgId,
            set: {
              version: excluded(credentialTable.version),
              sealed: excluded(credentialTable.sealed),
            },
            setWhere: eq(credentialTable.version, version),
          })
          .run();
        if (!saved.meta.changes) return stale;
        version++;
      }
    } else if (request.method !== "GET")
      return { status: 405, body: { error: "Unsupported operation." } };
    const rows = await deps.db
      .select({
        id: instances.id,
        handle: instances.handle,
        sprite_name: instances.spriteName,
        provider: instances.provider,
        credentials_version: instances.credentialsVersion,
      })
      .from(instances)
      .where(and(eq(instances.orgId, org), ne(instances.status, "deleted")))
      .orderBy(asc(instances.handle))
      .all();
    const servers = rows.filter((row) => !isPublicDemoHandle(row.handle));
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
