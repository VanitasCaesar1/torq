// Ramps on the console Worker (guarded-rollouts.md, sections 1, 2 and 5): reads, and the start, edit, cancel and resume
// that people make. Every write is one batch that names the `op` it read, so a person and the ramp check can't both
// land. This file is console-only: the device Worker must never import it, or its size budget goes.
import {
  RAMP_LIMITS,
  activeOnDay,
  formatDwell,
  isRecord,
  latestCompleteDay,
  parseDwell,
  parseSteps,
  placeRamp,
  rampCap,
  rampForecast,
  type PutRampRequest,
  type Ramp,
  type RampWarning,
  type RampsResponse,
} from 'torq-protocol'
import { SETTINGS_SQL, effectiveSettings, settingsByKind, type SettingsRow } from './checks/settings'
import { RAMP_JSON_SQL } from './dash-reads'
import { resolveItemStatements } from './dash-items'
import { randomToken } from './encoding'
import { HttpError, badRequest } from './http'
import { AUDIT_INSERT, raiseStatements, releaseById, runningArmOf, type ReleaseRow } from './releases'
import { activeTotals, channelRows, type Channel } from './stats'

const DAY_MS = 86_400_000
/** The checks' own defaults for a deployment that never opened Settings → Checks. */
const DEFAULT_THRESHOLD = 0.05
const DEFAULT_MIN_SAMPLE = 50

/** A `ramps` row as the table stores it. */
export interface RampDbRow {
  release_id: string
  app_id: string
  platform: 'ios' | 'android'
  channel: string
  framework_id: string
  steps: string
  step: number
  dwell_minutes: number
  threshold: number
  min_sample: number
  reference_devices: number
  state: 'active' | 'held' | 'done' | 'ended'
  step_started_at: string
  step_from: number
  base_applied: number
  base_failed: number
  reason: string | null
  detail: string | null
  checked_at: string | null
  end_reason: string | null
  op: string
  created_by: string
  created_at: string
  ended_by: string | null
  ended_at: string | null
}

const stepsOf = (row: Pick<RampDbRow, 'steps'>): number[] => JSON.parse(row.steps) as number[]
const isCurrent = (row: Pick<RampDbRow, 'state'>): boolean => row.state === 'active' || row.state === 'held'
const label = (n: number | null): string => (n === null ? 'another release' : `v${n}`)

/** The answer's `Ramp`, from the one JSON object `RAMP_JSON_SQL` builds. */
export const toRamp = (json: string): Ramp => JSON.parse(json) as Ramp

// ---- Reads --------------------------------------------------------------------------------------------------------

const MAX_LISTED = 100

/**
 * `GET /v1/dash/ramps`: the channel's current ramps (through `ramps_current`; one framework id's when given), and the
 * ramps of the listed releases (by primary key).
 */
export async function rampsRead(
  db: D1Database,
  channel: Channel,
  frameworkId: string | null,
  releaseIds: string[],
): Promise<RampsResponse> {
  if (releaseIds.length > MAX_LISTED) throw badRequest(`releases lists at most ${MAX_LISTED} ids`)
  const select = (where: string) => `SELECT ${RAMP_JSON_SQL('p')} AS ramp_json FROM ramps p WHERE ${where}`
  const [current, listed] = await db.batch<{ ramp_json: string }>([
    db
      .prepare(
        select(
          `p.app_id = ? AND p.platform = ? AND p.channel = ?${frameworkId === null ? '' : ' AND p.framework_id = ?'}
           AND p.state IN ('active', 'held') ORDER BY p.framework_id`,
        ),
      )
      .bind(channel.appId, channel.platform, channel.channel, ...(frameworkId === null ? [] : [frameworkId])),
    db.prepare(select('p.release_id IN (SELECT value FROM json_each(?))')).bind(JSON.stringify(releaseIds)),
  ])
  return {
    current: (current?.results ?? []).map((r) => toRamp(r.ramp_json)),
    ramps: (listed?.results ?? []).map((r) => toRamp(r.ramp_json)),
  }
}

