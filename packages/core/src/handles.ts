import * as Schema from "effect/Schema";

// These hosts belong to infrastructure. Adding a tenant here would also break routing.
export const RESERVED_HANDLES = new Set([
  "www",
  "api",
  "api-canary",
  "app",
  "admin",
  "auth",
  "billing",
  "canary",
  "cdn",
  "cloud",
  "connect",
  "dashboard",
  "dev",
  "docs",
  "edge",
  "health",
  "mail",
  "org",
  "orgs",
  "preview",
  "relay",
  "router",
  "staging",
  "static",
  "status",
  "studio",
  "support",
  "turbostart",
  "webhooks",
  "ws",
]);

// Only restrict new self-service registrations. The operator manages existing
// branded servers (including clutchd) through the same router as other tenants.
const BRANDS = new Set([
  "clutchd",
  "crutchtheclutch",
  "formbro",
  "icandrivers",
  "loro",
  "tryloro",
  "turbostart",
]);
const OWNER_HANDLES = new Set([
  "crutch",
  "crutchfield",
  "wcrutchfield",
  "william",
  "williamcrutchfield",
  "williamrcrutchfield",
]);

function isOwnerAddress(handle: string) {
  if (OWNER_HANDLES.has(handle.replaceAll("-", ""))) return true;
  // Check complete words, including split spellings such as "form-bro-support".
  const words = handle.split("-");
  for (let start = 0; start < words.length; start++) {
    let name = "";
    for (let end = start; end < words.length; end++) {
      name += words[end];
      if (BRANDS.has(name)) return true;
    }
  }
  return false;
}

const HANDLE_PATTERN = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;

export class InvalidHandleError extends Schema.TaggedError<InvalidHandleError>()(
  "InvalidHandleError",
  {
    handle: Schema.String,
    reason: Schema.String,
  },
) {}

export const normalizeHandle = (raw: string): string =>
  raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, "-")
    .replaceAll(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");

export const validateManagedHandle = (
  raw: string,
):
  | { readonly ok: true; readonly handle: string }
  | { readonly ok: false; readonly reason: string } => {
  const handle = normalizeHandle(raw);
  if (!HANDLE_PATTERN.test(handle)) {
    return {
      ok: false,
      reason:
        "Handle must be 3-32 lowercase letters, digits, or hyphens (no leading/trailing hyphen).",
    };
  }
  if (RESERVED_HANDLES.has(handle) || handle.startsWith("api-")) {
    return {
      ok: false,
      reason: `Handle "${handle}" is reserved by turbostart.`,
    };
  }
  return { ok: true, handle };
};

export function validateHandle(raw: string): ReturnType<typeof validateManagedHandle> {
  const result = validateManagedHandle(raw);
  if (result.ok && isOwnerAddress(result.handle)) {
    return { ok: false, reason: `Handle "${result.handle}" is reserved by turbostart.` };
  }
  return result;
}

export const spriteNameForHandle = (handle: string, prefix = "ts"): string =>
  `${prefix}-${normalizeHandle(handle)}`.slice(0, 48).replace(/-+$/g, "");
