// The ramp check (guarded-rollouts.md, sections 3, 4 and 6): what each current ramp does at a run. `RAMPS_SQL` reads the
// ramps with everything a decision needs, `evaluateRamps` decides (pure: no queries, no clock but `now`), `rampFindings`
// turns holds and stalls into inbox findings, and `rampStatements` writes the changes, each conditional on the `op` the
// run read. This file is console-only: the device Worker must never import it.
import {
  RAMP_GATES,
  RAMP_WAITING_HOURS,
  placeRamp,
  rampCap,
  rampRegression,
  rampSentence,
  type PlannedRamp,
  type Platform,
  type Ramp,
  type RampDetail,
  type RampEndReason,
  type RampGate,
  type RampGates,
  type RampReason,
} from 'torq-protocol'
import { APPLIED_ROWS, BASE_APPLIED, BASE_FAILED, FAILED_ROWS, STOP_ROWS, UNPAUSE_ROWS, baselineBinds } from '../ramps'
import { AUDIT_INSERT, pauseStatements, raiseStatements, type Sql } from '../releases'
import { SUMMARY_DAYS, windowStart } from '../stats'
import { rateOf, readyToRaise, type Finding } from './evaluate'

/**
 * One row of `RAMPS_SQL`: a current ramp's columns, its release, the step's two sums, the comparison release and its
 * counts, and the audit rows the rules look for.
 */
export interface RampReadRow {
  release_id: string
  app_id: string
  platform: Platform
  channel: string
  framework_id: string
  /** The plan's steps, as the JSON the table stores. */
  steps: string
  step: number
  dwell_minutes: number
  threshold: number
  min_sample: number
  reference_devices: number
  state: 'active' | 'held'
  step_started_at: string
  step_from: number
  base_applied: number
  base_failed: number
  reason: string | null
  detail: string | null
  checked_at: string | null
  op: string
  created_by: string
  created_at: string
  /** The release. */
  seq: number
  label: number | null
  enabled: number
  paused: number
  rollout_percent: number
  release_created_at: string
  experiment_id: string | null
  arm_running: number
  /** 1 when a newer enabled, unpaused release on the framework id is at 100% (rule 2). */
  superseded: number
  /** The release's `applied` and `failed` (without `incompatible`) over its life, clamped as the baselines are. */
  total_applied: number
  total_failed: number
  /** The comparison release (R21) and its 14-day counts; null and zeros with none. */
  comparison_id: string | null
  comparison_label: number | null
  comparison_applied: number
  comparison_failed: number
  /** The newest stop row since the step started (rule 1), and for a held ramp the newest unpause row (rule 3). */
  stopped_by: string | null
  stopped_at: string | null
  unpaused_by: string | null
}

export type RampChangeType = 'advance' | 'done' | 'hold' | 'move' | 'end' | 'wait' | 'refresh'

/** What the ramp check does to one ramp. `op` is the new random value its write gives the row. */
export interface RampChange {
  type: RampChangeType
  ramp: RampReadRow
  op: string
  /** The step an advance, a done or a move leaves the ramp on (from 0). */
  toStep?: number
  /** The percent an advance or a done by raise sets on the release; absent when the release keeps its percent. */
  toPercent?: number
  reason: RampReason | null
  endReason: RampEndReason | null
  /** The person whose stop or unpause ended the ramp, as the audit row names them. */
  endedBy?: string
  detail: RampDetail
}

const stepsOf = (row: Pick<RampReadRow, 'steps'>): number[] => JSON.parse(row.steps) as number[]

/** One of `previousRelease`'s two lookups (`PREVIOUS_SQL`) as a correlated subquery on the ramp's release `r`. */
const COMPARISON_SQL = (column: 'id' | 'seq', paused: 0 | 1) => `(SELECT c.${column} FROM releases c
    WHERE c.app_id = r.app_id AND c.platform = r.platform AND c.channel = r.channel AND c.framework_id = r.framework_id
      AND c.enabled = 1 AND c.paused = ${paused} AND c.seq < r.seq
      AND (c.experiment_id IS NULL OR c.experiment_id IS NOT r.experiment_id)
    ORDER BY c.seq DESC LIMIT 1)`

