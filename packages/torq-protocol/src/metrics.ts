import type { InsightsRow } from './api'

/** Failure reasons after a successful download that never became a healthy run. */
export const NOT_RUN_REASONS: ReadonlySet<string> = new Set(['not_marked', 'hook_miss', 'js_error'])

export interface ReleaseSummary {
  releaseId: string
  embedded: boolean
  downloaded: number
  applied: number
  /** Summed over the window: device-days, not users. */
  activeDeviceDays: number
  failed: number
  /** Failed events with reason `incompatible`. */
  incompatible: number
  /** failed excluding `incompatible` / (applied + that). Null when the denominator is 0. */
  failureRate: number | null
  /** Upper bound; null for the embedded bundle. */
  notYetRun: number | null
  /** active(release) / sum of active over every release id on `adoptionDay`; null with no active events that day. */
  adoptionPercent: number | null
  adoptionDay: string
  notMarked: number
  failedJsError: number
  /** `hook_not_run` events on this release id (meaningful on the embedded id). */
  hookNotRun: number
  warnings: string[]
}

export const NOT_MARKED_WARNING =
  'Many launches ended before the 5 s health check with no JavaScript error caught. Either the update crashes early ' +
  "(a top-level module error, an evaluate error, a native crash) or TorqProvider isn't running. Check hook_not_run and " +
  'test the release on a device before raising the rollout.'

/** The latest complete UTC day: yesterday. */
export function latestCompleteDay(now: Date): string {
  return new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10)
}

/** The rows of each release id, in the order the ids first appear. */
export function groupByRelease(rows: InsightsRow[]): Map<string, InsightsRow[]> {
  const byRelease = new Map<string, InsightsRow[]>()
  for (const row of rows) {
    const list = byRelease.get(row.releaseId) ?? []
    list.push(row)
    byRelease.set(row.releaseId, list)
  }
  return byRelease
}

function sum(rows: InsightsRow[], event: string, reason?: (r: string) => boolean): number {
  return rows.filter((r) => r.event === event && (!reason || reason(r.reason))).reduce((n, r) => n + r.count, 0)
}

/**
 * Each release id's `active` count on one UTC day, devices not device-days. Every id in the rows has an entry, 0 when
 * nothing was active that day. The embedded id is a release id here too.
 */
export function activeOnDay(rows: InsightsRow[], day: string): Map<string, number> {
  const active = new Map<string, number>()
  for (const [releaseId, list] of groupByRelease(rows)) {
    active.set(
      releaseId,
      sum(
        list.filter((r) => r.day === day),
        'active',
      ),
    )
  }
  return active
}

/** Derived fields for one platform's and channel's rows (the embedded id is the synthetic one in the rows). */
export function summarize(rows: InsightsRow[], now: Date = new Date()): ReleaseSummary[] {
  const byRelease = groupByRelease(rows)
  const adoptionDay = latestCompleteDay(now)
  const activeByRelease = activeOnDay(rows, adoptionDay)
  let totalActive = 0
  for (const active of activeByRelease.values()) totalActive += active
  const hookNotRunEmbedded = [...byRelease]
    .filter(([id]) => id.startsWith('embedded:'))
    .reduce((n, [, list]) => n + sum(list, 'hook_not_run'), 0)

  return [...byRelease].map(([releaseId, list]) => {
    const embedded = releaseId.startsWith('embedded:')
    const downloaded = sum(list, 'downloaded')
    const applied = sum(list, 'applied')
    const failed = sum(list, 'failed')
    const incompatible = sum(list, 'failed', (r) => r === 'incompatible')
    const failedCounted = failed - incompatible
    const notMarked = sum(list, 'failed', (r) => r === 'not_marked')
    const failedJsError = sum(list, 'failed', (r) => r === 'js_error')
    const denominator = applied + failedCounted
    const notRunFailures = sum(list, 'failed', (r) => NOT_RUN_REASONS.has(r))
    const active = activeByRelease.get(releaseId) ?? 0
    const warnings: string[] = []
    if (notMarked >= 5 && failedJsError === 0) {
      warnings.push(`${NOT_MARKED_WARNING} hook_not_run on embedded: ${hookNotRunEmbedded}.`)
    }
    return {
      releaseId,
      embedded,
      downloaded,
      applied,
      activeDeviceDays: sum(list, 'active'),
      failed,
      incompatible,
      failureRate: denominator === 0 ? null : failedCounted / denominator,
      notYetRun: embedded ? null : Math.max(0, downloaded - applied - notRunFailures),
      adoptionPercent: totalActive === 0 ? null : (active / totalActive) * 100,
      adoptionDay,
      notMarked,
      failedJsError,
      hookNotRun: sum(list, 'hook_not_run'),
      warnings,
    }
  })
}

const Z = 1.96

/**
 * The 95% Wilson score interval (z = 1.96) for f failures in n trials, as fractions of 1. Null when n is 0.
 * It stays sensible at small n and at f = 0 or f = n, where the plain normal interval does not.
 */
export function wilson(f: number, n: number): { lower: number; upper: number } | null {
  if (n === 0) return null
  if (!Number.isFinite(f) || !Number.isFinite(n) || n < 0 || f < 0 || f > n) {
    throw new RangeError(`wilson needs 0 <= f <= n, got f=${f}, n=${n}`)
  }
  const p = f / n
  const scale = 1 + (Z * Z) / n
  const centre = (p + (Z * Z) / (2 * n)) / scale
  const half = (Z * Math.sqrt((p * (1 - p)) / n + (Z * Z) / (4 * n * n))) / scale
  // Rounding can leave 1e-17 outside [0, 1] at f = 0 or f = n.
  return { lower: Math.max(0, centre - half), upper: Math.min(1, centre + half) }
}
