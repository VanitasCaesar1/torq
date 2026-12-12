// Experiments (experiments.md): Start, Raise and End, and the reads of them. Every write is one batch that guards itself.
// The first statement claims the change on `experiments`, with the state and values the route read in its `WHERE`, and
// sets `op` to a new token. Every other statement applies only while that token is on the row. When the claim changed
// nothing, the others change nothing, and the route answers 409 `conflict`. The device Worker and the console Worker
// both import this file, so it must never import sign-in code or anything from the console.
import { isRecord, type Experiment, type Platform } from 'torq-protocol'
import { randomToken } from './encoding'
import { HttpError, badRequest } from './http'
import {
  AUDIT_INSERT,
  experimentWords,
  isPercent,
  previousRelease,
  releaseById,
  runningExperimentOn,
  type ChannelKey,
  type ReleaseRow,
} from './releases'

/** The first schema number that has the experiments table. The console refuses Start and Raise below it. */
export const EXPERIMENTS_SCHEMA = 12

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/

export interface ExperimentRow {
  id: string
  app_id: string
  platform: Platform
  channel: string
  framework_id: string
  framework: string
  name: string
  state: 'running' | 'ended'
  percent: number
  weights: string
  outcome: 'winner' | 'none' | null
  winner_release_id: string | null
  op: string
  created_by: string
  started_at: string
  ended_at: string | null
  ended_by: string | null
}

interface Weight {
  releaseId: string
  weight: number
}

const weightsOf = (row: ExperimentRow): Weight[] => JSON.parse(row.weights) as Weight[]

/** The experiments' arms' labels and flags, one read for any number of experiments. */
async function hydrate(db: D1Database, rows: ExperimentRow[]): Promise<Experiment[]> {
  const ids = rows.flatMap((row) => weightsOf(row).map((w) => w.releaseId))
  const { results } =
    ids.length === 0
      ? { results: [] }
      : await db
          .prepare(`SELECT r.id, r.label, r.enabled, r.paused FROM json_each(?) j JOIN releases r ON r.id = j.value`)
          .bind(JSON.stringify(ids))
          .all<{ id: string; label: number | null; enabled: number; paused: number }>()
  const byId = new Map(results.map((r) => [r.id, r]))
  return rows.map((row) => ({
    id: row.id,
    appId: row.app_id,
    platform: row.platform,
    channel: row.channel,
    frameworkId: row.framework_id,
    name: row.name,
    state: row.state,
    percent: row.percent,
    arms: weightsOf(row).map(({ releaseId, weight }) => {
      const arm = byId.get(releaseId)
      return { releaseId, label: arm?.label ?? null, weight, enabled: arm?.enabled === 1, paused: arm?.paused === 1 }
    }),
    outcome: row.outcome,
    winnerReleaseId: row.winner_release_id,
    createdBy: row.created_by,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    endedBy: row.ended_by,
  }))
}

export const experimentRowById = (db: D1Database, id: string): Promise<ExperimentRow | null> =>
  db.prepare('SELECT * FROM experiments WHERE id = ?').bind(id).first<ExperimentRow>()

/** The experiment with this id, with its arms, or null. */
export async function getExperiment(db: D1Database, id: string): Promise<Experiment | null> {
  const row = await experimentRowById(db, id)
  return row ? ((await hydrate(db, [row]))[0] ?? null) : null
}

/** An experiment that must exist: 404 `experiment_not_found` otherwise. */
export async function requireExperiment(db: D1Database, id: string): Promise<ExperimentRow> {
  const row = await experimentRowById(db, id)
  if (!row) throw new HttpError('experiment_not_found', 'no such experiment')
  return row
}

export interface ExperimentFilter {
  appId: string
  channel: string
  platform?: Platform
  name?: string
  running?: boolean
}

