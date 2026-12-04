import { sha256Hex } from "./manifest";

/**
 * True when the device is in the release's rollout. Hashing with the release id
 * picks an independent subset per release; raising the percent only adds devices.
 */
export async function inRollout(installId: string, releaseId: string, percent: number): Promise<boolean> {
  const hash = await sha256Hex(`${installId}:${releaseId}`);
  return parseInt(hash.slice(0, 8), 16) % 100 < percent;
}
