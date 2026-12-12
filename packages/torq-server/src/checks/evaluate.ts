// What the five checks decide, as pure functions of the rows a run has read: no queries, no clock but `now`. The run
// (`run.ts`) reads the rows and the lifecycle (`lifecycle.ts`) turns the findings into item changes.
import {
  compareReleases,
  wilson,
  type CheckKind,
  type CheckSetting,
  type ItemSeverity,
  type NewErrorGroupDetail,
  type Platform,
} from 'torq-protocol'
import { pickPrevious, type Positioned } from '../releases'

/** The columns of an enabled release that the checks use. */
export interface LiveRelease extends Positioned {
  id: string
  platform: Platform
  rollout_percent: number
  paused: number
  created_at: string
  updated_at: string | null
  /** 1 while the release is an arm of a running experiment: its rollout is the experiment's, so no reminder. */
  arm_running?: number
  /** 1 while the release has a current ramp: the ramp raises it, so no `rollout_waiting` reminder (R15). */
  ramped?: number
}

/** One row of the grouped stats read: a release's total for an event and reason over the window. */
export interface StatRow {
  release_id: string
  /** The release's `seq`: the read returns the newest release first. */
  seq: number
  event: string
  reason: string
  total: number
}

export interface Counts {
  downloaded: number
  applied: number
  /** Failed events, not counting `incompatible`: the failure rate's numerator. */
  failed: number
  /** `applied + failed`: the failure rate's denominator, and the sample the checks size. */
  n: number
}

/** The window's counts for each release id. A release with no rows has no entry: read it as zeros. */
export function countsOf(rows: readonly StatRow[]): Map<string, Counts> {
  const counts = new Map<string, Counts>()
  for (const row of rows) {
    const entry = counts.get(row.release_id) ?? { downloaded: 0, applied: 0, failed: 0, n: 0 }
    if (row.event === 'downloaded') entry.downloaded += row.total
    else if (row.event === 'applied') entry.applied += row.total
    else if (row.event === 'failed' && row.reason !== 'incompatible') entry.failed += row.total
    counts.set(row.release_id, entry)
  }
  for (const entry of counts.values()) entry.n = entry.applied + entry.failed
  return counts
}

const ZERO: Counts = { downloaded: 0, applied: 0, failed: 0, n: 0 }

export interface Rate {
  failed: number
  n: number
  rate: number
  lower: number
  upper: number
}

/** The failure rate with its 95% Wilson interval; null with no sample. */
export function rateOf(counts: Counts): Rate | null {
  const interval = wilson(counts.failed, counts.n)
  if (!interval) return null
  return { failed: counts.failed, n: counts.n, rate: counts.failed / counts.n, ...interval }
}

/**
 * "Healthy enough to raise": a sample of at least `minSample` launches whose failure rate is under the threshold. The
 * `rollout_waiting` reminder and the ramp's point-rate gate both ask it.
 */
export function readyToRaise(rate: Rate | null, minSample: number, threshold: number): boolean {
  return rate !== null && rate.n >= minSample && rate.rate < threshold
}

/** A check result: the condition is true for this fingerprint. The lifecycle decides what that does to its item. */
export interface Finding {
  /** The five checks, and the two kinds the ramp check writes (guarded-rollouts.md, section 6). */
  kind: CheckKind | 'ramp_held' | 'ramp_waiting'
  severity: ItemSeverity
  /** `<kind>:<release id>`, or `server_outdated:*`. */
  fingerprint: string
  appId: string
  platform: Platform | null
  channel: string | null
  releaseId: string | null
  title: string
  /** The numbers from this run. */
  detail: Record<string, unknown>
  /** An enabled, unpaused release: the failure-rate check may pause it. */
  pausable: boolean
  /**
   * A condition on the database the finding's item writes also need (open, reopen, wake and touch). A ramp finding
   * names the ramp row's `op` and state, so a hold that did not happen opens no item.
   */
  when?: { sql: string; binds: unknown[] }
}

export interface EvaluateInput {
  /** The enabled releases, newest first, as many as the run's cap allows. */
  live: readonly LiveRelease[]
  counts: ReadonlyMap<string, Counts>
  settings: ReadonlyMap<CheckKind, CheckSetting>
  now: Date
  /** More releases are enabled than `live` holds. */
  truncated: boolean
}

