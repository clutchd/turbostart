// Stable server target reviewed with the hosting release. Nightlies stay on their own track.
export const T3_RELEASE = "0.1.16";

export function compareServerVersion(value: string | null, target: string = T3_RELEASE) {
  const parts = value?.match(/^(?:t3 v|v)?(\d+)\.(\d+)\.(\d+)$/);
  if (!parts) return undefined;
  const pinned = target.split(".");
  for (let index = 0; index < 3; index++) {
    const difference = Number(parts[index + 1]) - Number(pinned[index]);
    if (difference) return Math.sign(difference);
  }
  return 0;
}
