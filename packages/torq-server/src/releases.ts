// Release rules shared by the console's routes and the device Worker's admin routes: what state a release is in, which
// release is the previous one, and the writes (raise, pause, unpause, stop, re-enable, roll back) with their audit
// rows. The device Worker imports this file, so it must never import sign-in code or anything from the console.
import {
  isRecord,
  pickPrevious,
  type DashRelease,
  type Ramp,
  type Platform,
  type Positioned,
  type ReleaseState,
} from 'torq-protocol'

export { pickPrevious, type Positioned }
import { HttpError, badRequest } from './http'
import { randomToken } from './encoding'

export interface ReleaseRow {
  seq: number
  id: string
  app_id: string
  platform: Platform
  channel: string
  framework_id: string
  /** The framework (`nitro-ui`, …) the bundle is for; `framework_id` names the binary. */
  framework: string
  manifest: string
  signature: string
  bundle_sha256: string
  bundle_size: number
  rollout_percent: number
  enabled: number
  paused: number
  message: string | null
  created_at: string
  updated_at: string | null
  /** The release's number within its app, platform and channel; the migration's trigger sets it on insert. */
  label: number
  /** The experiment this release is an arm of; kept after the end. Null before 0012 and for an ordinary release. */
  experiment_id: string | null
  /** The arm's range `[arm_lo, arm_hi)` of 0 to 100 while hashed by an experiment; null otherwise. */
  arm_lo: number | null
  arm_hi: number | null
}

/** A release row with what the console's reads join to it. */
export interface ReleaseReadRow extends ReleaseRow {
  experiment_name?: string | null
  ever_run?: number
  /** The release's ramp as one JSON object (`RAMP_JSON_SQL` in `dash-reads.ts`), or null; absent on reads without it. */
  ramp_json?: string | null
}

/**
 * The state a badge shows. When states overlap the first that applies wins: stopped, then paused, then rolling out,
 * then live.
 */
export function releaseState(row: Pick<ReleaseRow, 'enabled' | 'paused' | 'rollout_percent'>): ReleaseState {
  if (row.enabled !== 1) return 'stopped'
  if (row.paused === 1) return 'paused'
  return row.rollout_percent < 100 ? 'rolling_out' : 'live'
}

export function toDashRelease(row: ReleaseReadRow): DashRelease {
  return {
    seq: row.seq,
    id: row.id,
    label: row.label,
    appId: row.app_id,
    platform: row.platform,
    channel: row.channel,
    frameworkId: row.framework_id,
    manifest: row.manifest,
    signature: row.signature,
    bundleSha256: row.bundle_sha256,
    bundleSize: row.bundle_size,
    rolloutPercent: row.rollout_percent,
    enabled: row.enabled === 1,
    message: row.message,
    createdAt: row.created_at,
    state: releaseState(row),
    paused: row.paused === 1,
    updatedAt: row.updated_at,
    experimentId: row.experiment_id ?? null,
    experimentName: row.experiment_name ?? null,
    armLo: row.arm_lo ?? null,
    armHi: row.arm_hi ?? null,
    ...(row.ever_run === undefined ? {} : { everRun: row.ever_run === 1 }),
    ...(row.ramp_json === undefined
      ? {}
      : { ramp: row.ramp_json === null ? null : (JSON.parse(row.ramp_json) as Ramp) }),
  }
}

export interface PreviousRow {
  id: string
  seq: number
  enabled: number
  paused: number
  rollout_percent: number
}

/** The two index reads of `previousRelease`, exported so a test can show they use `releases_target_v2`. */
export const PREVIOUS_SQL = (paused: 0 | 1): string =>
  `SELECT id, seq, enabled, paused, rollout_percent FROM releases
   WHERE app_id = ? AND platform = ? AND channel = ? AND framework_id = ? AND enabled = 1 AND paused = ${paused}
     AND seq < ? AND (experiment_id IS NULL OR experiment_id IS NOT ?)
   ORDER BY seq DESC LIMIT 1`