/** A channel's experiments, newest first, at most 50. */
export async function listExperiments(db: D1Database, filter: ExperimentFilter): Promise<Experiment[]> {
  const where = ['app_id = ?', 'channel = ?']
  const binds: unknown[] = [filter.appId, filter.channel]
  if (filter.platform) {
    where.push('platform = ?')
    binds.push(filter.platform)
  }
  if (filter.name) {
    where.push('name = ?')
    binds.push(filter.name)
  }
  if (filter.running) where.push("state = 'running'")
  const { results } = await db
    .prepare(`SELECT * FROM experiments WHERE ${where.join(' AND ')} ORDER BY started_at DESC, rowid DESC LIMIT 50`)
    .bind(...binds)
    .all<ExperimentRow>()
  return hydrate(db, results)
}

const label = (n: number | null): string => (n === null ? '?' : `v${n}`)

/** The arms of a row, with their releases, in `seq` order (the order of `weights`). */
export async function armRows(db: D1Database, row: ExperimentRow): Promise<ReleaseRow[]> {
  const { results } = await db
    .prepare('SELECT r.* FROM json_each(?) j JOIN releases r ON r.id = j.value ORDER BY r.seq')
    .bind(JSON.stringify(weightsOf(row).map((w) => w.releaseId)))
    .all<ReleaseRow>()
  return results
}

// ---- Start -------------------------------------------------------------------------------------------------------

export interface StartInput extends ChannelKey {
  name: string
  arms: string[]
  split?: number[]
  percent?: number
}

/** Checks a Start body. Weights and percent are checked again against the arms in `startExperiment`. */
export function parseStartBody(body: unknown): StartInput {
  if (!isRecord(body)) throw badRequest('body must be an object')
  const { appId, platform, channel, name, arms, split, percent } = body
  if (typeof appId !== 'string' || typeof channel !== 'string' || (platform !== 'ios' && platform !== 'android')) {
    throw badRequest('appId, platform and channel are required')
  }
  if (typeof name !== 'string' || !NAME.test(name)) {
    throw badRequest('name must be 1 to 40 characters of a-z, 0-9 and -, starting with a letter or digit')
  }
  if (!Array.isArray(arms) || arms.some((arm) => typeof arm !== 'string' || arm === '')) {
    throw badRequest('arms must be a list of release ids or labels')
  }
  if (split !== undefined && !Array.isArray(split)) throw badRequest('split must be a list of numbers')
  if (percent !== undefined && typeof percent !== 'number') throw badRequest('percent must be a number')
  return {
    appId,
    platform,
    channel,
    name,
    arms: arms as string[],
    ...(split === undefined ? {} : { split: split as number[] }),
    ...(percent === undefined ? {} : { percent }),
  }
}

/** The default split: even, with the remainder on the first arm (34, 33, 33). */
export function evenSplit(count: number): number[] {
  const base = Math.floor(100 / count)
  return Array.from({ length: count }, (_, i) => (i === 0 ? 100 - base * (count - 1) : base))
}

const refuse = (message: string) => new HttpError('experiment_arms', message)

/** One release by id or by label (`v21` or `21`) on the channel. */
async function findRelease(db: D1Database, channel: ChannelKey, ref: string): Promise<ReleaseRow> {
  const labelled = /^v?(\d+)$/.exec(ref)
  const row = await db
    .prepare(
      'SELECT * FROM releases WHERE app_id = ? AND platform = ? AND channel = ? AND (id = ? OR label = ?) ORDER BY id = ? DESC LIMIT 1',
    )
    .bind(channel.appId, channel.platform, channel.channel, ref, labelled ? Number(labelled[1]) : -1, ref)
    .first<ReleaseRow>()
  if (!row) throw new HttpError('not_found', `no release ${ref} on ${channel.platform} ${channel.channel}`)
  return row
}

function criticalOf(manifest: string): boolean {
  try {
    return (JSON.parse(manifest) as { critical?: unknown }).critical === true
  } catch {
    return false
  }
}