const rampRow = (db: D1Database, releaseId: string): Promise<RampDbRow | null> =>
  db.prepare('SELECT * FROM ramps WHERE release_id = ?').bind(releaseId).first<RampDbRow>()

/** The ramp as the API shows it, read by release id. */
export async function rampOf(db: D1Database, releaseId: string): Promise<Ramp> {
  const found = await db
    .prepare(`SELECT ${RAMP_JSON_SQL('p')} AS ramp_json FROM ramps p WHERE p.release_id = ?`)
    .bind(releaseId)
    .first<{ ramp_json: string }>()
  if (!found) throw new HttpError('not_found', 'this release has no ramp')
  return toRamp(found.ramp_json)
}

/** The current ramp on a release's framework id, whichever release it is on. One read of `ramps_current`. */
const currentFor = (db: D1Database, release: ReleaseRow): Promise<RampDbRow | null> =>
  db
    .prepare(
      `SELECT * FROM ramps WHERE app_id = ? AND platform = ? AND channel = ? AND framework_id = ?
       AND state IN ('active', 'held')`,
    )
    .bind(release.app_id, release.platform, release.channel, release.framework_id)
    .first<RampDbRow>()

/** The failure threshold and minimum a new ramp starts with: Settings → Checks, `failure_rate`. */
async function rampSettings(db: D1Database): Promise<{ threshold: number; minSample: number }> {
  const { results } = await db.prepare(SETTINGS_SQL).all<SettingsRow>()
  const setting = settingsByKind(effectiveSettings(results)).get('failure_rate')
  return { threshold: setting?.threshold ?? DEFAULT_THRESHOLD, minSample: setting?.minSample ?? DEFAULT_MIN_SAMPLE }
}

/**
 * `A` (section 2): the active devices on the release's framework id on the latest complete UTC day, summed over the
 * enabled releases on it. For a new framework id there are none, and the channel's total stands in for it.
 */
async function referenceDevices(db: D1Database, release: ReleaseRow, now: Date): Promise<number> {
  const channel: Channel = { appId: release.app_id, platform: release.platform, channel: release.channel }
  const day = latestCompleteDay(now)
  const [rows, enabled] = await Promise.all([
    channelRows(db, channel, day),
    db
      .prepare(
        `SELECT id FROM releases WHERE app_id = ? AND platform = ? AND channel = ? AND framework_id = ? AND enabled = 1`,
      )
      .bind(release.app_id, release.platform, release.channel, release.framework_id)
      .all<{ id: string }>(),
  ])
  const active = activeOnDay(rows, day)
  let onFramework = 0
  for (const { id } of enabled.results) onFramework += active.get(id) ?? 0
  return onFramework > 0 ? onFramework : activeTotals(rows, channel, now).total
}

/** Whether a device has ever run the release: a `downloaded` stats row exists. */
async function everRun(db: D1Database, releaseId: string): Promise<boolean> {
  const found = await db
    .prepare("SELECT EXISTS (SELECT 1 FROM stats WHERE release_id = ? AND event = 'downloaded') AS ever")
    .bind(releaseId)
    .first<{ ever: number }>()
  return found?.ever === 1
}

// ---- Step baselines -----------------------------------------------------------------------------------------------

/**
 * The release's `applied` and `failed` totals (the latter without `incompatible`) over its life, summed inside the
 * write that starts a step. Only days from the day before the release was created to the day after the write count, so
 * a forged row dated 1999 or 2099 adds nothing (section 2).
 */
export const APPLIED_ROWS = `event = 'applied' AND reason = ''`
export const FAILED_ROWS = `event = 'failed' AND reason != 'incompatible'`
export const BASE_APPLIED = `(SELECT COALESCE(SUM(count), 0) FROM stats
  WHERE release_id = ? AND ${APPLIED_ROWS} AND day >= ? AND day <= ?)`
export const BASE_FAILED = `(SELECT COALESCE(SUM(count), 0) FROM stats
  WHERE release_id = ? AND ${FAILED_ROWS} AND day >= ? AND day <= ?)`

