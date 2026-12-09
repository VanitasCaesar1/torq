import { sha256Hex } from './manifest'

/**
 * True when the device is in the release's rollout. Hashing with the release id
 * picks an independent subset per release; raising the percent only adds devices.
 */
export async function inRollout(installId: string, releaseId: string, percent: number): Promise<boolean> {
  const hash = await sha256Hex(`${installId}:${releaseId}`)
  return parseInt(hash.slice(0, 8), 16) % 100 < percent
}

/** A device's two numbers in one experiment, each from 0 to 99. */
export interface ExperimentDraw {
  /** The device is in the experiment when `gate` is below the percent. */
  gate: number
  /** Which arm the device gets. Independent of `gate`, so raising the percent moves no device between arms. */
  bucket: number
}

/** One hash per device and experiment, split into the gate and the bucket. The `:x:` keeps it apart from `inRollout`. */
export async function experimentDraw(installId: string, experimentId: string): Promise<ExperimentDraw> {
  const hash = await sha256Hex(`${installId}:x:${experimentId}`)
  return { gate: parseInt(hash.slice(0, 8), 16) % 100, bucket: parseInt(hash.slice(8, 16), 16) % 100 }
}

/** True when the draw is inside the experiment's percent and in the arm's range `[lo, hi)`. */
export function inExperiment(draw: ExperimentDraw, percent: number, lo: number, hi: number): boolean {
  return draw.gate < percent && lo <= draw.bucket && draw.bucket < hi
}