/**
 * `pickPrevious` as two reads of `releases_target_v2`: the newest unpaused and the newest paused enabled release below
 * this one, then the higher of the two. One index entry each, however long the channel's history is. An arm of the same
 * experiment is skipped, as in `pickPrevious`; bound to NULL the condition keeps every row.
 */
export async function previousRelease(db: D1Database, release: Positioned): Promise<PreviousRow | null> {
  const bind = (paused: 0 | 1) =>
    db
      .prepare(PREVIOUS_SQL(paused))
      .bind(
        release.app_id,
        release.platform,
        release.channel,
        release.framework_id,
        release.seq,
        release.experiment_id ?? null,
      )
  const [unpaused, paused] = await db.batch<PreviousRow>([bind(0), bind(1)])
  const rows = [unpaused?.results[0], paused?.results[0]].filter((row): row is PreviousRow => row !== undefined)
  return rows.sort((a, b) => b.seq - a.seq)[0] ?? null
}

// ---- Experiments the release rules look at -------------------------------------------------------------------------

/** A running experiment, with its arms' labels in `seq` order, for an error message. */
export interface RunningExperiment {
  id: string
  name: string
  labels: (number | null)[]
}

/** "experiment checkout (v21, v22)", as the errors name it. */
export const experimentWords = (e: RunningExperiment): string =>
  `experiment ${e.name} (${e.labels.map((l) => (l === null ? '?' : `v${l}`)).join(', ')})`

async function withLabels(db: D1Database, row: { id: string; name: string } | null): Promise<RunningExperiment | null> {
  if (!row) return null
  const { results } = await db
    .prepare('SELECT label FROM releases WHERE experiment_id = ? ORDER BY seq')
    .bind(row.id)
    .all<{ label: number | null }>()
  return { id: row.id, name: row.name, labels: results.map((r) => r.label) }
}

/** The running experiment on this framework id of a channel, or null. One read of `experiments_running`. */
export async function runningExperimentOn(
  db: D1Database,
  channel: ChannelKey,
  frameworkId: string,
): Promise<RunningExperiment | null> {
  const row = await db
    .prepare(
      `SELECT id, name FROM experiments
       WHERE app_id = ? AND platform = ? AND channel = ? AND framework_id = ? AND state = 'running'`,
    )
    .bind(channel.appId, channel.platform, channel.channel, frameworkId)
    .first<{ id: string; name: string }>()
  return withLabels(db, row)
}

/** The running experiment this release is an arm of, or null. */
export async function runningArmOf(db: D1Database, row: Pick<ReleaseRow, 'experiment_id'>) {
  if (!row.experiment_id) return null
  const found = await db
    .prepare("SELECT id, name FROM experiments WHERE id = ? AND state = 'running'")
    .bind(row.experiment_id)
    .first<{ id: string; name: string }>()
  return withLabels(db, found)
}

/**
 * The running experiment that making this release live would put it in front of: one on its framework id with an arm
 * of a lower `seq`, unless the release is one of its arms. `blockedByExperiment` is the same test as SQL, for the
 * `WHERE` of the write, written against the `releases` row being updated.
 */
export async function blockingExperiment(db: D1Database, row: ReleaseRow): Promise<RunningExperiment | null> {
  const found = await db
    .prepare(
      `SELECT e.id, e.name FROM experiments e
       WHERE e.app_id = ? AND e.platform = ? AND e.channel = ? AND e.framework_id = ? AND e.state = 'running'
         AND e.id IS NOT ? AND EXISTS (SELECT 1 FROM releases a WHERE a.experiment_id = e.id AND a.seq < ?)`,
    )
    .bind(row.app_id, row.platform, row.channel, row.framework_id, row.experiment_id ?? null, row.seq)
    .first<{ id: string; name: string }>()
  return withLabels(db, found)
}

