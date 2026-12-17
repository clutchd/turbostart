import type { MachineTier } from "./domain.ts";

export type OperatorInstanceAction = "wake" | "restart" | "suspend" | "reactivate" | "health";

export interface OperatorInstanceView {
  readonly id: string;
  readonly handle: string;
  readonly publicUrl: string;
  readonly spriteName: string;
  readonly provider: string;
  readonly status: string;
  readonly liveSpriteStatus: string | null;
  readonly idleSeconds: number | null;
  readonly scheduledWake: { readonly reportedAt: number; readonly dueAt: number | null } | null;
  readonly t3Version: string | null;
  readonly machineTier: MachineTier;
  readonly baselineCheckpointId: string | null;
  readonly ownerEmail: string | null;
  readonly orgId: string;
  readonly orgSlug: string;
  readonly orgName: string;
  readonly orgKind: string;
  readonly orgOwnerEmail: string;
  readonly subscriptionStatus: string | null;
  readonly membersSeeAll: boolean;
  readonly hasKvRoute: boolean;
  readonly originHardened: boolean;
  readonly routeStatus: "active" | "suspended" | null;
  readonly publicDemo: boolean;
  readonly routeMatchesSprite: boolean;
  readonly routeUpdatedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface OperatorFleetRolloutView {
  readonly id: string;
  readonly release: string;
  readonly pilot: string;
  readonly state: string;
  readonly wake: boolean;
  readonly reason: string | null;
  readonly verified: number;
  readonly total: number;
  readonly failed: number;
  readonly updatedAt: number;
}

export interface OperatorOverviewPayload {
  readonly stage: string;
  readonly tenantDomain: string;
  readonly checkedAt: string;
  readonly summary: {
    readonly totalInstances: number;
    readonly running: number;
    readonly sleeping: number;
    readonly routeDrift: number;
    readonly workspaces: number;
  };
  readonly instances: ReadonlyArray<OperatorInstanceView>;
  readonly rollouts: ReadonlyArray<OperatorFleetRolloutView>;
}

export interface OperatorHealthEvent {
  readonly id: string;
  readonly eventType: string;
  readonly statusCode: number | null;
  readonly latencyMs: number | null;
  readonly detail: string | null;
  readonly createdAt: string;
}

export interface OperatorEdgeActivityItem {
  readonly id: string;
  readonly eventType: "ws_connect" | "browser_pair" | "token_exchange";
  readonly clientIp: string | null;
  readonly country: string | null;
  readonly city: string | null;
  readonly asn: number | null;
  readonly asOrganization: string | null;
  readonly clientSummary: string | null;
  readonly createdAt: string;
}

export interface OperatorRequestOutcome {
  readonly instanceId: string;
  readonly client: string;
  readonly operation: "connect" | "upload";
  readonly step: "ticket_check" | "ticket" | "socket" | "upload_check" | "upload";
  readonly source: "router" | "upstream" | "proxy";
  readonly statusCode: number;
  readonly latencyMs: number;
  readonly observedAt: number;
  readonly count: number;
  readonly success: boolean;
}

export interface OperatorActivity {
  readonly checkedAt: number;
  readonly outcomes: readonly OperatorRequestOutcome[];
}
