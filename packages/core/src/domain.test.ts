import { describe, expect, test } from "bun:test";
import {
  canOrgProvisionAnotherInstance,
  normalizeHandle,
  spriteNameForHandle,
  spriteNameForStageHandle,
  slugFromLabel,
  teamSlugError,
  validateHandle,
  validateManagedHandle,
} from "./index.ts";

describe("handles", () => {
  test("normalizes display handles and blocks reserved subdomains", () => {
    expect(normalizeHandle("  Jake_Ops!  ")).toBe("jake-ops");
    expect(validateHandle("jakeops2")).toEqual({ ok: true, handle: "jakeops2" });
    expect(validateManagedHandle("jake-ops", { existing: true }).ok).toBe(true);
    expect(slugFromLabel("Jake_Ops / 2")).toBe("jakeops2");
    expect(teamSlugError("dev23")).toBeNull();
    expect(teamSlugError("loro")).toContain("reserved");
    for (const name of [
      "Mixed",
      "a/b",
      "jake-ops",
      "my box",
      "my_box",
      "a.b",
      "café",
      "abc ",
      "a".repeat(33),
    ]) {
      expect(validateHandle(name).ok).toBe(false);
      expect(validateManagedHandle(name).ok).toBe(false);
      expect(teamSlugError(name)).toBeTruthy();
    }
    expect(validateHandle("api").ok).toBe(false);
    expect(validateHandle("a").ok).toBe(false);
    expect(validateHandle("ab").ok).toBe(false);
    expect(validateHandle("abc").ok).toBe(true);
    expect(spriteNameForHandle("jake-ops")).toBe("ts-jake-ops");
    expect(spriteNameForStageHandle("jake-ops", "prod")).toBe("ts-jake-ops");
    expect(spriteNameForStageHandle("jake-ops", "canary")).toBe("ts-canary-jake-ops");
  });

  test("protects owner names at registration without claiming unrelated addresses", () => {
    for (const name of [
      "ClutchD",
      "clutch-d",
      "FORM_BRO",
      "help-formbro",
      "i-can-drivers",
      "loro",
      "Loro",
      "loro-support",
      "TryLoro",
      "turbo-start",
      "crutch-the-clutch",
      "william",
      "wcrutchfield",
      "William Crutchfield",
    ]) {
      expect(validateHandle(name)).toMatchObject({
        ok: false,
        reason: expect.stringContaining("reserved"),
      });
    }
    expect(validateHandle("williamsmith").ok).toBe(true);
    expect(validateHandle("formbrowser").ok).toBe(true);
    expect(validateManagedHandle("clutchd").ok).toBe(true);
    expect(validateManagedHandle("api-internal").ok).toBe(false);
  });

  test("only valid personal and brand names can prompt for verification", () => {
    const migrated = { reservedHandlesRequireSignIn: true };
    for (const account of [null, migrated]) {
      expect(validateHandle("loro", account)).toMatchObject({
        ok: false,
        requiresVerification: true,
      });
      for (const handle of ["turbostart", "studio", "api", "Loro", "loro-test"]) {
        const result = validateHandle(handle, account);
        expect(result.ok).toBe(false);
        expect(result.requiresVerification).toBeUndefined();
      }
    }
    expect(validateHandle("loro", {}).requiresVerification).toBeUndefined();
    expect(validateHandle("loro", { canUseReservedHandles: true }).ok).toBe(true);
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