/**
 * The binds of `BASE_APPLIED` and `BASE_FAILED`, in order. The ramp check reads the same sums with the same predicates
 * and the same clamp (`checks/ramp.ts`), so `applied - base_applied` is the step's own count.
 */
export function baselineBinds(release: Pick<ReleaseRow, 'id' | 'created_at'>, at: string): unknown[] {
  const from = new Date(Date.parse(release.created_at) - DAY_MS).toISOString().slice(0, 10)
  const to = new Date(Date.parse(at) + DAY_MS).toISOString().slice(0, 10)
  return [release.id, from, to, release.id, from, to]
}

// ---- Rules 1 and 3 for the routes (section 5) ---------------------------------------------------------------------

export const STOP_ROWS = `(action = 'release.stopped' OR (action = 'release.rollback' AND json_extract(detail, '$.effect') = 'stopped'))`
export const UNPAUSE_ROWS = `(action IN ('release.unpaused', 'release.enabled')
  OR (action = 'release.rollback' AND json_extract(detail, '$.effect') = 'enabled'))`

const newestActor = (db: D1Database, sql: string, ...binds: unknown[]) =>
  db
    .prepare(`SELECT actor FROM audit WHERE target = ? AND ${sql} ORDER BY id DESC LIMIT 1`)
    .bind(...binds)
    .first<{ actor: string }>()

/**
 * A route applies the ramp check's rules 1 and 3 to the framework id's current ramp before it goes on: one whose release
 * is stopped or has a stop row at or after its step's start (`stopped`), or a held one whose release is live
 * (`cancelled`), is ended in its own batch, as the next run would. The release `guard` ended it, and `by` names the
 * person whose stop or unpause the route found. Returns the cause for the ramp of `release`, or null.
 */
async function endStaleRamp(db: D1Database, at: string, release: ReleaseRow): Promise<'stopped' | 'cancelled' | null> {
  const ramp = await currentFor(db, release)
  if (!ramp) return null
  const own = ramp.release_id === release.id
  const target = own ? release : await releaseById(db, ramp.release_id)
  if (!target) return null
  let cause: 'stopped' | 'cancelled' | null = null
  let by: string | null = null
  const stop = await newestActor(db, `at >= ? AND ${STOP_ROWS}`, target.id, ramp.step_started_at)
  if (target.enabled === 0 || stop) {
    cause = 'stopped'
    by = stop?.actor ?? null
  } else if (ramp.state === 'held' && target.paused === 0) {
    cause = 'cancelled'
    by = (await newestActor(db, UNPAUSE_ROWS, target.id))?.actor ?? null
  }
  if (cause === null) return null
  const detail = JSON.stringify({
    cause,
    step: ramp.step + 1,
    percent: stepsOf(ramp)[ramp.step] ?? null,
    ...(by === null ? {} : { by }),
  })
  const current = "release_id = ? AND op = ? AND state IN ('active', 'held')"
  await db.batch([
    db
      .prepare(`${AUDIT_INSERT} SELECT ?, 'guard', 'ramp.ended', release_id, json(?) FROM ramps WHERE ${current}`)
      .bind(at, detail, ramp.release_id, ramp.op),
    db
      .prepare(
        `UPDATE ramps SET state = 'ended', end_reason = ?, ended_by = ?, ended_at = ?, reason = NULL, op = ?
         WHERE ${current}`,
      )
      .bind(cause, by, at, randomToken(12), ramp.release_id, ramp.op),
  ])
  return own ? cause : null
}

// ---- The body -----------------------------------------------------------------------------------------------------

