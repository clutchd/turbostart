import type { PostHog } from "posthog-js";

export type SignupStep = "visit" | "signup" | "verify" | "demo";

export interface TelemetryEvents {
  readonly signup_step: {
    readonly step: SignupStep;
  };
}

let client: Promise<PostHog | null> | undefined;

export function initTelemetry(key: string | undefined = import.meta.env.VITE_POSTHOG_KEY): boolean {
  const trimmed = key?.trim();
  if (!trimmed || client) return Boolean(client);
  client = import("posthog-js")
    .then(({ default: posthog }) => {
      posthog.init(trimmed, {
        api_host: "/ingest",
        ui_host: "https://us.posthog.com",
        capture_exceptions: true,
      });
      return posthog;
    })
    .catch(() => {
      client = undefined;
      return null;
    });
  return true;
}

export function captureEvent<Name extends keyof TelemetryEvents>(
  event: Name,
  properties: TelemetryEvents[Name],
): void {
  void client?.then((posthog) => posthog?.capture(event, properties));
}