/** The warning for binaries whose `min_seq` lies between the arms' `seq`s, or null. */
async function minSeqWarning(db: D1Database, arms: ReleaseRow[]): Promise<string | null> {
  const lowest = arms[0] as ReleaseRow
  const highest = arms[arms.length - 1] as ReleaseRow
  const { results } = await db
    .prepare(
      `SELECT binary_version, min_seq, launched FROM binaries
       WHERE app_id = ? AND platform = ? AND framework_id = ? AND min_seq >= ? AND min_seq < ?
       ORDER BY first_seen, binary_version`,
    )
    .bind(lowest.app_id, lowest.platform, lowest.framework_id, lowest.seq, highest.seq)
    .all<{ binary_version: string; min_seq: number; launched: number }>()
  if (results.length === 0) return null
  const list = (rows: ReleaseRow[]) => rows.map((r) => label(r.label)).join(' and ')
  return results
    .map(({ binary_version, min_seq, launched }) => {
      const missed = arms.filter((arm) => arm.seq <= min_seq)
      const reached = arms.filter((arm) => arm.seq > min_seq)
      const last = missed[missed.length - 1] as ReleaseRow
      // A build not launched yet got its floor from a registration, not from a launch.
      const when = launched === 1 ? 'first seen' : 'registered'
      return `Store build ${binary_version} was ${when} after ${label(last.label)} was published: its devices can get ${list(reached)} but not ${list(missed)}. The split check will show the skew.`
    })
    .join(' ')
}

/**
 * Starts an experiment: two or three stopped releases become arms with ranges of 0 to 100, in `seq` order. Weights pair
 * with `arms` in the order given; the arms and their weights are then ordered by `seq`. Every refusal comes before the
 * write. The write is one guarded batch, and it also checks that the arms are still stopped and free and that no
 * enabled release has appeared above them, so a publish or a resume that raced it never ends up in front of the arms.
 */