const blockedByExperiment = `NOT EXISTS (SELECT 1 FROM experiments e
  WHERE e.app_id = releases.app_id AND e.platform = releases.platform AND e.channel = releases.channel
    AND e.framework_id = releases.framework_id AND e.state = 'running' AND e.id IS NOT releases.experiment_id
    AND EXISTS (SELECT 1 FROM releases a WHERE a.experiment_id = e.id AND a.seq < releases.seq))`

const label = (n: number | null): string => (n === null ? '?' : `v${n}`)

const runningWriteError = (what: RunningExperiment, action: string) =>
  new HttpError('experiment_running', `${experimentWords(what)} is running; ${action}`)

// ---- Writes -------------------------------------------------------------------------------------------------------
//
// Every write is one `batch`, so a change and its audit row land together or not at all. An audit row is an
// `INSERT … SELECT … FROM releases WHERE <the update's own conditions>` that runs just before the update. It sees the
// state the update is about to change, so it writes a row only when the update will change something, and it can
// record the value that was replaced (`from`) however many requests race.

/** The release with this id, or null. */
export const releaseById = (db: D1Database, id: string): Promise<ReleaseRow | null> =>
  db.prepare('SELECT * FROM releases WHERE id = ?').bind(id).first<ReleaseRow>()

/** The percentage rule the admin API has always had. */
export function isPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 100
}

/** A request body that must be a JSON object. */
export function objectBody(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) throw badRequest('body must be an object')
  return body
}

/** The fields of a release `PATCH`. */
export interface ReleaseChange {
  rolloutPercent?: number
  enabled?: boolean
  paused?: boolean
}

/**
 * Checks a `PATCH` body. The admin API takes any of the three fields together, as v4.1 does. The console takes exactly
 * one, so what a click means is never a mix.
 */
export function parseReleaseChange(body: unknown, options: { single: boolean }): ReleaseChange {
  const { rolloutPercent, enabled, paused } = objectBody(body)
  if (rolloutPercent !== undefined && !isPercent(rolloutPercent)) {
    throw badRequest('rolloutPercent must be an integer from 1 to 100')
  }
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    throw badRequest('enabled must be a boolean')
  }
  if (paused !== undefined && typeof paused !== 'boolean') {
    throw badRequest('paused must be a boolean')
  }
  const given = Object.entries({ rolloutPercent, enabled, paused }).filter(([, value]) => value !== undefined)
  if (given.length === 0) throw badRequest('nothing to change')
  if (options.single && given.length > 1) {
    throw badRequest('change one of rolloutPercent, paused and enabled per request')
  }
  return Object.fromEntries(given)
}

/** Where a rollback acts: the app, platform and channel. */
export interface ChannelKey {
  appId: string
  platform: Platform
  channel: string
}

export function parseChannelKey(body: unknown): ChannelKey {
  const { appId, platform, channel } = objectBody(body)
  if (typeof appId !== 'string' || typeof channel !== 'string' || (platform !== 'ios' && platform !== 'android')) {
    throw badRequest('appId, platform and channel are required')
  }
  return { appId, platform, channel }
}

export const AUDIT_INSERT = 'INSERT INTO audit (at, actor, action, target, detail)'

/** A piece of SQL and the values it binds, in order. */
export interface Sql {
  sql: string
  binds: unknown[]
}

/**
 * A release write and its audit row, as two statements for a batch. They share one `WHERE`, and the audit row (`target`
 * is the release id, `detail` an SQL expression) goes first, so it sees the state the update is about to change.
 */
function audited(db: D1Database, at: string, actor: string, action: string, detail: Sql, set: Sql, where: Sql) {
  return [
    db
      .prepare(`${AUDIT_INSERT} SELECT ?, ?, '${action}', id, ${detail.sql} FROM releases WHERE ${where.sql}`)
      .bind(at, actor, ...detail.binds, ...where.binds),
    db
      .prepare(`UPDATE releases SET ${set.sql}, updated_at = ? WHERE ${where.sql}`)
      .bind(...set.binds, at, ...where.binds),
  ]
}

