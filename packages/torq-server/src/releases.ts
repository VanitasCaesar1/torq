// Release rules shared by the console's routes and the device Worker's admin routes: what state a release is in, which
// release is the previous one, and the writes (raise, pause, unpause, stop, re-enable, roll back) with their audit
// rows. The device Worker imports this file, so it must never import sign-in code or anything from the console.
import type { DashRelease, Platform, ReleaseState } from 'torq-protocol'
import { HttpError } from './http'

export interface ReleaseRow {
  seq: number
  id: string
  app_id: string
  platform: Platform
  channel: string
  framework_id: string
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
}

/** What `pickPrevious` needs of a release: where it is, and where it sits in the order. */
export interface Positioned {
  seq: number
  app_id: string
  platform: string
  channel: string
  framework_id: string
  enabled: number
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

export function toDashRelease(row: ReleaseRow): DashRelease {
  return {
    seq: row.seq,
    id: row.id,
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
  }
}

/**
 * The previous release (dashboard.md, Terms): among the candidates on the same app, platform, channel and framework id
 * that are enabled and have a lower `seq`, the one with the highest `seq`, or null.
 *
 * A stopped release is skipped, because a stopped release is usually a bad one and a bad baseline flatters. A paused
 * one is used. Another framework id is another binary, so it is no fair comparison. The embedded bundle is never a
 * candidate: it has no `releases` row. This is the pure rule; `previousRelease` is the same rule as a query.
 */
export function pickPrevious<C extends Positioned>(release: Positioned, candidates: readonly C[]): C | null {
  let best: C | null = null
  for (const candidate of candidates) {
    if (
      candidate.app_id === release.app_id &&
      candidate.platform === release.platform &&
      candidate.channel === release.channel &&
      candidate.framework_id === release.framework_id &&
      candidate.enabled === 1 &&
      candidate.seq < release.seq &&
      (best === null || candidate.seq > best.seq)
    ) {
      best = candidate
    }
  }
  return best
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
     AND seq < ?
   ORDER BY seq DESC LIMIT 1`

/**
 * `pickPrevious` as two reads of `releases_target_v2`: the newest unpaused and the newest paused enabled release below
 * this one, then the higher of the two. One index entry each, however long the channel's history is.
 */
export async function previousRelease(db: D1Database, release: Positioned): Promise<PreviousRow | null> {
  const bind = (paused: 0 | 1) =>
    db
      .prepare(PREVIOUS_SQL(paused))
      .bind(release.app_id, release.platform, release.channel, release.framework_id, release.seq)
  const [unpaused, paused] = await db.batch<PreviousRow>([bind(0), bind(1)])
  const rows = [unpaused?.results[0], paused?.results[0]].filter((row): row is PreviousRow => row !== undefined)
  return rows.sort((a, b) => b.seq - a.seq)[0] ?? null
}

// ---- Writes -------------------------------------------------------------------------------------------------------
//
// Every write is one `batch`, so a change and its audit row land together or not at all. An audit row is an
// `INSERT … SELECT … FROM releases WHERE <the update's own conditions>` that runs just before the update. It sees the
// state the update is about to change, so it writes a row only when the update will change something, and it can
// record the value that was replaced (`from`) however many requests race.

/** The percentage rule the admin API has always had. */
export function isPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 100
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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
  if (!isRecord(body)) throw new HttpError('invalid_request', 'body must be an object')
  const { rolloutPercent, enabled, paused } = body
  if (rolloutPercent !== undefined && !isPercent(rolloutPercent)) {
    throw new HttpError('invalid_request', 'rolloutPercent must be an integer from 1 to 100')
  }
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    throw new HttpError('invalid_request', 'enabled must be a boolean')
  }
  if (paused !== undefined && typeof paused !== 'boolean') {
    throw new HttpError('invalid_request', 'paused must be a boolean')
  }
  const given = [rolloutPercent, enabled, paused].filter((value) => value !== undefined).length
  if (given === 0) throw new HttpError('invalid_request', 'nothing to change')
  if (options.single && given > 1) {
    throw new HttpError('invalid_request', 'change one of rolloutPercent, paused and enabled per request')
  }
  return {
    ...(rolloutPercent === undefined ? {} : { rolloutPercent }),
    ...(enabled === undefined ? {} : { enabled }),
    ...(paused === undefined ? {} : { paused }),
  }
}

/** Where a rollback acts: the app, platform and channel. */
export interface ChannelKey {
  appId: string
  platform: Platform
  channel: string
}

export function parseChannelKey(body: unknown): ChannelKey {
  if (!isRecord(body)) throw new HttpError('invalid_request', 'body must be an object')
  const { appId, platform, channel } = body
  if (typeof appId !== 'string' || typeof channel !== 'string' || (platform !== 'ios' && platform !== 'android')) {
    throw new HttpError('invalid_request', 'appId, platform and channel are required')
  }
  return { appId, platform, channel }
}

