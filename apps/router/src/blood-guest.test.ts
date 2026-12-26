import { expect, test } from "bun:test";
import { sprites2NameForSession } from "@turbostart/core";
import { guestArgs, guestDigest, guestKey, installBloodGuest } from "./blood-guest.ts";
import { Sprites2Client } from "./sprites2-worker.ts";

test("a Fly guest must match the tenant, stage, binary pin and signed callback host", async () => {
  for (const canary of [true, false]) {
    const domain = canary ? "canary.turbostart.dev" : "turbostart.dev";
    const handle = "a-long-dashed-workspace";
    const name = sprites2NameForSession(handle, "abcdef01-1234", canary);
    const args = guestArgs(handle, domain);
    expect(guestKey(name, handle, domain)).toBe(
      (canary ? "canary" : "prod") + ":guest:" + guestDigest,
    );
    expect(args[args.indexOf("--edge-url") + 1]).toBe(
      canary ? "https://api-canary.turbostart.dev" : "https://api.turbostart.dev",
    );
    expect(args[args.indexOf("--base-domain") + 1]).toBe(domain);
    expect(() => guestKey(name, "other", domain)).toThrow();
    expect(() =>
      guestKey(name, handle, canary ? "turbostart.dev" : "canary.turbostart.dev"),
    ).toThrow();
    expect(() => guestKey(name, handle, "example.org")).toThrow();
  }
  const prodName = sprites2NameForSession("a-long-dashed-workspace", "abcdef01-1234", false);
  await expect(
    installBloodGuest(
      new Sprites2Client("fixture"),
      prodName,
      "a-long-dashed-workspace",
      "turbostart.dev",
      { get: async () => new ArrayBuffer(1) },
    ),
  ).rejects.toThrow("build mismatch");
});