/**
 * Section 3's read: every current ramp (through `ramps_current`) with its release, whether a newer release at 100% has
 * overtaken it, the two step sums, its comparison release and that release's 14-day counts, the newest stop row since
 * the step started and for a held ramp the newest unpause row.
 *
 * - The step sums are `ramps.ts`'s baseline sums (`APPLIED_ROWS`, `FAILED_ROWS`) over the same days: from the day
 *   before the release was created to the day after the run, so a forged row dated 1999 or 2099 adds nothing.
 * - The comparison release is `previousRelease`'s rule (`src/releases.ts`) with its two lookups as correlated
 *   subqueries on `releases_target_v2`: the newest unpaused and the newest paused enabled release below this one,
 *   skipping an arm of the same experiment, then the higher of the two. Its counts are the `regression` check's:
 *   `applied` as `countsOf` counts it and `failed` without `incompatible`.
 *
 * Binds, in the order the text has them: `rampsBinds`.
 */
export const RAMPS_SQL = `SELECT x.*, c.label AS comparison_label,
    (SELECT COALESCE(SUM(count), 0) FROM stats
       WHERE release_id = x.comparison_id AND event = 'applied' AND day >= ? AND day <= ?) AS comparison_applied,
    (SELECT COALESCE(SUM(count), 0) FROM stats
       WHERE release_id = x.comparison_id AND ${FAILED_ROWS} AND day >= ? AND day <= ?) AS comparison_failed
  FROM (
    SELECT y.*, CASE WHEN y.unpaused_seq IS NULL THEN y.paused_id
                     WHEN y.paused_seq IS NULL THEN y.unpaused_id
                     WHEN y.unpaused_seq > y.paused_seq THEN y.unpaused_id ELSE y.paused_id END AS comparison_id
    FROM (
      SELECT p.*, r.seq, r.label, r.enabled, r.paused, r.rollout_percent, r.created_at AS release_created_at,
        r.experiment_id, COALESCE(e.state = 'running', 0) AS arm_running,
        EXISTS (SELECT 1 FROM releases n
          WHERE n.app_id = r.app_id AND n.platform = r.platform AND n.channel = r.channel
            AND n.framework_id = r.framework_id AND n.enabled = 1 AND n.paused = 0 AND n.seq > r.seq
            AND n.rollout_percent = 100) AS superseded,
        (SELECT COALESCE(SUM(count), 0) FROM stats WHERE release_id = p.release_id AND ${APPLIED_ROWS}
          AND day >= date(r.created_at, '-1 day') AND day <= ?) AS total_applied,
        (SELECT COALESCE(SUM(count), 0) FROM stats WHERE release_id = p.release_id AND ${FAILED_ROWS}
          AND day >= date(r.created_at, '-1 day') AND day <= ?) AS total_failed,
        (SELECT a.actor FROM audit a WHERE a.target = p.release_id AND a.at >= p.step_started_at AND ${STOP_ROWS}
          ORDER BY a.id DESC LIMIT 1) AS stopped_by,
        (SELECT a.at FROM audit a WHERE a.target = p.release_id AND a.at >= p.step_started_at AND ${STOP_ROWS}
          ORDER BY a.id DESC LIMIT 1) AS stopped_at,
        (SELECT a.actor FROM audit a WHERE a.target = p.release_id AND p.state = 'held' AND ${UNPAUSE_ROWS}
          ORDER BY a.id DESC LIMIT 1) AS unpaused_by,
        ${COMPARISON_SQL('id', 0)} AS unpaused_id, ${COMPARISON_SQL('seq', 0)} AS unpaused_seq,
        ${COMPARISON_SQL('id', 1)} AS paused_id, ${COMPARISON_SQL('seq', 1)} AS paused_seq
      FROM ramps p JOIN releases r ON r.id = p.release_id LEFT JOIN experiments e ON e.id = r.experiment_id
      WHERE p.state IN ('active', 'held')
    ) y
  ) x LEFT JOIN releases c ON c.id = x.comparison_id`

const DAY_MS = 86_400_000

/** The binds of `RAMPS_SQL`: the comparison's 14 days (as `STATS_SQL` reads them) and the day after the run. */
export function rampsBinds(now: Date): unknown[] {
  const from = windowStart(now, SUMMARY_DAYS)
  const to = new Date(now.getTime() + DAY_MS).toISOString().slice(0, 10)
  return [from, to, from, to, to, to]
}

