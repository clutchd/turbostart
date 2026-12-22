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

// These names can be assigned to servers by an authorized account. Infrastructure
// names above always take precedence, including names present in both sets.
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

const HANDLE_PATTERN = /^[a-z0-9]{3,32}$/;
const LEGACY_HANDLE_PATTERN = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
export const TEAM_SLUG_PATTERN = /^[a-z0-9]{2,32}$/;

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

// Only derive slugs from display names. An explicitly supplied address must match as written.
export const slugFromLabel = (label: string) =>
  label
    .toLowerCase()
    .replaceAll(/[^a-z0-9]/g, "")
    .slice(0, 32);

export function teamSlugError(slug: string) {
  if (!TEAM_SLUG_PATTERN.test(slug)) return "Use 2 to 32 lowercase letters (a–z) or digits (0–9).";
  if (RESERVED_HANDLES.has(slug) || isOwnerAddress(slug)) return "This team address is reserved.";
  return null;
}

export const validateManagedHandle = (
  handle: string,
  { existing = false } = {},
):
  | { readonly ok: true; readonly handle: string }
  | { readonly ok: false; readonly reason: string } => {
  if (!(existing ? LEGACY_HANDLE_PATTERN : HANDLE_PATTERN).test(handle)) {
    return {
      ok: false,
      reason: "Use 3 to 32 lowercase letters (a–z) or digits (0–9).",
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

export function validateHandle(
  raw: string,
  account?: {
    readonly canUseReservedHandles?: boolean;
    readonly reservedHandlesRequireSignIn?: boolean;
  } | null,
): ReturnType<typeof validateManagedHandle> & { readonly requiresVerification?: true } {
  const name = raw.length <= 32 ? normalizeHandle(raw) : "";
  if (isOwnerAddress(name) && !account?.canUseReservedHandles) {
    if ((!account || account.reservedHandlesRequireSignIn) && validateManagedHandle(raw).ok) {
      return {
        ok: false,
        requiresVerification: true,
        reason: "This address is reserved. Verify the authorized email to use it.",
      };
    }
    return { ok: false, reason: `Handle "${name}" is reserved by turbostart.` };
  }
  return validateManagedHandle(raw);
}

export const spritePrefixForStage = (stage: string): "ts" | "ts-canary" =>
  stage === "prod" || stage === "production" ? "ts" : "ts-canary";

export const spriteNameForHandle = (handle: string, prefix = "ts"): string =>
  `${prefix}-${normalizeHandle(handle)}`.slice(0, 48).replace(/-+$/g, "");

export const spriteNameForStageHandle = (handle: string, stage: string): string =>
  spriteNameForHandle(handle, spritePrefixForStage(stage));

// Fly Sprites 2 service URLs take the form `idle--<sprite>--default--<org>.sprites.app`.
// Cap the sprite name to 30 chars so the first DNS label stays <= 63 octets for all handles.
export const MAX_STANDBY_SPRITE_NAME_LENGTH = 30;

export const sprites2NameForSession = (
  handle: string,
  sessionId: string,
  canary: boolean,
): string => {
  const prefix = canary ? "ts-canary" : "ts";
  const suffix = sessionId
    .replaceAll(/[^a-z0-9]/gi, "")
    .toLowerCase()
    .slice(0, 8);
  const maxHandleLen =
    MAX_STANDBY_SPRITE_NAME_LENGTH - prefix.length - 1 - (suffix ? suffix.length + 1 : 0);
  const clipped =
    normalizeHandle(handle).slice(0, Math.max(1, maxHandleLen)).replace(/-+$/g, "") || "box";
  return suffix ? `${prefix}-${clipped}-${suffix}` : `${prefix}-${clipped}`;
};
