import * as S from "effect/Schema";
import type { TeamRole } from "./access.ts";

const fingerprint = S.String.check(S.isPattern(/^[0-9a-f]{64}$/));
const timestamp = S.String.check(S.makeFilter((v) => Number.isFinite(Date.parse(v))));
const label = S.optionalKey(S.String.check(S.isMaxLength(120)));
const client = {
  label,
  deviceType: label,
  os: label,
  browser: label,
  ipAddress: S.optionalKey(S.String.check(S.isPattern(/^[\da-fA-F.:]{2,45}$/))),
};
const grant = {
  id: fingerprint,
  createdAt: timestamp,
  expiresAt: timestamp,
  permissions: S.Array(S.String.check(S.isPattern(/^[a-z-]+:[a-z-]+$/))),
};

export const ConnectionTarget = S.Struct({
  kind: S.Literals(["session", "pairing", "device"]),
  expireSetup: S.optionalKey(S.Boolean),
  id: fingerprint,
});
export type ConnectionTarget = typeof ConnectionTarget.Type;

export const ConnectionSnapshot = S.Struct({
  live: S.Boolean,
  revocation: S.NullOr(S.Literals(["revoked", "gone", "revoked_all"])),
  sessions: S.Array(
    S.Struct({
      ...grant,
      ...client,
      pairingFingerprint: S.optionalKey(fingerprint),
      method: S.String.check(S.isPattern(/^[a-z-]{1,40}$/)),
      connected: S.NullOr(S.Boolean),
      lastConnectedAt: S.NullOr(timestamp),
    }),
  ),
  pairings: S.Array(S.Struct({ ...grant, label, approvalPending: S.Boolean })),
  devices: S.Array(S.Struct({ ...client, id: fingerprint, approvedAt: timestamp })),
});
// Only the control plane can attribute a session. Never accept identities from the VM.
export interface ConnectionOrigin {
  readonly source: "link" | "confirmed";
  readonly role: TeamRole;
  readonly email?: string;
  readonly self: boolean;
}

export const EdgeConnectionEventType = S.Literals(["ws_connect", "browser_pair", "token_exchange"]);
export type EdgeConnectionEventType = typeof EdgeConnectionEventType.Type;

export const EdgeConnectionEvent = S.Struct({
  id: S.String,
  eventType: EdgeConnectionEventType,
  clientIp: S.NullOr(S.String),
  country: S.NullOr(S.String),
  city: S.NullOr(S.String),
  asn: S.NullOr(S.Number),
  asOrganization: S.NullOr(S.String),
  clientSummary: S.NullOr(S.String),
  createdAt: timestamp,
});
export type EdgeConnectionEvent = typeof EdgeConnectionEvent.Type;
export type ServerConnections = typeof ConnectionSnapshot.Type & {
  readonly checkedAt: string;
  readonly setupLinksExpired?: boolean;
  readonly origins?: Readonly<Record<string, ConnectionOrigin>>;
};