// ---- The decision -------------------------------------------------------------------------------------------------

/**
 * Section 3's rules for every current ramp, oldest release first. The first rule that applies decides:
 *
 * 1. the release is stopped, or has a stop row since the step started: `end` (`stopped`);
 * 2. a newer release at 100% has overtaken it: `end` (`superseded`);
 * 3. the ramp is held: `end` (`cancelled`) if a person unpaused the release, else `refresh`;
 * 4. a person raised the release past the current step: `move` to the step it stands on, or `done` at the last;
 * 5. the release is paused: `wait`;
 * 6. a gate fails: `hold` for the failure cap and the failure rate, `wait` for the rest;
 * 7. every gate passes: `advance`, or `done` when the next step is the last.
 *
 * Rule 4 acts only when the release stands on a higher step than the ramp: a release raised to 60% on a ramp at its 50%
 * step is still on that step, and moving it to the same step again would restart its dwell at every run.
 *
 * Each change carries the numbers of every gate, not only the first that failed. `op` is left to the caller, which
 * draws one for each change.
 */
export function evaluateRamps({ ramps, now }: { ramps: readonly RampReadRow[]; now: Date }): Omit<RampChange, 'op'>[] {
  return [...ramps].sort((a, b) => a.seq - b.seq).map((ramp) => evaluateRamp(ramp, now))
}

function evaluateRamp(ramp: RampReadRow, now: Date): Omit<RampChange, 'op'> {
  const steps = stepsOf(ramp)
  const percent = steps[ramp.step] as number
  const applied = Math.max(0, ramp.total_applied - ramp.base_applied)
  const failed = Math.max(0, ramp.total_failed - ramp.base_failed)
  const n = applied + failed
  const elapsedMinutes = (now.getTime() - Date.parse(ramp.step_started_at)) / 60_000
  const capInput = {
    referenceDevices: ramp.reference_devices,
    fromPercent: ramp.step_from,
    percent,
    threshold: ramp.threshold,
  }
  const capNow = rampCap({ ...capInput, elapsedMinutes })
  const capAtDwell = rampCap({ ...capInput, elapsedMinutes: ramp.dwell_minutes })
  const rate = rateOf({ downloaded: 0, applied, failed, n })
  const regression = rampRegression(
    { f: failed, n },
    ramp.comparison_id === null
      ? null
      : { f: ramp.comparison_failed, n: ramp.comparison_applied + ramp.comparison_failed },
    ramp.min_sample,
  )

  const gates: RampGates = {
    failure_cap: failed >= capNow ? 'failed' : 'passed',
    failure_rate: rate !== null && n >= ramp.min_sample && rate.lower > ramp.threshold ? 'failed' : 'passed',
    regression: regression.waits ? 'waiting' : 'passed',
    dwell: elapsedMinutes >= ramp.dwell_minutes ? 'passed' : 'waiting',
    sample: n >= ramp.min_sample ? 'passed' : 'waiting',
    // The sample is the launches gate's to judge; this one asks only whether the failures seen so far are under the line.
    rate_high: rate === null || readyToRaise(rate, 0, ramp.threshold) ? 'passed' : 'waiting',
  }
  const detail: RampDetail = {
    n,
    applied,
    failed,
    rate: rate?.rate ?? null,
    lower: rate?.lower ?? null,
    upper: rate?.upper ?? null,
    threshold: ramp.threshold,
    minSample: ramp.min_sample,
    elapsedMinutes,
    dwellMinutes: ramp.dwell_minutes,
    capNow,
    capAtDwell,
    comparison:
      ramp.comparison_id === null || regression.result === null
        ? null
        : {
            releaseId: ramp.comparison_id,
            label: ramp.comparison_label,
            n: ramp.comparison_applied + ramp.comparison_failed,
            failed: ramp.comparison_failed,
            verdict: regression.result.verdict,
            points: regression.result.points,
          },
    gates,
  }
  const decide = (type: RampChangeType, rest: Partial<Omit<RampChange, 'op'>> = {}): Omit<RampChange, 'op'> => ({
    type,
    ramp,
    reason: null,
    endReason: null,
    detail,
    ...rest,
  })

  // 1 and 2: a stopped or overtaken release has nothing left to ramp, held or not.
  if (ramp.enabled === 0 || ramp.stopped_at !== null) {
    return decide('end', { endReason: 'stopped', ...(ramp.stopped_by === null ? {} : { endedBy: ramp.stopped_by }) })
  }
  if (ramp.superseded === 1) return decide('end', { endReason: 'superseded' })

  // 3: a held ramp moves only when a person resumes it; unpausing the release by hand ends it (R7).
  if (ramp.state === 'held') {
    if (ramp.paused === 0) {
      return decide('end', {
        endReason: 'cancelled',
        ...(ramp.unpaused_by === null ? {} : { endedBy: ramp.unpaused_by }),
      })
    }
    return decide('refresh', { reason: ramp.reason as RampReason | null })
  }

  // 4: a raise by hand to another step.
  const last = steps.length - 1
  if (ramp.rollout_percent >= (steps[last] as number)) return decide('done', { toStep: last })
  const placed = placeRamp({ steps, percent: ramp.rollout_percent })
  if (placed.step > ramp.step) return decide('move', { toStep: placed.step, reason: 'moved' })

  // 5: a paused release is already not spreading.
  if (ramp.paused === 1) return decide('wait', { reason: 'paused' })

  // 6: the first gate that fails, in the canonical order.
  const failing = RAMP_GATES.find((gate: RampGate) => gates[gate] !== 'passed')
  if (failing !== undefined) {
    return decide(gates[failing] === 'failed' ? 'hold' : 'wait', { reason: failing })
  }

  // 7: every gate passes.
  const toStep = ramp.step + 1
  const toPercent = steps[toStep] as number
  return decide(toStep === last ? 'done' : 'advance', { toStep, toPercent, reason: 'new' })
}

