// T3 Code store builds accept a pasted pairing URL in Address but ignore URL prefills.
export const T3_ADD_ENVIRONMENT_URL = "t3code://connections/new";

export const OFFICIAL_MOBILE_APPS = {
  ios: "https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824",
  android: "https://play.google.com/store/apps/details?id=com.t3tools.t3code",
} as const;

export function buildDirectPairUrl(baseUrl: string, token: string): string {
  const url = new URL("/pair", baseUrl);
  url.hash = new URLSearchParams({ token }).toString();
  return url.toString();
}