const AUDIT_INSERT = 'INSERT INTO audit (at, actor, action, target, detail)'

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
  const row = await db.prepare('SELECT * FROM releases WHERE id = ?').bind(id).first<ReleaseRow>()
  if (!row) throw new HttpError('not_found', 'no such release')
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
  const write = (
    action: string,
    detail: { sql: string; binds: unknown[] },
    set: { sql: string; binds: unknown[] },
    where: { sql: string; binds: unknown[] },
  ): number => {
    statements.push(
      db
        .prepare(`${AUDIT_INSERT} SELECT ?, ?, '${action}', id, ${detail.sql} FROM releases WHERE ${where.sql}`)
        .bind(at, actor, ...detail.binds, ...where.binds),
      db
        .prepare(`UPDATE releases SET ${set.sql}, updated_at = ? WHERE ${where.sql}`)
        .bind(...set.binds, at, ...where.binds),
    )
    return statements.length - 1
  }
  const percent = { sql: "json_object('percent', rollout_percent)", binds: [] }

  let raise = -1
  if (rolloutPercent !== undefined) {
    raise = write(
      'release.rollout',
      { sql: "json_object('from', rollout_percent, 'to', ?)", binds: [rolloutPercent] },
      { sql: 'rollout_percent = ?', binds: [rolloutPercent] },
      { sql: 'id = ? AND rollout_percent < ?', binds: [id, rolloutPercent] },
    )
  }
  if (enabled === false) {
    write(
      'release.stopped',
      { sql: 'NULL', binds: [] },
      { sql: 'enabled = 0', binds: [] },
      { sql: `id = ? AND enabled = 1${guard}`, binds: [id, ...guardBind] },
    )
  } else if (enabled === true) {
    const live = paused === undefined ? 'enabled = 0 OR paused = 1' : 'enabled = 0'
    write(
      'release.enabled',
      percent,
      { sql: 'enabled = 1, paused = 0', binds: [] },
      { sql: `id = ? AND (${live})${guard}`, binds: [id, ...guardBind] },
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

  const updated = await db.prepare('SELECT * FROM releases WHERE id = ?').bind(id).first<ReleaseRow>()
  if (!updated) throw new Error('release missing after update')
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
  also: { sql: string; binds: unknown[] },
): D1PreparedStatement[] {
  const where = `id = ? AND enabled = 1 AND paused = 0 AND ${also.sql}`
  const binds = [id, ...also.binds]
  return [
    db
      .prepare(
        `${AUDIT_INSERT} SELECT ?, ?, 'release.paused', id, json_object('percent', rollout_percent) FROM releases WHERE ${where}`,
      )
      .bind(at, actor, ...binds),
    db.prepare(`UPDATE releases SET paused = 1, updated_at = ? WHERE ${where}`).bind(at, ...binds),
  ]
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
}

/**
 * Rolls a channel back, in one batch with its audit rows.
 *
 * - `to`: an `effect: stopped` row for each release it stops (the target of each is that release), then an
 *   `effect: enabled` row for the release it makes live, which is written only if that release was stopped or paused.
 *   A release made live by this is unpaused too.
 * - `embedded`: the same stopped rows, with `to: embedded`.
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
    const [, stop] = await db.batch([
      db
        .prepare(`${AUDIT_INSERT} SELECT ?, ?, 'release.stopped', id, NULL FROM releases WHERE id = ? AND enabled = 1`)
        .bind(at, actor, newest.id),
      db.prepare('UPDATE releases SET enabled = 0, updated_at = ? WHERE id = ? AND enabled = 1').bind(at, newest.id),
    ])
    if (stop?.meta.changes === 0) throw new HttpError('conflict', 'the newest release changed; reload and try again')
    return { disabled: 1, enabledId: null }
  }

  const to = 'to' in mode ? mode.to : 'embedded'
  let above = ''
  const aboveBinds: unknown[] = []
  let target: { seq: number } | null = null
  if ('to' in mode) {
    target = await db
      .prepare(`SELECT seq FROM releases WHERE id = ? AND ${onChannel}`)
      .bind(mode.to, ...channelBinds)
      .first<{ seq: number }>()
    if (!target) throw new HttpError('not_found', 'no such release on this channel and platform')
    above = ' AND seq > ?'
    aboveBinds.push(target.seq)
  }
  const stopWhere = `${onChannel}${above} AND enabled = 1`
  const statements = [
    db
      .prepare(
        `${AUDIT_INSERT} SELECT ?, ?, 'release.rollback', id, json_object('to', ?, 'effect', 'stopped')
         FROM releases WHERE ${stopWhere}`,
      )
      .bind(at, actor, to, ...channelBinds, ...aboveBinds),
    db
      .prepare(`UPDATE releases SET enabled = 0, updated_at = ? WHERE ${stopWhere}`)
      .bind(at, ...channelBinds, ...aboveBinds),
  ]
  if ('to' in mode) {
    // Rolling back to a release makes it live, so a paused one is unpaused too.
    const change = 'id = ? AND (enabled = 0 OR paused = 1)'
    statements.push(
      db
        .prepare(
          `${AUDIT_INSERT} SELECT ?, ?, 'release.rollback', id, json_object('to', ?, 'effect', 'enabled')
           FROM releases WHERE ${change}`,
        )
        .bind(at, actor, mode.to, mode.to),
      db.prepare(`UPDATE releases SET enabled = 1, paused = 0, updated_at = ? WHERE ${change}`).bind(at, mode.to),
    )
  }
  const results = await db.batch(statements)
  return { disabled: results[1]?.meta.changes ?? 0, enabledId: 'to' in mode ? mode.to : null }
}
