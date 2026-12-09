import type { ReleaseListItem, ReleasesResponse } from 'torq-protocol'

/**
 * Device-count estimates in confirmations (docs/designs/dashboard.md, D18). Everything here is computed in the browser
 * from `GET /v1/dash/releases`: `A(r)` is release r's active count on the latest complete UTC day, and `C` is the sum of
 * `A` over the platform and channel, embedded included.
 */
export interface Basis {
  /** The latest complete UTC day the counts are for, `2026-12-04`. */
  day: string
  /** `C`. */
  total: number
  /** Real releases, newest first. */
  releases: ReleaseListItem[]
}

export function basisOf(data: ReleasesResponse | undefined): Basis | null {
  if (!data) return null
  return {
    day: data.activeOnDay.day,
    total: data.activeOnDay.total,
    releases: data.releases.filter((r) => !r.summary.embedded),
  }
}

/**
 * `A(r)`: about the number of devices running r. It is null only while there is no count because the release was
 * published after the day (D18). An older release nobody ran that day has a count of 0.
 */
export function devicesOn(basis: Basis, release: ReleaseListItem): number | null {
  if (release.createdAt.slice(0, 10) > basis.day) return null
  return Math.round(((release.summary.adoptionPercent ?? 0) / 100) * basis.total)
}

/** Two significant figures above 1,000 ("about 2,300"). Smaller numbers are shown as they are. */
export function roundN(n: number): number {
  if (n <= 1000) return n
  const step = 10 ** (Math.floor(Math.log10(n)) - 1)
  return Math.round(n / step) * step
}

/**
 * An estimate: `n` is the number to show (null when there is no count yet), and `exact` is the unrounded one that the
 * type-to-confirm rule reads.
 */
export interface Estimate {
  n: number | null
  exact: number | null
}

const known = (value: number): Estimate => ({ n: roundN(value), exact: value })
const unknown: Estimate = { n: null, exact: null }

/** Raise r from p% to q%: `⌈C × (q − p) / 100⌉`, an upper bound. */
export const raiseEstimate = (basis: Basis, from: number, to: number): Estimate =>
  known(Math.ceil((basis.total * (to - from)) / 100))

/** Pause r: `A(r)`. */
export function pauseEstimate(basis: Basis, release: ReleaseListItem): Estimate {
  const a = devicesOn(basis, release)
  return a === null ? unknown : known(a)
}

/** Unpause r at p%: `max(0, ⌈C × p / 100⌉ − A(r))`, an upper bound. */
export function unpauseEstimate(basis: Basis, release: ReleaseListItem): Estimate {
  const a = devicesOn(basis, release)
  return a === null ? unknown : known(Math.max(0, Math.ceil((basis.total * release.rolloutPercent) / 100) - a))
}

/** Re-enable r at p%: `⌈C × p / 100⌉`, an upper bound. It needs no count of r's own. */
export const enableEstimate = (basis: Basis, release: ReleaseListItem): Estimate =>
  known(Math.ceil((basis.total * release.rolloutPercent) / 100))

/** Stop r: `A(r)`. */
export const stopEstimate = pauseEstimate

/** The newest older live release on the same framework id, where devices in r's rollout land when r is stopped. */
export function stopTarget(basis: Basis, release: ReleaseListItem): ReleaseListItem | null {
  return (
    basis.releases.find(
      (r) => r.seq < release.seq && r.enabled && !r.paused && r.frameworkId === release.frameworkId,
    ) ?? null
  )
}

/** The sum of `A` over some releases. One without a count makes the whole sum unknown. */
function sum(basis: Basis, releases: ReleaseListItem[]): Estimate {
  let total = 0
  for (const r of releases) {
    const a = devicesOn(basis, r)
    if (a === null) return unknown
    total += a
  }
  return known(total)
}

/** The devices on some releases, summed: unknown when any has no count yet. */
export const sumDevices = sum

/** The enabled releases a rollback to `target` stops: every enabled release newer than it. */
export const newerEnabled = (basis: Basis, target: ReleaseListItem): ReleaseListItem[] =>
  basis.releases.filter((r) => r.enabled && r.seq > target.seq)

/** Roll back to t: the sum of `A(r)` over enabled r newer than t. */
export const rollbackToEstimate = (basis: Basis, target: ReleaseListItem): Estimate =>
  sum(basis, newerEnabled(basis, target))

/** Roll back to the store build: the sum of `A(r)` over every enabled release. */
export const rollbackToStoreEstimate = (basis: Basis): Estimate =>
  sum(
    basis,
    basis.releases.filter((r) => r.enabled),
  )

/** The newest enabled release, paused or not: what "Stop the newest release" stops. */
export const newestEnabled = (basis: Basis): ReleaseListItem | null => basis.releases.find((r) => r.enabled) ?? null

/**
 * A Stop or rollback asks the member to type the platform and channel when N is over 1,000, over half of C, or not
 * known.
 */
export const needsTyping = (basis: Basis, estimate: Estimate): boolean =>
  estimate.exact === null || estimate.exact > 1000 || estimate.exact > basis.total / 2