// ---- Findings -----------------------------------------------------------------------------------------------------

/** The ramp as the sentence reads it. */
function viewOf(change: RampChange, state: Ramp['state'], reason: RampReason | null): Ramp {
  const { ramp, detail } = change
  return {
    releaseId: ramp.release_id,
    appId: ramp.app_id,
    platform: ramp.platform,
    channel: ramp.channel,
    frameworkId: ramp.framework_id,
    steps: stepsOf(ramp),
    step: ramp.step,
    dwellMinutes: ramp.dwell_minutes,
    threshold: ramp.threshold,
    minSample: ramp.min_sample,
    referenceDevices: ramp.reference_devices,
    state,
    stepStartedAt: ramp.step_started_at,
    stepFrom: ramp.step_from,
    reason,
    detail,
    checkedAt: null,
    endReason: null,
    createdBy: ramp.created_by,
    createdAt: ramp.created_at,
    endedBy: null,
    endedAt: null,
  }
}

/** The numbers an item keeps: section 6's list, with the sentence the notification quotes. */
function itemDetail(change: RampChange, state: Ramp['state'], reason: RampReason | null): Record<string, unknown> {
  const { ramp, detail } = change
  const steps = stepsOf(ramp)
  return {
    reason,
    step: ramp.step + 1,
    of: steps.length,
    percent: steps[ramp.step],
    launches: detail.n,
    failed: detail.failed,
    rate: detail.rate,
    lower: detail.lower,
    upper: detail.upper,
    threshold: detail.threshold,
    cap: detail.capNow,
    comparison: detail.comparison,
    sentence: rampSentence(viewOf(change, state, reason), { release: ramp.label }),
  }
}

/**
 * The inbox findings of the ramp check (section 6): `ramp_held` for every hold and every refresh of a held ramp, and
 * `ramp_waiting` for an active ramp still on its step `RAMP_WAITING_HOURS` after its dwell ended. Each is true only
 * while the ramp row has the `op` this run's own statement writes and the state it writes, so a person who cancelled,
 * resumed or edited the ramp between the read and the write leaves no item and no message.
 */