/** Checks a `PUT` body: the plan's steps always, the rest optional. Refuses what the CLI refuses, in its words. */
export function parsePutBody(body: unknown): PutRampRequest {
  if (!isRecord(body)) throw badRequest('body must be an object')
  const { steps, dwellMinutes, minSample, replace } = body
  if (!Array.isArray(steps)) throw badRequest('steps must be a list of whole percents')
  const parsed = parseSteps(steps as number[])
  if (!parsed.ok) throw badRequest(parsed.message)
  if (dwellMinutes !== undefined) {
    if (typeof dwellMinutes !== 'number' || !Number.isInteger(dwellMinutes)) {
      throw badRequest('dwellMinutes must be a whole number of minutes')
    }
    const dwell = parseDwell(formatDwell(dwellMinutes))
    if (!dwell.ok) throw badRequest(dwell.message)
  }
  if (
    minSample !== undefined &&
    (typeof minSample !== 'number' ||
      !Number.isInteger(minSample) ||
      minSample < RAMP_LIMITS.minLaunches ||
      minSample > RAMP_LIMITS.maxLaunches)
  ) {
    throw badRequest(`minSample must be a whole number from ${RAMP_LIMITS.minLaunches} to ${RAMP_LIMITS.maxLaunches}`)
  }
  if (replace !== undefined && typeof replace !== 'boolean') throw badRequest('replace must be a boolean')
  return {
    steps: parsed.steps,
    ...(dwellMinutes === undefined ? {} : { dwellMinutes }),
    ...(minSample === undefined ? {} : { minSample }),
    ...(replace === undefined ? {} : { replace }),
  }
}

// ---- Placement ----------------------------------------------------------------------------------------------------

interface Placement {
  step: number
  raiseTo: number | null
  /** The release's percent before the current step: what the step's devices are counted from (R12). */
  stepFrom: number
  /** The percent the forecast counts the first step from: 0 for a release no device has run yet. */
  startPercent: number
}

/**
 * R8, with the `step_from` it implies. A raise starts from the release's own percent. A step above the first starts
 * from the step before it, as rule 4's example does. The same step as before keeps its `step_from`, so an edit or a
 * resume that doesn't move the step doesn't change what the cap expects. The first step of a release no device has
 * run counts from 0: the publish itself added those devices.
 */
function place(
  release: ReleaseRow,
  steps: number[],
  ever: boolean,
  before: Pick<RampDbRow, 'steps' | 'step' | 'step_from'> | null,
): Placement {
  const percent = release.rollout_percent
  const { step, raiseTo } = placeRamp({ steps, percent })
  const startPercent = raiseTo !== null || ever ? percent : 0
  const sameStep = before !== null && stepsOf(before)[before.step] === steps[step]
  let stepFrom: number
  if (raiseTo !== null) stepFrom = percent
  else if (sameStep) stepFrom = (before as Pick<RampDbRow, 'step_from'>).step_from
  else if (step > 0) stepFrom = steps[step - 1] as number
  else stepFrom = startPercent
  return { step, raiseTo, stepFrom, startPercent }
}

/** The last step must be above where the release stands, or there is nothing left to ramp. */
function requireRoom(release: ReleaseRow, steps: number[]): void {
  if ((steps[steps.length - 1] as number) <= release.rollout_percent) {
    throw badRequest(`The last step must be above the current ${release.rollout_percent}%.`)
  }
}

/** The failure cap at the end of each step's dwell, for the `ramp.started` row and the dialog. */
function capsAtDwell(input: {
  steps: number[]
  startPercent: number
  dwellMinutes: number
  threshold: number
  referenceDevices: number
}): number[] {
  return input.steps.map((percent, i) =>
    rampCap({
      referenceDevices: input.referenceDevices,
      fromPercent: i === 0 ? input.startPercent : (input.steps[i - 1] as number),
      percent,
      threshold: input.threshold,
      elapsedMinutes: input.dwellMinutes,
    }),
  )
}

const rampArmError = (release: ReleaseRow, experimentName: string) =>
  new HttpError(
    'experiment_arm',
    `v${release.label} is an arm of experiment ${experimentName}. A running experiment owns its arms' percent: raise the experiment instead.`,
  )

