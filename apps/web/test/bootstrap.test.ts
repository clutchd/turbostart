import { describe, expect, test } from "bun:test";
import {
  type EdgeStatus,
  shouldFetchAccountOnEffect,
  shouldFetchHealthOnEffect,
} from "../src/bootstrap.ts";

describe("bootstrap fetch predicates", () => {
  test("shouldFetchAccountOnEffect only fetches off-dashboard while unchecked", () => {
    const cases: ReadonlyArray<
      readonly [Parameters<typeof shouldFetchAccountOnEffect>[0], boolean]
    > = [
      [{ onDashboard: false, accountChecked: false }, true],
      [{ onDashboard: false, accountChecked: true }, false],
      [{ onDashboard: true, accountChecked: false }, false],
      [{ onDashboard: true, accountChecked: true }, false],
    ];
    for (const [input, expected] of cases) {
      expect(shouldFetchAccountOnEffect(input)).toBe(expected);
    }
  });

  test("shouldFetchHealthOnEffect only fetches unknown status off-dashboard or with modal open", () => {
    const cases: ReadonlyArray<
      readonly [
        {
          readonly edgeStatus: EdgeStatus;
          readonly onDashboard: boolean;
          readonly modalOpen: boolean;
        },
        boolean,
      ]
    > = [
      [{ edgeStatus: "unknown", onDashboard: false, modalOpen: false }, true],
      [{ edgeStatus: "unknown", onDashboard: false, modalOpen: true }, true],
      [{ edgeStatus: "unknown", onDashboard: true, modalOpen: false }, false],
      [{ edgeStatus: "unknown", onDashboard: true, modalOpen: true }, true],
      [{ edgeStatus: "online", onDashboard: false, modalOpen: false }, false],
      [{ edgeStatus: "online", onDashboard: true, modalOpen: true }, false],
      [{ edgeStatus: "offline", onDashboard: false, modalOpen: false }, false],
      [{ edgeStatus: "offline", onDashboard: true, modalOpen: true }, false],
    ];
    for (const [input, expected] of cases) {
      expect(shouldFetchHealthOnEffect(input)).toBe(expected);
    }
  });
});