export interface Evaluation {
  findings: Finding[]
  /** Releases whose previous release may lie outside the live set, so the regression check could not look at them. */
  regressionSkipped: number
}

const HOUR_MS = 3_600_000

function hoursSince(iso: string, now: Date): number {
  return (now.getTime() - Date.parse(iso)) / HOUR_MS
}

function percent(fraction: number): string {
  return `${Math.round(fraction * 1000) / 10}%`
}

function hours(value: number): string {
  return `${Math.round(value * 10) / 10} hours`
}

/** The server_outdated finding: one item for the whole deployment. */
export function outdatedFinding(deviceSchema: number | null, consoleSchema: number): Finding {
  return {
    kind: 'server_outdated',
    severity: 'alert',
    fingerprint: 'server_outdated:*',
    appId: '*',
    platform: null,
    channel: null,
    releaseId: null,
    title: 'The device Worker is out of date',
    detail: { deviceSchema, consoleSchema },
    pausable: false,
  }
}

/** Why the server cannot sign answers for an app's binaries (protocol-v2.md, "The `server_keys` check"). */
export type ServerKeysReason = 'no_statement' | 'key_missing'

/** The server_keys finding: one item per app whose binaries with signed answers would ignore every answer. */
export function serverKeysFinding(appId: string, reason: ServerKeysReason): Finding {
  return {
    kind: 'server_keys',
    severity: 'alert',
    fingerprint: `server_keys:${appId}`,
    appId,
    platform: null,
    channel: null,
    releaseId: null,
    title: 'The server cannot sign launch answers for this app',
    detail: { reason },
    pausable: false,
  }
}

/**
 * `failure_rate`, `regression`, `no_healthy_launches` and `rollout_waiting` over the live set (`server_outdated` and `server_keys` need
 * the device Worker, so `run.ts` adds them). A disabled kind finds nothing.
 *
 * The `regression` check's baseline comes from `pickPrevious` on the live set, with no query of its own. A release whose
 * previous release is not in the set is not checked for regression, and when the set was cut short that is counted in
 * `regressionSkipped`: with no way to tell a first release from one whose baseline was cut off, it counts them all.
 */
