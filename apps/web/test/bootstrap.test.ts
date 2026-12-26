import { describe, expect, test } from "bun:test";
import {
  type EdgeStatus,
  shouldFetchAccountOnEffect,
  shouldFetchHealthOnEffect,
} from "../src/bootstrap.ts";

describe("dashboard hydration fetch gates", () => {
  test("direct /dashboard mount skips both /api/auth/me and /api/health", () => {
    expect(shouldFetchAccountOnEffect({ onDashboard: true, accountChecked: false })).toBe(false);
    expect(
      shouldFetchHealthOnEffect({ edgeStatus: "unknown", onDashboard: true, modalOpen: false }),
    ).toBe(false);
  });

  test("leaving /dashboard while unresolved triggers whichever fetch is still pending", () => {
    // Neither resolved (e.g. /api/dashboard 500 or user navigated away mid-request)
    expect(shouldFetchAccountOnEffect({ onDashboard: false, accountChecked: false })).toBe(true);
    expect(
      shouldFetchHealthOnEffect({ edgeStatus: "unknown", onDashboard: false, modalOpen: false }),
    ).toBe(true);

    // Only account resolved (e.g. user signed in or 401), health still unknown
    expect(shouldFetchAccountOnEffect({ onDashboard: false, accountChecked: true })).toBe(false);
    expect(
      shouldFetchHealthOnEffect({ edgeStatus: "unknown", onDashboard: false, modalOpen: false }),
    ).toBe(true);

    // Only health resolved (e.g. modal opened on /dashboard), account still unchecked
    expect(shouldFetchAccountOnEffect({ onDashboard: false, accountChecked: false })).toBe(true);
    expect(
      shouldFetchHealthOnEffect({ edgeStatus: "online", onDashboard: false, modalOpen: false }),
    ).toBe(false);
  });

  test("/dashboard with onboarding modal open still fetches /api/health", () => {
    expect(
      shouldFetchHealthOnEffect({ edgeStatus: "unknown", onDashboard: true, modalOpen: true }),
    ).toBe(true);
  });

  test("after dashboard hydration, leaving /dashboard fires zero redundant fetches", () => {
    const accountChecked = true;
    const edgeStatus: EdgeStatus = "online";

    expect(shouldFetchAccountOnEffect({ onDashboard: false, accountChecked })).toBe(false);
    expect(shouldFetchHealthOnEffect({ edgeStatus, onDashboard: false, modalOpen: false })).toBe(
      false,
    );
    expect(shouldFetchHealthOnEffect({ edgeStatus, onDashboard: false, modalOpen: true })).toBe(
      false,
    );
  });

  test("on / -> /login navigation, once checked, neither refires", () => {
    // Initial mount on /
    expect(shouldFetchAccountOnEffect({ onDashboard: false, accountChecked: false })).toBe(true);
    expect(
      shouldFetchHealthOnEffect({ edgeStatus: "unknown", onDashboard: false, modalOpen: false }),
    ).toBe(true);

    // After resolving on / and navigating to /login (onDashboard stays false)
    expect(shouldFetchAccountOnEffect({ onDashboard: false, accountChecked: true })).toBe(false);
    expect(
      shouldFetchHealthOnEffect({ edgeStatus: "online", onDashboard: false, modalOpen: false }),
    ).toBe(false);
  });

  test("on 401 requireDashboardLogin, accountChecked=true avoids extra /api/auth/me on /login", () => {
    // requireDashboardLogin sets accountChecked = true before navigating to /login
    expect(shouldFetchAccountOnEffect({ onDashboard: false, accountChecked: true })).toBe(false);
    // Health remains unknown until resolved on /login
    expect(
      shouldFetchHealthOnEffect({ edgeStatus: "unknown", onDashboard: false, modalOpen: false }),
    ).toBe(true);
  });

  test("offline edgeStatus defers to the online retry listener", () => {
    expect(
      shouldFetchHealthOnEffect({ edgeStatus: "offline", onDashboard: false, modalOpen: false }),
    ).toBe(false);
    expect(
      shouldFetchHealthOnEffect({ edgeStatus: "offline", onDashboard: true, modalOpen: true }),
    ).toBe(false);
  });
});