export const NONE: Sql = { sql: 'NULL', binds: [] }

/**
 * Raise, pause, unpause, stop and re-enable, in the order a combined body is applied: rollout, `enabled`, `paused`.
 *
 * The body is checked as a whole before anything is written, so a refused part writes nothing. Each part is then a
 * conditional statement that writes only a real change, stamps `updated_at` with it, and has its audit row in front
 * of it in the same batch. Nothing is read twice for the audit: it uses the update's own `WHERE`.
 *
 * - A raise is `… WHERE rollout_percent < ?`, so requests racing each other can only leave the largest value. A raise
 *   that loses gets `rollout_decrease`, and its `enabled` and `paused` parts are not applied.
 * - Re-enabling makes a release live, so it also clears `paused`, unless the same body sets `paused` itself.
 * - Pausing needs an enabled release (409 `conflict` otherwise); unpausing works on any release.
 */
export async function changeRelease(
  db: D1Database,
  actor: string,
  now: Date,
  id: string,
  change: ReleaseChange,
): Promise<ReleaseRow> {
  const { rolloutPercent, enabled, paused } = change
  const row = await releaseById(db, id)
  if (!row) throw new HttpError('not_found', 'no such release')
  // A running arm's percent is the experiment's: it moves with Raise, never alone.
  if (rolloutPercent !== undefined) {
    const arm = await runningArmOf(db, row)
    if (arm) throw armError(row, arm)
  }
  // Making a release live in front of a running experiment's arms would take their devices first.
  if (enabled === true && (row.enabled === 0 || row.paused === 1)) {
    const blocking = await blockingExperiment(db, row)
    if (blocking) throw runningWriteError(blocking, 'end it before making this release live')
  }
  // The early checks refuse an obvious decrease or a pause of a stopped release without a write. The conditional
  // statements below decide races.
  if (rolloutPercent !== undefined && rolloutPercent < row.rollout_percent) {
    throw new HttpError('rollout_decrease', 'rolloutPercent may only increase')
  }
  // A body is checked as a whole: pausing is refused if the release is stopped once the `enabled` part has applied.
  if (paused === true && (enabled === undefined ? row.enabled === 0 : enabled === false)) {
    throw new HttpError('conflict', 'a stopped release cannot be paused; re-enable it first')
  }

  const at = now.toISOString()
  // A refused raise also blocks the `enabled` and `paused` parts of its body.
  const guard = rolloutPercent === undefined ? '' : ' AND rollout_percent <= ?'
  const guardBind = rolloutPercent === undefined ? [] : [rolloutPercent]
  const statements: D1PreparedStatement[] = []
  /** Pushes the audit row and the update, which share one `WHERE`. Returns the update's index in the batch. */
  const write = (action: string, detail: Sql, set: Sql, where: Sql): number =>
    statements.push(...audited(db, at, actor, action, detail, set, where)) - 1
  const percent = { sql: "json_object('percent', rollout_percent)", binds: [] }

  let raise = -1
  let enable = -1
  if (rolloutPercent !== undefined) {
    raise = write(
      'release.rollout',
      { sql: "json_object('from', rollout_percent, 'to', ?)", binds: [rolloutPercent] },
      { sql: 'rollout_percent = ?', binds: [rolloutPercent] },
      {
        // An experiment that started since the read owns the percent.
        sql: `id = ? AND rollout_percent < ? AND NOT EXISTS (SELECT 1 FROM experiments e
          WHERE e.id = releases.experiment_id AND e.state = 'running')`,
        binds: [id, rolloutPercent],
      },
    )
  }
  if (enabled === false) {
    write(
      'release.stopped',
      NONE,
      { sql: 'enabled = 0', binds: [] },
      { sql: `id = ? AND enabled = 1${guard}`, binds: [id, ...guardBind] },
    )
  } else if (enabled === true) {
    const live = paused === undefined ? 'enabled = 0 OR paused = 1' : 'enabled = 0'
    enable = write(
      'release.enabled',
      percent,
      { sql: 'enabled = 1, paused = 0', binds: [] },
      { sql: `id = ? AND (${live}) AND ${blockedByExperiment}${guard}`, binds: [id, ...guardBind] },
    )
  }
  if (paused !== undefined) {
    const flag = paused ? 1 : 0
    write(
      paused ? 'release.paused' : 'release.unpaused',
      percent,
      { sql: 'paused = ?', binds: [flag] },
      { sql: `id = ? AND paused != ?${paused ? ' AND enabled = 1' : ''}${guard}`, binds: [id, flag, ...guardBind] },
    )
  }
  const results = await db.batch(statements)

  const updated = await releaseById(db, id)
  if (!updated) throw new Error('release missing after update')
  // A Start committed between the read and the write: the raise, or the enable, was refused by its own `WHERE`.
  if (raise >= 0 && results[raise]?.meta.changes === 0) {
    const arm = await runningArmOf(db, updated)
    if (arm) throw armError(updated, arm)
  }
  if (enable >= 0 && results[enable]?.meta.changes === 0 && (updated.enabled === 0 || updated.paused === 1)) {
    const blocking = await blockingExperiment(db, updated)
    if (blocking) throw runningWriteError(blocking, 'end it before making this release live')
  }
  // The raise wrote nothing. Rollouts only rise, so a stored value above the request means another request got there
  // first; an equal value is a no-op.
  if (raise >= 0 && results[raise]?.meta.changes === 0 && updated.rollout_percent > (rolloutPercent as number)) {
    throw new HttpError('rollout_decrease', 'rolloutPercent may only increase')
  }
  // The release was stopped between the early check and the write.
  if (paused === true && updated.enabled === 0) {
    throw new HttpError('conflict', 'a stopped release cannot be paused; re-enable it first')
  }
  return updated
}