export function evaluate({ live, counts, settings, now, truncated }: EvaluateInput): Evaluation {
  const on = (kind: CheckKind) => settings.get(kind)?.enabled === true
  const setting = (kind: CheckKind) => settings.get(kind) as CheckSetting
  const findings: Finding[] = []
  let regressionSkipped = 0

  const failureRate = setting('failure_rate')
  const regression = setting('regression')
  const unhealthy = setting('no_healthy_launches')
  const waiting = setting('rollout_waiting')

  // Oldest first, so the items a run opens are numbered in the order their releases were published.
  for (const release of [...live].reverse()) {
    const mine = counts.get(release.id) ?? ZERO
    const rate = rateOf(mine)
    const where = {
      appId: release.app_id,
      platform: release.platform,
      channel: release.channel,
      releaseId: release.id,
    }
    const isLive = release.paused === 0
    const since = release.updated_at ?? release.created_at

    if (
      on('failure_rate') &&
      rate &&
      rate.n >= (failureRate.minSample as number) &&
      rate.lower > (failureRate.threshold as number)
    ) {
      findings.push({
        ...where,
        kind: 'failure_rate',
        severity: 'alert',
        fingerprint: `failure_rate:${release.id}`,
        title: `Failure rate is above ${percent(failureRate.threshold as number)}`,
        detail: { ...rate, threshold: failureRate.threshold, minSample: failureRate.minSample },
        pausable: isLive,
      })
    }

    if (on('regression')) {
      const previous = pickPrevious(release, live)
      if (!previous) {
        if (truncated) regressionSkipped += 1
      } else {
        const before = rateOf(counts.get(previous.id) ?? ZERO)
        const min = regression.minSample as number
        const prior = counts.get(previous.id) ?? ZERO
        const { verdict } = compareReleases({ f: mine.failed, n: mine.n }, { f: prior.failed, n: prior.n }, min)
        if (rate && before && verdict === 'higher') {
          findings.push({
            ...where,
            kind: 'regression',
            severity: 'alert',
            fingerprint: `regression:${release.id}`,
            title: 'Failing more often than the previous release',
            detail: { ...rate, previousId: previous.id, previous: before, minSample: min },
            pausable: false,
          })
        }
      }
    }

    if (on('no_healthy_launches') && isLive) {
      const age = hoursSince(since, now)
      if (
        age >= (unhealthy.threshold as number) &&
        mine.downloaded >= (unhealthy.minSample as number) &&
        mine.applied === 0
      ) {
        findings.push({
          ...where,
          kind: 'no_healthy_launches',
          severity: 'alert',
          fingerprint: `no_healthy_launches:${release.id}`,
          title: `No healthy launches after ${hours(unhealthy.threshold as number)} live`,
          detail: {
            downloaded: mine.downloaded,
            applied: 0,
            hoursLive: age,
            since,
            thresholdHours: unhealthy.threshold,
          },
          pausable: false,
        })
      }
    }

    if (
      on('rollout_waiting') &&
      isLive &&
      release.rollout_percent < 100 &&
      release.arm_running !== 1 &&
      release.ramped !== 1
    ) {
      const age = hoursSince(since, now)
      if (
        age > (waiting.threshold as number) &&
        rate &&
        readyToRaise(rate, waiting.minSample as number, failureRate.threshold as number)
      ) {
        findings.push({
          ...where,
          kind: 'rollout_waiting',
          severity: 'reminder',
          fingerprint: `rollout_waiting:${release.id}`,
          title: `Rollout at ${release.rollout_percent}% for over ${hours(waiting.threshold as number)}`,
          detail: {
            rolloutPercent: release.rollout_percent,
            hoursWaiting: age,
            since,
            thresholdHours: waiting.threshold,
            ...rate,
          },
          pausable: false,
        })
      }
    }
  }
  return { findings, regressionSkipped }
}

/** The columns of an `error_groups` row that the `new_error_group` check reads. */
export interface GroupRead {
  release_id: string
  /** The first 3 frames: `3217.3301.40`. */
  key: string
  top: number
  reports: number
  failed: number
  err: number
}

/** A release the run evaluates, its `applied` count over the window, and the new groups read for it. */
export interface GroupedRelease {
  release: LiveRelease
  applied: number
  groups: readonly GroupRead[]
}

/** The most groups an item's detail holds. */
const DETAIL_GROUPS = 3

/**
 * The `new_error_group` check (error-reports.md, E18): one `report` finding per release that has at least `minSample`
 * `applied` events and a group whose `reports - err` reaches the threshold. The detail holds the 3 largest such groups.
 * It never pauses: the finding is not `pausable`, and only `failure_rate` pauses. A disabled kind finds nothing.
 */
export function newGroupFindings(
  releases: readonly GroupedRelease[],
  settings: ReadonlyMap<CheckKind, CheckSetting>,
): Finding[] {
  const setting = settings.get('new_error_group')
  if (setting?.enabled !== true) return []
  const threshold = setting.threshold as number
  const minSample = setting.minSample as number
  const findings: Finding[] = []
  // Oldest first, as `evaluate` does, so a run numbers its items in the order the releases were published.
  for (const { release, applied, groups } of [...releases].reverse()) {
    if (applied < minSample) continue
    const found = groups
      .filter((group) => group.reports - group.err >= threshold)
      .sort((a, b) => b.reports - b.err - (a.reports - a.err))
    const top = found[0]
    if (!top) continue
    const detail: NewErrorGroupDetail = {
      groups: found.slice(0, DETAIL_GROUPS).map((group) => ({
        key: group.key.split('.').map(Number),
        top: group.top,
        reports: group.reports,
        failed: group.failed,
      })),
      applied,
      threshold,
      minSample,
    }
    findings.push({
      appId: release.app_id,
      platform: release.platform,
      channel: release.channel,
      releaseId: release.id,
      kind: 'new_error_group',
      severity: 'report',
      fingerprint: `new_error_group:${release.id}`,
      title: `New error group with ${top.reports} reports`,
      detail: { ...detail },
      pausable: false,
    })
  }
  return findings
}