export async function startExperiment(
  db: D1Database,
  actor: string,
  now: Date,
  input: StartInput,
): Promise<{ experiment: Experiment; warning: string | null }> {
  const { name } = input
  if (input.arms.length < 2 || input.arms.length > 3) throw refuse('an experiment has two or three arms')
  if (new Set(input.arms).size !== input.arms.length) throw refuse('an arm is named twice')
  const percent = input.percent ?? 100
  if (!isPercent(percent)) throw new HttpError('experiment_split', 'percent must be an integer from 1 to 100')
  const split = input.split ?? evenSplit(input.arms.length)
  if (
    split.length !== input.arms.length ||
    split.some((w) => !Number.isInteger(w) || w < 1) ||
    split.reduce((a, b) => a + b, 0) !== 100
  ) {
    throw new HttpError('experiment_split', 'split needs one whole number from 1 per arm, adding up to 100')
  }

  const found = await Promise.all(input.arms.map((ref) => findRelease(db, input, ref)))
  if (new Set(found.map((r) => r.id)).size !== found.length) throw refuse('an arm is named twice')
  const paired = found.map((release, i) => ({ release, weight: split[i] as number }))
  paired.sort((a, b) => a.release.seq - b.release.seq)
  const arms = paired.map((p) => p.release)
  const first = arms[0] as ReleaseRow

  const live = arms.filter((r) => r.enabled === 1)
  if (live.length > 0) throw refuse(`${live.map((r) => label(r.label)).join(', ')} must be stopped first`)
  const taken = arms.filter((r) => r.experiment_id !== null)
  if (taken.length > 0) {
    throw refuse(`${taken.map((r) => label(r.label)).join(', ')} already belongs to an experiment`)
  }
  if (arms.some((r) => r.framework_id !== first.framework_id || r.framework !== first.framework)) {
    throw refuse('the arms are for different framework ids')
  }
  if (new Set(arms.map((r) => criticalOf(r.manifest))).size > 1) {
    throw refuse(
      'the arms differ on critical: one would apply at once and another at the next launch. Publish them all with or without --critical',
    )
  }
  const { results: run } = await db
    .prepare(
      `SELECT DISTINCT release_id FROM stats WHERE event = 'downloaded' AND release_id IN (SELECT value FROM json_each(?))`,
    )
    .bind(JSON.stringify(arms.map((r) => r.id)))
    .all<{ release_id: string }>()
  if (run.length > 0) {
    const ids = new Set(run.map((r) => r.release_id))
    throw refuse(
      `${arms
        .filter((r) => ids.has(r.id))
        .map((r) => label(r.label))
        .join(', ')} has already been run by a device. Publish it again as a new release`,
    )
  }
  const newer = await db
    .prepare(
      `SELECT label FROM releases WHERE app_id = ? AND platform = ? AND channel = ? AND framework_id = ?
         AND enabled = 1 AND seq > ? ORDER BY seq LIMIT 1`,
    )
    .bind(first.app_id, first.platform, first.channel, first.framework_id, first.seq)
    .first<{ label: number | null }>()
  if (newer) {
    throw refuse(
      `${label(newer.label)} is live and newer than ${label(first.label)}: it would take the arms' devices first. Stop it, or publish the arms again`,
    )
  }
  const running = await runningExperimentOn(db, input, first.framework_id)
  if (running) {
    throw new HttpError('experiment_running', `${experimentWords(running)} is already running on this framework id`)
  }
  const sameName = await db
    .prepare(
      "SELECT 1 AS found FROM experiments WHERE app_id = ? AND platform = ? AND channel = ? AND name = ? AND state = 'running'",
    )
    .bind(input.appId, input.platform, input.channel, name)
    .first()
  if (sameName) throw new HttpError('experiment_running', `an experiment named ${name} is already running`)

  const warning = await minSeqWarning(db, arms)

  const id = randomToken(12)
  const op = randomToken(12)
  const at = now.toISOString()
  const weights = paired.map((p) => ({ releaseId: p.release.id, weight: p.weight }))
  const guard = 'EXISTS (SELECT 1 FROM experiments WHERE id = ? AND op = ?)'
  const armIds = arms.map((r) => r.id)
  const claim = db
    .prepare(
      `INSERT INTO experiments (id, app_id, platform, channel, framework_id, framework, name, state, percent, weights, op,
         created_by, started_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM experiments WHERE app_id = ? AND platform = ? AND channel = ?
           AND state = 'running' AND (framework_id = ? OR name = ?))
         AND NOT EXISTS (SELECT 1 FROM releases WHERE app_id = ? AND platform = ? AND channel = ? AND framework_id = ?
           AND enabled = 1 AND seq > ?)
         AND (SELECT COUNT(*) FROM releases WHERE id IN (SELECT value FROM json_each(?))
           AND enabled = 0 AND experiment_id IS NULL) = ?`,
    )
    .bind(
      id,
      first.app_id,
      first.platform,
      first.channel,
      first.framework_id,
      first.framework,
      name,
      percent,
      JSON.stringify(weights),
      op,
      actor,
      at,
      first.app_id,
      first.platform,
      first.channel,
      first.framework_id,
      name,
      first.app_id,
      first.platform,
      first.channel,
      first.framework_id,
      first.seq,
      JSON.stringify(armIds),
      arms.length,
    )
  const statements: D1PreparedStatement[] = [claim]
  let lo = 0
  for (const { release, weight } of paired) {
    const hi = lo + weight
    statements.push(
      db
        .prepare(
          `${AUDIT_INSERT} SELECT ?, ?, 'release.enabled', id, json_object('percent', CAST(? AS INTEGER)) FROM releases
           WHERE id = ? AND ${guard}`,
        )
        .bind(at, actor, percent, release.id, id, op),
      db
        .prepare(
          `UPDATE releases SET experiment_id = ?, arm_lo = ?, arm_hi = ?, rollout_percent = ?, enabled = 1, paused = 0,
             updated_at = ? WHERE id = ? AND ${guard}`,
        )
        .bind(id, lo, hi, percent, at, release.id, id, op),
    )
    lo = hi
  }
  statements.push(
    db
      .prepare(
        `${AUDIT_INSERT} SELECT ?, ?, 'experiment.started', id,
           json_object('name', name, 'arms', json(?), 'split', json(?), 'percent', percent)
         FROM experiments WHERE id = ? AND op = ?`,
      )
      .bind(at, actor, JSON.stringify(armIds), JSON.stringify(weights.map((w) => w.weight)), id, op),
  )
  let results
  try {
    results = await db.batch(statements)
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed: experiments\./i.test(error.message)) {
      throw new HttpError('conflict', 'another experiment started first; reload and try again')
    }
    throw error
  }
  if (results[0]?.meta.changes === 0) {
    throw new HttpError('conflict', 'the releases or the channel changed while the experiment was starting; try again')
  }
  const experiment = await getExperiment(db, id)
  if (!experiment) throw new Error('experiment missing after insert')
  return { experiment, warning }
}