/** The refusal of a percent change on a running arm. */
const armError = (row: Pick<ReleaseRow, 'label'>, experiment: RunningExperiment) =>
  new HttpError(
    'experiment_arm',
    `${label(row.label)} is an arm of experiment ${experiment.name}. Raise the experiment instead.`,
  )

/**
 * The two statements that pause a live release for a check: the `release.paused` audit row, then the update. They share
 * one `WHERE` (the release is enabled and not paused, and `also` holds), so a release that is already paused or stopped
 * gets neither. The caller puts them in its own batch.
 */
export function pauseStatements(
  db: D1Database,
  actor: string,
  at: string,
  id: string,
  also: Sql,
): D1PreparedStatement[] {
  return audited(
    db,
    at,
    actor,
    'release.paused',
    { sql: "json_object('percent', rollout_percent)", binds: [] },
    { sql: 'paused = 1', binds: [] },
    { sql: `id = ? AND enabled = 1 AND paused = 0 AND ${also.sql}`, binds: [id, ...also.binds] },
  )
}

/**
 * The two statements that raise a release for a ramp: the `release.rollout` audit row, then the update. They share one
 * `WHERE`: the manual raise's conditions (only up, and not an arm of a running experiment) and the caller's `also`. A
 * ramp's step goes into the audit detail. Only `ramps.ts` and `checks/ramp.ts` call this, and `changeRelease` keeps its
 * own raise, so the device Worker's bundle drops it. The two raises share their conditions by a test, not by code.
 */