const RAMP_COLUMNS = [
  'release_id',
  'app_id',
  'platform',
  'channel',
  'framework_id',
  'steps',
  'step',
  'dwell_minutes',
  'threshold',
  'min_sample',
  'reference_devices',
  'state',
  'step_started_at',
  'step_from',
  'base_applied',
  'base_failed',
  'reason',
  'detail',
  'checked_at',
  'end_reason',
  'op',
  'created_by',
  'created_at',
  'ended_by',
  'ended_at',
] as const

const opIs = (releaseId: string, op: string) => ({
  sql: 'EXISTS (SELECT 1 FROM ramps WHERE release_id = ? AND op = ?)',
  binds: [releaseId, op],
})

/** Resolves the release's open `ramp_held` item with no quiet time, once the ramp statement with `op` has landed. */
function resolveHeld(db: D1Database, actor: string, at: string, releaseId: string, op: string) {
  const landed = opIs(releaseId, op)
  return resolveItemStatements(
    db,
    actor,
    at,
    {
      sql: `release_id = ? AND kind = 'ramp_held' AND ${landed.sql}`,
      binds: [releaseId, ...landed.binds],
    },
    null,
  )
}

// ---- Start and edit -----------------------------------------------------------------------------------------------

export interface PutRampResult {
  ramp: Ramp
  replaced: { releaseId: string; label: number | null } | null
  warnings: RampWarning[]
}

/**
 * `PUT /v1/dash/releases/:id/ramp`: starts a ramp, or edits the release's active one. See section 5 for the checks in
 * order and the batch. `db` is a parameter so a test can race it.
 */
export async function putRamp(
  db: D1Database,
  actor: string,
  now: Date,
  releaseId: string,
  body: PutRampRequest,
): Promise<PutRampResult> {
  const at = now.toISOString()
  const release = await releaseById(db, releaseId)
  if (!release) throw new HttpError('not_found', 'no such release')
  await endStaleRamp(db, at, release)
  const arm = await runningArmOf(db, release)
  if (arm) throw rampArmError(release, arm.name)

  const own = await rampRow(db, releaseId)
  if (own && isCurrent(own)) {
    if (own.state === 'held') throw new HttpError('conflict', 'Resume or cancel the held ramp first.')
    return editRamp(db, actor, at, release, own, body)
  }
  return startRamp(db, actor, now, release, body)
}

