import * as Schema from "effect/Schema";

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

/** The router serves every `api-<stage>` host as control plane, so no tenant can live there. */
const RESERVED_HANDLE_PREFIX = "api-";

const HANDLE_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])?$/;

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

export const validateHandle = (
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
  if (RESERVED_HANDLES.has(handle) || handle.startsWith(RESERVED_HANDLE_PREFIX)) {
    return {
      ok: false,
      reason: `Handle "${handle}" is reserved by turbostart.`,
    };
  }
  return { ok: true, handle };
};

export const spriteNameForHandle = (handle: string, prefix = "ts"): string =>
  `${prefix}-${normalizeHandle(handle)}`.slice(0, 48).replace(/-+$/g, "");