export function raiseStatements(
  db: D1Database,
  actor: string,
  at: string,
  id: string,
  percent: number,
  also: Sql,
  ramp?: { step: number; of: number },
): D1PreparedStatement[] {
  return audited(
    db,
    at,
    actor,
    'release.rollout',
    ramp
      ? {
          sql: "json_object('from', rollout_percent, 'to', CAST(? AS INTEGER), 'ramp', json_object('step', CAST(? AS INTEGER), 'of', CAST(? AS INTEGER)))",
          binds: [percent, ramp.step, ramp.of],
        }
      : { sql: "json_object('from', rollout_percent, 'to', CAST(? AS INTEGER))", binds: [percent] },
    { sql: 'rollout_percent = ?', binds: [percent] },
    {
      sql: `id = ? AND rollout_percent < ? AND NOT EXISTS (SELECT 1 FROM experiments e
        WHERE e.id = releases.experiment_id AND e.state = 'running') AND ${also.sql}`,
      binds: [id, percent, ...also.binds],
    },
  )
}

/** What a rollback does. */
export type Rollback =
  /** Stop every newer release on the channel and platform, and make this one live. */
  | { to: string }
  /** Stop only the newest enabled release, paused or not. The console's. */
  | { newest: true }
  /** Stop every enabled release, so devices go back to the store build. The admin API's body without `to`. */
  | { embedded: true }

export interface RollbackResult {
  /** How many releases it stopped. */
  disabled: number
  /** The release it made live: `to`, or null. */
  enabledId: string | null
  /** The running experiments it ended: `to` and `embedded` end the ones in the way; `newest` ends none. */
  endedExperiments: { id: string; name: string }[]
}

/**
 * Rolls a channel back, in one batch with its audit rows.
 *
 * - `to`: an `effect: stopped` row for each release it stops (the target of each is that release), then an
 *   `effect: enabled` row for the release it makes live, which is written only if that release was stopped or paused.
 *   A release made live by this is unpaused too.
 * - `embedded`: the same stopped rows, with `to: embedded`.
 * - `to` and `embedded` also end, in the same batch, every running experiment on the channel that has an arm newer than
 *   the target or is on the target's framework id (`embedded`: all of them): all their arms are stopped, whatever each
 *   arm's `seq`, and their ranges cleared. A `to` that is a running arm is refused (`experiment_arm`).
 * - `newest`: the newest enabled release is read, then stopped only while it is still enabled. If another request
 *   stopped it first, this one stops nothing and gets 409 `conflict`, so two members who both click "stop the newest"
 *   never stop two releases. It writes a plain `release.stopped` row: no release is named as the one rolled back to.
 */
