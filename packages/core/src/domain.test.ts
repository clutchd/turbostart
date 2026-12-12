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
    expect(validateHandle("a").ok).toBe(false);
    expect(validateHandle("ab").ok).toBe(false);
    expect(validateHandle("abc").ok).toBe(true);
    expect(spriteNameForHandle("jake-ops")).toBe("ts-jake-ops");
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