// ---- Raise -------------------------------------------------------------------------------------------------------

/** The `percent` of a Raise body. */
export function parseRaiseBody(body: unknown): number {
  if (!isRecord(body)) throw badRequest('body must be an object')
  if (typeof body.percent !== 'number') throw badRequest('percent must be a number')
  if (!isPercent(body.percent)) throw new HttpError('experiment_split', 'percent must be an integer from 1 to 100')
  return body.percent
}

/**
 * Raises a running experiment's percent, and every arm's `rollout_percent` with it, paused and stopped arms included, so
 * a resumed arm is never behind. An equal percent writes nothing; a lower one is `rollout_decrease`.
 */
export async function raiseExperiment(
  db: D1Database,
  actor: string,
  now: Date,
  id: string,
  percent: number,
): Promise<{ experiment: Experiment }> {
  const row = await requireExperiment(db, id)
  if (row.state !== 'running') throw new HttpError('conflict', `experiment ${row.name} has ended`)
  if (percent < row.percent) throw new HttpError('rollout_decrease', 'percent may only increase')
  if (percent === row.percent) return { experiment: (await getExperiment(db, id)) as Experiment }

  const at = now.toISOString()
  const op = randomToken(12)
  const guard = 'EXISTS (SELECT 1 FROM experiments WHERE id = ? AND op = ?)'
  const results = await db.batch([
    db
      .prepare(
        "UPDATE experiments SET percent = ?, op = ? WHERE id = ? AND state = 'running' AND op = ? AND percent = ?",
      )
      .bind(percent, op, id, row.op, row.percent),
    db
      .prepare(
        `${AUDIT_INSERT} SELECT ?, ?, 'release.rollout', id, json_object('from', rollout_percent, 'to', CAST(? AS INTEGER)) FROM releases
         WHERE experiment_id = ? AND rollout_percent < ? AND ${guard}`,
      )
      .bind(at, actor, percent, id, percent, id, op),
    db
      .prepare(
        `UPDATE releases SET rollout_percent = ?, updated_at = ? WHERE experiment_id = ? AND rollout_percent < ? AND ${guard}`,
      )
      .bind(percent, at, id, percent, id, op),
    db
      .prepare(
        `${AUDIT_INSERT} SELECT ?, ?, 'experiment.raised', id, json_object('from', CAST(? AS INTEGER), 'to', percent) FROM experiments
         WHERE id = ? AND op = ?`,
      )
      .bind(at, actor, row.percent, id, op),
  ])
  if (results[0]?.meta.changes === 0) {
    throw new HttpError('conflict', `experiment ${row.name} changed; reload and try again`)
  }
  return { experiment: (await getExperiment(db, id)) as Experiment }
}

// ---- End ---------------------------------------------------------------------------------------------------------

export type EndInput = { winner: string } | { none: true; rollback?: boolean }

/** Checks an End body: exactly one of `winner` and `none`. */
export function parseEndBody(body: unknown): EndInput {
  if (!isRecord(body)) throw badRequest('body must be an object')
  const { winner, none, rollback } = body
  if ((winner === undefined) === (none === undefined)) throw badRequest('give exactly one of winner and none')
  if (rollback !== undefined && rollback !== true) throw badRequest('rollback must be true')
  if (winner !== undefined) {
    if (typeof winner !== 'string' || winner === '') throw badRequest('winner must be a release id or label')
    if (rollback !== undefined) throw badRequest('rollback goes with none')
    return { winner }
  }
  if (none !== true) throw badRequest('none must be true')
  return { none: true, ...(rollback === true ? { rollback: true } : {}) }
}

export interface EndAnswer {
  experiment: Experiment
  stopped: { id: string; label: number | null }[]
  next: { id: string; label: number | null } | 'embedded'
}