export function rampFindings(changes: readonly RampChange[]): Finding[] {
  const findings: Finding[] = []
  for (const change of changes) {
    const { ramp, detail } = change
    const steps = stepsOf(ramp)
    const where = {
      appId: ramp.app_id,
      platform: ramp.platform,
      channel: ramp.channel,
      releaseId: ramp.release_id,
      pausable: false,
    }
    const when = (state: 'active' | 'held') => ({
      sql: 'EXISTS (SELECT 1 FROM ramps WHERE release_id = ? AND op = ? AND state = ?)',
      binds: [ramp.release_id, change.op, state],
    })
    if (change.type === 'hold' || change.type === 'refresh') {
      findings.push({
        ...where,
        kind: 'ramp_held',
        severity: 'alert',
        fingerprint: `ramp_held:${ramp.release_id}`,
        title: `Ramp held at ${steps[ramp.step]}% (step ${ramp.step + 1} of ${steps.length})`,
        detail: itemDetail(change, 'held', change.reason),
        when: when('held'),
      })
    } else if (change.type === 'wait' && detail.elapsedMinutes >= detail.dwellMinutes + RAMP_WAITING_HOURS * 60) {
      findings.push({
        ...where,
        kind: 'ramp_waiting',
        severity: 'reminder',
        fingerprint: `ramp_waiting:${ramp.release_id}`,
        title: `Ramp waiting at ${steps[ramp.step]}% for a day past its dwell`,
        detail: itemDetail(change, 'active', change.reason),
        when: when('active'),
      })
    }
  }
  return findings
}

// ---- Writes -------------------------------------------------------------------------------------------------------

/**
 * The statements for the run's ramp changes, in the order of the changes. Every one is conditional on the `op` the run
 * read, so a person who acted since, or a second apply of the same batch, writes nothing, audit rows included.
 *
 * - advance and done: the release's raise by `guard` first, on the manual raise's conditions plus enabled, not paused
 *   and no stop row since the step started; then the ramp's next step with fresh baselines, only if the release is now
 *   at or above it, so a pause or stop that won the race blocks both. A last step ends the ramp `done`, with a row;
 * - hold: the release's pause by `guard` (it writes nothing if auto-pause already paused it), then the `ramp.held` row
 *   and the held state, which do not depend on the pause;
 * - move and end: the ramp's update and its audit row; wait and refresh: the update alone.
 */
