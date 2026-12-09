import type { InsightsRow } from './api'
import type { ArmCounts, Experiment, ExperimentData, ExperimentView } from './console'
import { pickPrevious, type Positioned } from './releases'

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

/** A release is compared only as far as its samples allow: under 20 first launches there is no difference to state. */
export const MIN_SAMPLE = 20

/** One side of a comparison: failures (not counting `incompatible`) and first launches. */
export interface FailureCounts {
  f: number
  n: number
}

export interface CompareResult {
  verdict: 'higher' | 'lower' | 'same' | 'too_few_a' | 'too_few_b'
  /** |a's rate - b's rate| in percentage points; null unless higher or lower. */
  points: number | null
  /** `points` rounds to 0.0, so the text says "less than 0.1 points". */
  tiny: boolean
}

/**
 * Whether a fails more often than b: `too_few_a` when a has fewer than `minSample` launches (checked first),
 * `too_few_b` when b has; `higher` when a's 95% Wilson interval lies wholly above b's, `lower` when wholly below,
 * otherwise `same`. The console, the CLI and the `regression` check all use this one rule.
 */
export function compareReleases(a: FailureCounts, b: FailureCounts, minSample: number): CompareResult {
  const none = { points: null, tiny: false }
  if (a.n < minSample) return { verdict: 'too_few_a', ...none }
  if (b.n < minSample) return { verdict: 'too_few_b', ...none }
  const bandA = wilson(a.f, a.n)
  const bandB = wilson(b.f, b.n)
  if (!bandA || !bandB) return { verdict: a.n < 1 ? 'too_few_a' : 'too_few_b', ...none }
  if (bandA.lower > bandB.upper || bandA.upper < bandB.lower) {
    const points = Math.abs((a.f / a.n - b.f / b.n) * 100)
    return { verdict: bandA.lower > bandB.upper ? 'higher' : 'lower', points, tiny: points < 0.05 }
  }
  return { verdict: 'same', ...none }
}

export type SplitReason =
  | { kind: 'arm_paused'; label: string }
  | { kind: 'arm_stopped'; label: string }
  | { kind: 'too_few'; expected: number }
  | { kind: 'ended' }

/** Pearson's chi-squared critical values at p = 0.001, by the number of arms (k - 1 degrees of freedom). */
export const SPLIT_CRITICAL: Readonly<Record<number, number>> = { 2: 10.828, 3: 13.816 }

/** An arm's expected download count below this and the split check does not run. */
const SPLIT_MIN_EXPECTED = 8

/**
 * Whether each arm got its weight's share of downloads. Downloads, not launches: a bad arm loses devices to rollback,
 * which is a result and not a split error.
 */
export function splitCheck(
  arms: { label: string; weight: number; downloads: number; enabled: boolean; paused: boolean }[],
  ended = false,
): { ran: true; even: boolean; shares: number[] } | { ran: false; reason: SplitReason } {
  const critical = SPLIT_CRITICAL[arms.length]
  if (critical === undefined) throw new RangeError(`splitCheck needs 2 or 3 arms, got ${arms.length}`)
  if (ended) return { ran: false, reason: { kind: 'ended' } }
  for (const arm of arms) {
    if (!arm.enabled) return { ran: false, reason: { kind: 'arm_stopped', label: arm.label } }
    if (arm.paused) return { ran: false, reason: { kind: 'arm_paused', label: arm.label } }
  }
  const total = arms.reduce((n, arm) => n + arm.downloads, 0)
  const weights = arms.reduce((n, arm) => n + arm.weight, 0)
  const expected = arms.map((arm) => (total * arm.weight) / weights)
  const lowest = Math.min(...expected)
  if (lowest < SPLIT_MIN_EXPECTED) return { ran: false, reason: { kind: 'too_few', expected: lowest } }
  const chi = arms.reduce(
    (sum, arm, i) => sum + (arm.downloads - (expected[i] as number)) ** 2 / (expected[i] as number),
    0,
  )
  return { ran: true, even: chi <= critical, shares: arms.map((arm) => arm.downloads / total) }
}