async function startRamp(
  db: D1Database,
  actor: string,
  now: Date,
  release: ReleaseRow,
  body: PutRampRequest,
): Promise<PutRampResult> {
  const at = now.toISOString()
  if (release.enabled !== 1) {
    throw new HttpError('conflict', 'A ramp needs a live or paused release. Re-enable it first.')
  }
  const { steps } = body
  requireRoom(release, steps)
  const other = await currentFor(db, release)
  let replaced: PutRampResult['replaced'] = null
  if (other) {
    const there = await releaseById(db, other.release_id)
    replaced = { releaseId: other.release_id, label: there?.label ?? null }
    if (body.replace !== true) throw rampActive(other, replaced.label, stepsOf(other))
  }

  const settings = await rampSettings(db)
  const dwellMinutes = body.dwellMinutes ?? RAMP_LIMITS.defaultDwellMinutes
  const minSample = body.minSample ?? settings.minSample
  const [devices, ever] = await Promise.all([referenceDevices(db, release, now), everRun(db, release.id)])
  const placed = place(release, steps, ever, null)
  const warnings = rampForecast({
    steps,
    startPercent: placed.startPercent,
    dwellMinutes,
    minSample,
    referenceDevices: devices,
  })
  const caps = capsAtDwell({
    steps,
    startPercent: placed.startPercent,
    dwellMinutes,
    threshold: settings.threshold,
    referenceDevices: devices,
  })

  const op = randomToken(12)
  const statements: D1PreparedStatement[] = []
  if (other && replaced) {
    // The other ramp ends only while this release can still be ramped, so a start that is bound to write nothing
    // leaves it alone.
    const current = `release_id = ? AND op = ? AND state IN ('active', 'held')
      AND EXISTS (SELECT 1 FROM releases WHERE id = ? AND enabled = 1)`
    const where = [other.release_id, other.op, release.id]
    const ended = JSON.stringify({
      cause: 'replaced',
      step: other.step + 1,
      percent: stepsOf(other)[other.step] ?? null,
    })
    statements.push(
      db
        .prepare(`${AUDIT_INSERT} SELECT ?, ?, 'ramp.ended', release_id, json(?) FROM ramps WHERE ${current}`)
        .bind(at, actor, ended, ...where),
      db
        .prepare(
          `UPDATE ramps SET state = 'ended', end_reason = 'replaced', ended_by = ?, ended_at = ?, reason = NULL, op = ?
           WHERE ${current}`,
        )
        .bind(actor, at, randomToken(12), ...where),
    )
  }

  const values = `?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ${BASE_APPLIED}, ${BASE_FAILED}, 'new', NULL, NULL, NULL,
    ?, ?, ?, NULL, NULL`
  const columns = RAMP_COLUMNS.filter((c) => c !== 'release_id')
  const overwrite = columns.map((c) => `${c} = excluded.${c}`).join(', ')
  const upsert = statements.push(
    db
      .prepare(
        `INSERT INTO ramps (${RAMP_COLUMNS.join(', ')})
         SELECT ${values}
         WHERE NOT EXISTS (SELECT 1 FROM ramps WHERE app_id = ? AND platform = ? AND channel = ? AND framework_id = ?
             AND state IN ('active', 'held'))
           AND EXISTS (SELECT 1 FROM releases WHERE id = ? AND enabled = 1)
         ON CONFLICT (release_id) DO UPDATE SET ${overwrite} WHERE ramps.state IN ('done', 'ended')`,
      )
      .bind(
        release.id,
        release.app_id,
        release.platform,
        release.channel,
        release.framework_id,
        JSON.stringify(steps),
        placed.step,
        dwellMinutes,
        settings.threshold,
        minSample,
        devices,
        at,
        placed.stepFrom,
        ...baselineBinds(release, at),
        op,
        actor,
        at,
        release.app_id,
        release.platform,
        release.channel,
        release.framework_id,
        release.id,
      ),
  )
  if (placed.raiseTo !== null) {
    const landed = opIs(release.id, op)
    statements.push(
      ...raiseStatements(
        db,
        actor,
        at,
        release.id,
        placed.raiseTo,
        { sql: `enabled = 1 AND ${landed.sql}`, binds: landed.binds },
        { step: placed.step + 1, of: steps.length },
      ),
    )
  }
  const started = JSON.stringify({
    steps,
    dwellMinutes,
    threshold: settings.threshold,
    minSample,
    referenceDevices: devices,
    caps,
    replaced: replaced?.releaseId ?? null,
  })
  statements.push(
    db
      .prepare(
        `${AUDIT_INSERT} SELECT ?, ?, 'ramp.started', release_id, json(?) FROM ramps WHERE release_id = ? AND op = ?`,
      )
      .bind(at, actor, started, release.id, op),
    ...resolveHeld(db, actor, at, release.id, op),
  )

  let results: D1Result[]
  try {
    results = await db.batch(statements)
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed: ramps\./i.test(error.message)) {
      throw await lostStart(db, release)
    }
    throw error
  }
  if (results[upsert - 1]?.meta.changes === 0) throw await lostStart(db, release)
  return { ramp: await rampOf(db, release.id), replaced, warnings }
}

/** The error for a start that wrote nothing: another ramp took the framework id first, or the release changed. */
async function lostStart(db: D1Database, release: ReleaseRow): Promise<HttpError> {
  const current = await currentFor(db, release)
  if (current && current.release_id !== release.id) {
    const there = await releaseById(db, current.release_id)
    return rampActive(current, there?.label ?? null, stepsOf(current))
  }
  return new HttpError('conflict', 'the release or its ramp changed while the ramp was starting; try again')
}

function rampActive(other: RampDbRow, otherLabel: number | null, steps: number[]): HttpError {
  return new HttpError(
    'ramp_active',
    `${label(otherLabel)} is on a ramp for this framework id on ${other.platform}/${other.channel} (step ${other.step + 1} of ${steps.length}, ${steps[other.step]}%). Replace it to end that ramp and start this one.`,
  )
}

