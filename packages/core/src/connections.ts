import * as S from "effect/Schema";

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
  revocation: S.NullOr(S.Literals(["revoked", "gone"])),
  sessions: S.Array(
    S.Struct({
      ...grant,
      ...client,
      method: S.String.check(S.isPattern(/^[a-z-]{1,40}$/)),
      connected: S.NullOr(S.Boolean),
      lastConnectedAt: S.NullOr(timestamp),
    }),
  ),
  pairings: S.Array(S.Struct({ ...grant, label, approvalPending: S.Boolean })),
  devices: S.Array(S.Struct({ ...client, id: fingerprint, approvedAt: timestamp })),
});
export type ServerConnections = typeof ConnectionSnapshot.Type & {
  readonly checkedAt: string;
  readonly setupLinksExpired?: boolean;
};
