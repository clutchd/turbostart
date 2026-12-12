import { describe, expect, test } from "bun:test";
import {
  canOrgProvisionAnotherInstance,
  normalizeHandle,
  spriteNameForHandle,
  validateHandle,
} from "./index.ts";

describe("handles", () => {
  test("normalizes display handles and blocks reserved subdomains", () => {
    expect(normalizeHandle("  Jake_Ops!  ")).toBe("jake-ops");
    expect(validateHandle("jake-ops")).toEqual({ ok: true, handle: "jake-ops" });
    expect(validateHandle("api").ok).toBe(false);
    expect(validateHandle("ab").ok).toBe(false);
    expect(spriteNameForHandle("jake-ops")).toBe("ts-jake-ops");
  });

  test("blocks api- handles because the router serves api-<stage> hosts as control plane", () => {
    expect(validateHandle("api-team")).toEqual({
      ok: false,
      reason: 'Handle "api-team" is reserved by turbostart.',
    });
    expect(validateHandle("apiary").ok).toBe(true);
  });
});

describe("org instance capacity", () => {
  test("personal org enforces subscription and 1-VM cap while business org allows unlimited VMs", () => {
    expect(
      canOrgProvisionAnotherInstance({ subscriptionStatus: "inactive", maxInstances: 1 }, 0),
    ).toEqual({
      allowed: false,
      reason: 'Organization subscription is "inactive". An active subscription is required.',
    });

    expect(
      canOrgProvisionAnotherInstance({ subscriptionStatus: "active", maxInstances: 1 }, 1).allowed,
    ).toBe(false);

    expect(
      canOrgProvisionAnotherInstance({ subscriptionStatus: "active", maxInstances: null }, 250),
    ).toEqual({ allowed: true });
  });
});