async function editRamp(
  db: D1Database,
  actor: string,
  at: string,
  release: ReleaseRow,
  old: RampDbRow,
  body: PutRampRequest,
): Promise<PutRampResult> {
  const { steps } = body
  const dwellMinutes = body.dwellMinutes ?? old.dwell_minutes
  const minSample = body.minSample ?? old.min_sample
  requireRoom(release, steps)
  const placed = place(release, steps, await everRun(db, release.id), old)
  const oldSteps = stepsOf(old)
  // The step starts again when the release is raised or the current step's percent changes.
  const restart = placed.raiseTo !== null || steps[placed.step] !== oldSteps[old.step]
  const warnings = rampForecast({
    steps,
    startPercent: placed.startPercent,
    dwellMinutes,
    minSample,
    referenceDevices: old.reference_devices,
  })

  const op = randomToken(12)
  const restartSet = restart
    ? `, step_started_at = ?, step_from = ?, base_applied = ${BASE_APPLIED}, base_failed = ${BASE_FAILED},
       reason = 'new', detail = NULL, checked_at = NULL`
    : ''
  const update = db
    .prepare(
      `UPDATE ramps SET steps = ?, step = ?, dwell_minutes = ?, min_sample = ?, op = ?${restartSet}
       WHERE release_id = ? AND op = ? AND state = 'active'`,
    )
    .bind(
      JSON.stringify(steps),
      placed.step,
      dwellMinutes,
      minSample,
      op,
      ...(restart ? [at, placed.stepFrom, ...baselineBinds(release, at)] : []),
      release.id,
      old.op,
    )
  const statements: D1PreparedStatement[] = [update]
  if (placed.raiseTo !== null) {
    const landed = opIs(release.id, op)
    statements.push(
      ...raiseStatements(
        db,
        actor,
        at,
        release.id,
        placed.raiseTo,
        { sql: `enabled = 1 AND ${landed.sql}`, binds: landed.binds },
        { step: placed.step + 1, of: steps.length },
      ),
    )
  }
  const changed = JSON.stringify({
    from: { steps: oldSteps, dwellMinutes: old.dwell_minutes, minSample: old.min_sample },
    to: { steps, dwellMinutes, minSample },
  })
  statements.push(
    db
      .prepare(
        `${AUDIT_INSERT} SELECT ?, ?, 'ramp.edited', release_id, json(?) FROM ramps WHERE release_id = ? AND op = ?`,
      )
      .bind(at, actor, changed, release.id, op),
  )
  const results = await db.batch(statements)
  if (results[0]?.meta.changes === 0) {
    throw new HttpError('conflict', 'the ramp changed while you were editing it; reload and try again')
  }
  return { ramp: await rampOf(db, release.id), replaced: null, warnings }
}

// ---- Cancel and resume --------------------------------------------------------------------------------------------

/** `DELETE /v1/dash/releases/:id/ramp`: the release keeps its percent and state. */
export async function cancelRamp(db: D1Database, actor: string, now: Date, releaseId: string): Promise<Ramp> {
  const at = now.toISOString()
  const release = await releaseById(db, releaseId)
  if (!release) throw new HttpError('not_found', 'no such release')
  await endStaleRamp(db, at, release)
  const row = await rampRow(db, releaseId)
  if (!row || !isCurrent(row)) throw new HttpError('conflict', 'This release has no current ramp.')

  const op = randomToken(12)
  const current = "release_id = ? AND op = ? AND state IN ('active', 'held')"
  const detail = JSON.stringify({ cause: 'cancelled', step: row.step + 1, percent: stepsOf(row)[row.step] ?? null })
  const results = await db.batch([
    db
      .prepare(`${AUDIT_INSERT} SELECT ?, ?, 'ramp.ended', release_id, json(?) FROM ramps WHERE ${current}`)
      .bind(at, actor, detail, releaseId, row.op),
    db
      .prepare(
        `UPDATE ramps SET state = 'ended', end_reason = 'cancelled', ended_by = ?, ended_at = ?, reason = NULL, op = ?
         WHERE ${current}`,
      )
      .bind(actor, at, op, releaseId, row.op),
    ...resolveHeld(db, actor, at, releaseId, op),
  ])
  if (results[1]?.meta.changes === 0) {
    throw new HttpError('conflict', 'the ramp changed while you were cancelling it; reload and try again')
  }
  return rampOf(db, releaseId)
}