/**
 * Ends a running experiment.
 *
 * - With a winner (an arm that is enabled and not paused): the winner keeps its `rollout_percent` and gets the range 0 to
 *   100, so devices already on it keep it, devices of the losing arms move to it, and it rolls out like any release. The
 *   losers are stopped and lose their range.
 * - With none: every arm is stopped and loses its range, whatever its state. `rollback` records that a rollback did it.
 *
 * `stopped` names the arms that were live, and `next` the winner, or the release the devices go back to.
 */
export async function endExperiment(
  db: D1Database,
  actor: string,
  now: Date,
  id: string,
  input: EndInput,
): Promise<EndAnswer> {
  const row = await requireExperiment(db, id)
  if (row.state !== 'running') throw new HttpError('conflict', `experiment ${row.name} has ended`)
  const arms = await armRows(db, row)

  let winner: ReleaseRow | null = null
  if ('winner' in input) {
    const ref = input.winner
    const labelled = /^v?(\d+)$/.exec(ref)
    winner = arms.find((a) => a.id === ref || (labelled !== null && a.label === Number(labelled[1]))) ?? null
    if (!winner) throw new HttpError('experiment_winner', `${ref} is not an arm of experiment ${row.name}`)
    if (winner.enabled !== 1) {
      throw new HttpError('experiment_winner', `${label(winner.label)} is stopped; it can not be the winner`)
    }
    if (winner.paused === 1) {
      throw new HttpError(
        'experiment_winner',
        `${label(winner.label)} is paused; unpause it first to pick it as the winner`,
      )
    }
  }
  const losers = arms.filter((a) => a.id !== winner?.id)
  const cause = 'none' in input ? (input.rollback ? 'rolled_back' : 'ended') : null

  const at = now.toISOString()
  const op = randomToken(12)
  const guard = 'EXISTS (SELECT 1 FROM experiments WHERE id = ? AND op = ?)'
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE experiments SET state = 'ended', outcome = ?, winner_release_id = ?, ended_at = ?, ended_by = ?, op = ?
         WHERE id = ? AND state = 'running' AND op = ?${
           winner ? ' AND (SELECT COUNT(*) FROM releases WHERE id = ? AND enabled = 1 AND paused = 0) = 1' : ''
         }`,
      )
      .bind(winner ? 'winner' : 'none', winner?.id ?? null, at, actor, op, id, row.op, ...(winner ? [winner.id] : [])),
  ]
  for (const loser of losers) {
    statements.push(
      db
        .prepare(
          `${AUDIT_INSERT} SELECT ?, ?, 'release.stopped', id, NULL FROM releases WHERE id = ? AND enabled = 1 AND ${guard}`,
        )
        .bind(at, actor, loser.id, id, op),
      db
        .prepare(
          `UPDATE releases SET enabled = 0, arm_lo = NULL, arm_hi = NULL, updated_at = ? WHERE id = ? AND ${guard}`,
        )
        .bind(at, loser.id, id, op),
    )
  }
  if (winner) {
    statements.push(
      db
        .prepare(`UPDATE releases SET arm_lo = 0, arm_hi = 100, updated_at = ? WHERE id = ? AND ${guard}`)
        .bind(at, winner.id, id, op),
    )
  }
  statements.push(
    db
      .prepare(
        `${AUDIT_INSERT} SELECT ?, ?, 'experiment.ended', id,
           json_object('name', name, 'outcome', outcome, 'winner', winner_release_id${cause ? ", 'cause', ?" : ''})
         FROM experiments WHERE id = ? AND op = ?`,
      )
      .bind(at, actor, ...(cause ? [cause] : []), id, op),
  )
  const results = await db.batch(statements)
  if (results[0]?.meta.changes === 0) {
    throw new HttpError('conflict', `experiment ${row.name} changed; reload and try again`)
  }

  let next: EndAnswer['next'] = 'embedded'
  if (winner) next = { id: winner.id, label: winner.label }
  else {
    const before = await previousRelease(db, arms[0] as ReleaseRow)
    const outside = before ? await releaseById(db, before.id) : null
    if (outside) next = { id: outside.id, label: outside.label }
  }
  return {
    experiment: (await getExperiment(db, id)) as Experiment,
    stopped: losers.filter((a) => a.enabled === 1).map((a) => ({ id: a.id, label: a.label })),
    next,
  }
}