export function rampStatements(db: D1Database, changes: readonly RampChange[], now: Date): D1PreparedStatement[] {
  const at = now.toISOString()
  const statements: D1PreparedStatement[] = []
  for (const change of changes) {
    const { ramp, detail } = change
    const steps = stepsOf(ramp)
    const percent = steps[ramp.step] as number
    /** The ramp row as the run read it: its `op` and a state (`current` is either of the two current ones). */
    const read = (state: 'active' | 'held' | 'current', extra?: Sql): Sql => ({
      sql: `release_id = ? AND op = ? AND state ${state === 'current' ? "IN ('active', 'held')" : '= ?'}${extra ? ` AND ${extra.sql}` : ''}`,
      binds: [ramp.release_id, ramp.op, ...(state === 'current' ? [] : [state]), ...(extra?.binds ?? [])],
    })
    /** The audit row, when there is one, then the update: they share one `WHERE`, so a row is written only with its change. */
    const write = (action: string | null, auditDetail: unknown, set: Sql, where: Sql) => {
      if (action !== null) {
        statements.push(
          db
            .prepare(`${AUDIT_INSERT} SELECT ?, 'guard', ?, release_id, json(?) FROM ramps WHERE ${where.sql}`)
            .bind(at, action, JSON.stringify(auditDetail), ...where.binds),
        )
      }
      statements.push(db.prepare(`UPDATE ramps SET ${set.sql} WHERE ${where.sql}`).bind(...set.binds, ...where.binds))
    }
    const numbers = JSON.stringify(detail)
    /** A step that starts now: the clock, the baselines (summed inside this write) and the percent it counts from. */
    const restart = (step: number, from: number, reason: 'new' | 'moved'): Sql => ({
      sql: `step = ?, step_started_at = ?, step_from = ?, base_applied = ${BASE_APPLIED}, base_failed = ${BASE_FAILED},
        reason = '${reason}', detail = NULL, checked_at = ${reason === 'new' ? 'NULL' : '?'}, op = ?`,
      binds: [
        step,
        at,
        from,
        ...baselineBinds({ id: ramp.release_id, created_at: ramp.release_created_at }, at),
        ...(reason === 'new' ? [] : [at]),
        change.op,
      ],
    })
    const finish = (step: number): Sql => ({
      sql: `state = 'done', step = ?, end_reason = 'done', ended_by = 'guard', ended_at = ?, reason = NULL, detail = NULL,
        checked_at = ?, op = ?`,
      binds: [step, at, at, change.op],
    })
    const releaseAtLeast = (to: number): Sql => ({
      sql: '(SELECT rollout_percent FROM releases WHERE id = ?) >= ?',
      binds: [ramp.release_id, to],
    })

    switch (change.type) {
      case 'advance':
      case 'done': {
        const toStep = change.toStep as number
        const to = change.toPercent
        if (to !== undefined) {
          const active = read('active')
          statements.push(
            ...raiseStatements(
              db,
              'guard',
              at,
              ramp.release_id,
              to,
              {
                sql: `enabled = 1 AND paused = 0 AND EXISTS (SELECT 1 FROM ramps WHERE ${active.sql})
                  AND NOT EXISTS (SELECT 1 FROM audit WHERE target = releases.id AND at >= ? AND ${STOP_ROWS})`,
                binds: [...active.binds, ramp.step_started_at],
              },
              { step: toStep + 1, of: steps.length },
            ),
          )
        }
        if (change.type === 'advance') {
          write(null, null, restart(toStep, ramp.rollout_percent, 'new'), read('active', releaseAtLeast(to as number)))
        } else {
          write(
            'ramp.done',
            { percent: to ?? steps[steps.length - 1] },
            finish(toStep),
            read('active', to === undefined ? undefined : releaseAtLeast(to)),
          )
        }
        break
      }
      case 'hold': {
        const active = read('active')
        statements.push(
          ...pauseStatements(db, 'guard', at, ramp.release_id, {
            sql: `EXISTS (SELECT 1 FROM ramps WHERE ${active.sql})`,
            binds: active.binds,
          }),
        )
        write(
          'ramp.held',
          {
            reason: change.reason,
            step: ramp.step + 1,
            percent,
            n: detail.n,
            failed: detail.failed,
            lower: detail.lower,
            threshold: detail.threshold,
            cap: detail.capNow,
          },
          {
            sql: "state = 'held', reason = ?, detail = ?, checked_at = ?, op = ?",
            binds: [change.reason, numbers, at, change.op],
          },
          active,
        )
        break
      }
      case 'move': {
        const toStep = change.toStep as number
        // The step counts from the step the ramp was on, the percent before the raise by hand, even when that raise
        // skipped a step: the devices it added are all on the new step.
        write(
          'ramp.moved',
          { fromStep: ramp.step + 1, toStep: toStep + 1, percent: steps[toStep] },
          restart(toStep, percent, 'moved'),
          read('active'),
        )
        break
      }
      case 'end': {
        write(
          'ramp.ended',
          {
            cause: change.endReason,
            step: ramp.step + 1,
            percent,
            ...(change.endedBy === undefined ? {} : { by: change.endedBy }),
          },
          {
            sql: "state = 'ended', end_reason = ?, ended_by = ?, ended_at = ?, reason = NULL, op = ?",
            binds: [change.endReason, change.endedBy ?? null, at, change.op],
          },
          read('current'),
        )
        break
      }
      case 'wait':
        write(
          null,
          null,
          { sql: 'reason = ?, detail = ?, checked_at = ?, op = ?', binds: [change.reason, numbers, at, change.op] },
          read('active'),
        )
        break
      case 'refresh':
        write(null, null, { sql: 'detail = ?, checked_at = ?, op = ?', binds: [numbers, at, change.op] }, read('held'))
        break
    }
  }
  return statements
}

/** The change as the dry run lists it. */
export function plannedRamp(change: RampChange): PlannedRamp {
  const { ramp } = change
  return {
    appId: ramp.app_id,
    releaseId: ramp.release_id,
    label: ramp.label,
    platform: ramp.platform,
    channel: ramp.channel,
    change: change.type,
    fromPercent: ramp.rollout_percent,
    toPercent: change.toPercent ?? null,
    reason: change.reason,
    endReason: change.endReason,
  }
}
