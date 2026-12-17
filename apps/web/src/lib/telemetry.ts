import posthog from "posthog-js";

export type SignupStep = "visit" | "signup" | "verify" | "demo";

export interface TelemetryEvents {
  readonly signup_step: {
    readonly step: SignupStep;
  };
}

let initialized = false;

export function initTelemetry(key: string | undefined = import.meta.env.VITE_POSTHOG_KEY): boolean {
  const trimmed = key?.trim();
  if (!trimmed || initialized) return initialized;
  posthog.init(trimmed, {
    api_host: "/ingest",
    ui_host: "https://us.posthog.com",
    capture_exceptions: true,
  });
  initialized = true;
  return true;
}

export function captureEvent<Name extends keyof TelemetryEvents>(
  event: Name,
  properties: TelemetryEvents[Name],
): void {
  if (!initialized) return;
  posthog.capture(event, properties);
}