export async function rollBack(
  db: D1Database,
  actor: string,
  now: Date,
  channel: ChannelKey,
  mode: Rollback,
): Promise<RollbackResult> {
  const at = now.toISOString()
  const { appId, platform, channel: name } = channel
  const onChannel = 'app_id = ? AND platform = ? AND channel = ?'
  const channelBinds = [appId, platform, name]

  if ('newest' in mode) {
    const newest = await db
      .prepare(`SELECT id FROM releases WHERE ${onChannel} AND enabled = 1 ORDER BY seq DESC LIMIT 1`)
      .bind(...channelBinds)
      .first<{ id: string }>()
    if (!newest) throw new HttpError('conflict', 'this channel has no enabled release to stop')
    const stopNewest = { sql: 'id = ? AND enabled = 1', binds: [newest.id] }
    const [, stop] = await db.batch(
      audited(db, at, actor, 'release.stopped', NONE, { sql: 'enabled = 0', binds: [] }, stopNewest),
    )
    if (stop?.meta.changes === 0) throw new HttpError('conflict', 'the newest release changed; reload and try again')
    return { disabled: 1, enabledId: null, endedExperiments: [] }
  }

  const to = 'to' in mode ? mode.to : 'embedded'
  let above = ''
  const aboveBinds: unknown[] = []
  let target: Pick<ReleaseRow, 'seq' | 'framework_id' | 'experiment_id' | 'label'> | null = null
  if ('to' in mode) {
    target = await db
      .prepare(`SELECT seq, framework_id, experiment_id, label FROM releases WHERE id = ? AND ${onChannel}`)
      .bind(mode.to, ...channelBinds)
      .first<Pick<ReleaseRow, 'seq' | 'framework_id' | 'experiment_id' | 'label'>>()
    if (!target) throw new HttpError('not_found', 'no such release on this channel and platform')
    const arm = await runningArmOf(db, target)
    if (arm) {
      throw new HttpError(
        'experiment_arm',
        `${label(target.label)} is an arm of experiment ${arm.name}. To keep it, end the experiment with ${label(target.label)} as the winner.`,
      )
    }
    above = ' AND seq > ?'
    aboveBinds.push(target.seq)
  }
  const detail = (effect: string) => ({ sql: `json_object('to', ?, 'effect', '${effect}')`, binds: [to] })
  const statements = audited(
    db,
    at,
    actor,
    'release.rollback',
    detail('stopped'),
    { sql: 'enabled = 0', binds: [] },
    { sql: `${onChannel}${above} AND enabled = 1`, binds: [...channelBinds, ...aboveBinds] },
  )
  if ('to' in mode) {
    // Rolling back to a release makes it live, so a paused one is unpaused too.
    statements.push(
      ...audited(
        db,
        at,
        actor,
        'release.rollback',
        detail('enabled'),
        { sql: 'enabled = 1, paused = 0', binds: [] },
        { sql: 'id = ? AND (enabled = 0 OR paused = 1)', binds: [mode.to] },
      ),
    )
  }
  // The experiments in the way. One claim marks them all with one token, and the statements after it find them by it, so
  // an experiment that started since the read is ended too, and one another request just ended is left alone.
  const token = randomToken(12)
  const reach = target
    ? ` AND (framework_id = ? OR EXISTS (SELECT 1 FROM releases a WHERE a.experiment_id = experiments.id AND a.seq > ?))`
    : ''
  const marked = 'SELECT id FROM experiments WHERE op = ?'
  const claim =
    statements.push(
      db
        .prepare(
          `UPDATE experiments SET state = 'ended', outcome = 'none', ended_at = ?, ended_by = ?, op = ?
           WHERE ${onChannel} AND state = 'running'${reach}`,
        )
        .bind(at, actor, token, ...channelBinds, ...(target ? [target.framework_id, target.seq] : [])),
      // The rollback's own rows above cover the arms it stopped. An arm it left live is stopped here.
      db
        .prepare(
          `${AUDIT_INSERT} SELECT ?, ?, 'release.stopped', id, NULL FROM releases
           WHERE enabled = 1 AND experiment_id IN (${marked})`,
        )
        .bind(at, actor, token),
      db
        .prepare(
          `${AUDIT_INSERT} SELECT ?, ?, 'experiment.ended', id,
             json_object('name', name, 'outcome', 'none', 'winner', NULL, 'cause', 'rolled_back')
           FROM experiments WHERE op = ?`,
        )
        .bind(at, actor, token),
      db
        .prepare(
          `UPDATE releases SET enabled = 0, arm_lo = NULL, arm_hi = NULL, updated_at = ?
           WHERE experiment_id IN (${marked}) AND (enabled = 1 OR arm_lo IS NOT NULL)`,
        )
        .bind(at, token),
    ) - 4
  const results = await db.batch(statements)
  let endedExperiments: { id: string; name: string }[] = []
  if ((results[claim]?.meta.changes ?? 0) > 0) {
    endedExperiments = (
      await db
        .prepare('SELECT id, name FROM experiments WHERE op = ? ORDER BY started_at')
        .bind(token)
        .all<{ id: string; name: string }>()
    ).results
  }
  // The arms an ended experiment left live and this stopped count too: one `release.stopped` row each.
  const disabled = (results[1]?.meta.changes ?? 0) + (results[claim + 1]?.meta.changes ?? 0)
  return { disabled, enabledId: 'to' in mode ? mode.to : null, endedExperiments }
}
