export type EdgeStatus = "unknown" | "online" | "offline";

export function shouldFetchAccountOnEffect(input: {
  readonly onDashboard: boolean;
  readonly accountChecked: boolean;
}): boolean {
  return !input.onDashboard && !input.accountChecked;
}

export function shouldFetchHealthOnEffect(input: {
  readonly edgeStatus: EdgeStatus;
  readonly onDashboard: boolean;
  readonly modalOpen: boolean;
}): boolean {
  if (input.edgeStatus !== "unknown") return false;
  if (input.onDashboard && !input.modalOpen) return false;
  return true;
}