/**
 * `POST /v1/dash/releases/:id/ramp/resume`: one batch that unpauses the release if it is paused, makes the held ramp
 * active, places it (R8), starts the step again and resolves the `ramp_held` item with no quiet time.
 */
export async function resumeRamp(db: D1Database, actor: string, now: Date, releaseId: string): Promise<Ramp> {
  const at = now.toISOString()
  const release = await releaseById(db, releaseId)
  if (!release) throw new HttpError('not_found', 'no such release')
  const ended = await endStaleRamp(db, at, release)
  const old = await rampRow(db, releaseId)
  if (!old || old.state !== 'held') {
    if (ended === 'cancelled') {
      throw new HttpError('conflict', `The ramp ended when v${release.label} was unpaused by hand.`)
    }
    throw new HttpError('conflict', 'The ramp is not held.')
  }
  if (release.enabled !== 1) {
    throw new HttpError('conflict', 'A ramp needs a live or paused release. Re-enable it first.')
  }
  const steps = stepsOf(old)
  requireRoom(release, steps)
  const placed = place(release, steps, await everRun(db, release.id), old)

  const op = randomToken(12)
  const held = {
    sql: "EXISTS (SELECT 1 FROM ramps WHERE release_id = ? AND op = ? AND state = 'held')",
    binds: [releaseId, old.op],
  }
  const statements: D1PreparedStatement[] = []
  if (release.paused === 1) {
    const where = `id = ? AND enabled = 1 AND paused = 1 AND ${held.sql}`
    statements.push(
      db
        .prepare(
          `${AUDIT_INSERT} SELECT ?, ?, 'release.unpaused', id, json_object('percent', rollout_percent) FROM releases
           WHERE ${where}`,
        )
        .bind(at, actor, releaseId, ...held.binds),
      db.prepare(`UPDATE releases SET paused = 0, updated_at = ? WHERE ${where}`).bind(at, releaseId, ...held.binds),
    )
  }
  const update = statements.push(
    db
      .prepare(
        `UPDATE ramps SET state = 'active', reason = 'new', detail = NULL, checked_at = NULL, step = ?,
           step_started_at = ?, step_from = ?, base_applied = ${BASE_APPLIED}, base_failed = ${BASE_FAILED}, op = ?
         WHERE release_id = ? AND op = ? AND state = 'held'`,
      )
      .bind(placed.step, at, placed.stepFrom, ...baselineBinds(release, at), op, releaseId, old.op),
  )
  if (placed.raiseTo !== null) {
    const landed = opIs(releaseId, op)
    statements.push(
      ...raiseStatements(
        db,
        actor,
        at,
        releaseId,
        placed.raiseTo,
        { sql: `enabled = 1 AND ${landed.sql}`, binds: landed.binds },
        { step: placed.step + 1, of: steps.length },
      ),
    )
  }
  const resumed = JSON.stringify({ step: placed.step + 1, percent: steps[placed.step] })
  statements.push(
    db
      .prepare(
        `${AUDIT_INSERT} SELECT ?, ?, 'ramp.resumed', release_id, json(?) FROM ramps WHERE release_id = ? AND op = ?`,
      )
      .bind(at, actor, resumed, releaseId, op),
    ...resolveHeld(db, actor, at, releaseId, op),
  )
  const results = await db.batch(statements)
  if (results[update - 1]?.meta.changes === 0) {
    throw new HttpError('conflict', 'the ramp changed while you were resuming it; reload and try again')
  }
  return rampOf(db, releaseId)
}
