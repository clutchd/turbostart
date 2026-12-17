import { expect, test } from "bun:test";
import { captureEvent, initTelemetry } from "../src/lib/telemetry.ts";

test("telemetry cleanly no-ops when VITE_POSTHOG_KEY is unset", () => {
  expect(initTelemetry(undefined)).toBe(false);
  expect(initTelemetry("")).toBe(false);
  expect(initTelemetry("   ")).toBe(false);
  expect(() => captureEvent("signup_step", { step: "visit" })).not.toThrow();
});