/**
 * One release's counts over the UTC days `since` to `until` inclusive, from per-day rows (the `/v1/admin/insights`
 * shape). Launches and failures count as `summarize` counts them; `jsErrors` are `js_error` events, not
 * `summarize`'s `failedJsError`.
 */
export function armCounts(rows: InsightsRow[], releaseId: string, since: string, until: string): ArmCounts {
  const own = rows.filter((r) => r.releaseId === releaseId && r.day >= since && r.day <= until)
  const failed = sum(own, 'failed')
  const f = failed - sum(own, 'failed', (r) => r === 'incompatible')
  return {
    f,
    n: sum(own, 'applied') + f,
    downloads: sum(own, 'downloaded'),
    jsErrors: sum(own, 'js_error'),
    activeDeviceDays: sum(own, 'active'),
    notMarked: sum(own, 'failed', (r) => r === 'not_marked'),
  }
}

/** A release as `experimentData` needs it: its place in the order and its label. */
export interface ExperimentRelease extends Positioned {
  id: string
  label: number | null
}

const DAY_MS = 86_400_000

function daysBetween(since: string, until: string): string[] {
  const days: string[] = []
  const end = Date.parse(until)
  for (let t = Date.parse(since); t <= end; t += DAY_MS) days.push(new Date(t).toISOString().slice(0, 10))
  return days
}

/**
 * Builds an experiment's data from the experiment, its channel's releases and the insights rows. The window runs from
 * the day it started (or 89 days before `until`, if later) to `until`: `today` (a UTC day), or the day it ended. Rows
 * after `until` are dropped. The outside release is `pickPrevious` below the newest arm, with other arms skipped.
 */
export function experimentData(
  experiment: Experiment,
  releases: readonly ExperimentRelease[],
  rows: InsightsRow[],
  today: string,
): ExperimentData {
  const until = experiment.endedAt ? experiment.endedAt.slice(0, 10) : today
  const floor = new Date(Date.parse(until) - 89 * DAY_MS).toISOString().slice(0, 10)
  const started = experiment.startedAt.slice(0, 10)
  const since = started > floor ? started : floor
  const ids = experiment.arms.map((arm) => arm.releaseId)

  const newestArm = releases.filter((r) => ids.includes(r.id)).sort((x, y) => y.seq - x.seq)[0]
  const outside = newestArm ? pickPrevious({ ...newestArm, experiment_id: experiment.id }, releases) : null

  return {
    experiment,
    since,
    until,
    outside: outside ? { releaseId: outside.id, label: outside.label } : { releaseId: 'embedded', label: null },
    arms: ids.map((releaseId) => ({ releaseId, counts: armCounts(rows, releaseId, since, until) })),
    days: daysBetween(since, until).map((day) => ({
      day,
      releases: Object.fromEntries(ids.map((id) => [id, armCounts(rows, id, day, day)])),
    })),
  }
}

/** The data plus the verdicts (each later arm against the first, or the later of two against the earlier) and the split check. */
export function experimentView(data: ExperimentData, minSample: number): ExperimentView {
  const { experiment, arms } = data
  const first = arms[0]
  const verdicts = first
    ? arms.slice(1).map((arm) => ({
        a: arm.releaseId,
        b: first.releaseId,
        result: compareReleases(arm.counts, first.counts, minSample),
      }))
    : []
  const split = splitCheck(
    experiment.arms.map((arm, i) => ({
      label: arm.label === null ? arm.releaseId : `v${arm.label}`,
      weight: arm.weight,
      downloads: arms[i]?.counts.downloads ?? 0,
      enabled: arm.enabled,
      paused: arm.paused,
    })),
    experiment.state === 'ended',
  )
  return { ...data, verdicts, split }
}
