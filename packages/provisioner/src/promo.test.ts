import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("promo dry runs preview a one-use invite and reject malformed redemption limits offline", () => {
  const preview = (...args: string[]) =>
    Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        resolve(import.meta.dir, "cli.ts"),
        "promo",
        "create",
        "--dry-run",
        "--code",
        "test-only",
        ...args,
      ],
      { env: {} },
    );
  const result = preview();
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({
    code: "TEST-ONLY",
    percentOff: 100,
    maxRedemptions: 1,
    dryRun: true,
  });
  for (const limit of ["2oops", "0", "1.5", "bad"]) {
    const invalid = preview("--max-redemptions", limit);
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr.toString()).toContain("--max-redemptions must be a positive integer");
  }
});
