// Batches (notifications.md, sections 3 and 5): the state of a `batch` step. One run per (workflow, recipient, key)
// opens the batch and owns it; later runs add their activity and exit. When the window ends or `maxItems` activities
// have joined, the owner runs the steps after the batch with a digest of them.
//
// A batch lives in one `notify_batches` row, so it survives a restart from the database alone. The row is deleted when
// the batch closes: whoever closes it (the owner at `closes_at`, or the joiner that fills it) hands what it held to the
// owner, in the owner's `extra.batch.handed`. A joined run keeps `extra.joined = { key, opened }`, so cancelling it
// finds its batch again; `opened` tells a batch from a later one with the same key.
//
// Everything here runs inside the caller's transaction and never awaits.
import type { Database } from 'bun:sqlite'

/** Activities a template sees. */
export const SHOWN = 10
/** The first `SHOWN` and the last `SHOWN` activities are kept; the ones between are only counted. */
const KEPT = SHOWN * 2
/** Strings of an activity's data are cut to this many characters (Knock does the same). */
const CUT = 256
/** Nesting kept in an activity's data; deeper values are dropped. */
const DEPTH = 8

/** One run's contribution: its run id, its trigger's `actor` and its trigger's data. */
export interface Activity {
  run: string
  actor: string | null
  data: Record<string, unknown>
}

/** What a closed batch hands its owner. */
export interface Handed {
  activities: Activity[]
  total: number
  /** Every distinct actor, in order of arrival, with how many activities name it. */
  actors: [string, number][]
}

/** The state an owner (and a joined run) keeps in its `extra`. */
export interface OwnerState {
  /** The batch step's position in the program. */
  step: number
  key: string
  /**
   * `first`: the owner is running the steps after the batch for its own trigger (`sendFirst`). `final`: it is waiting
   * for the batch to close, or about to read it. `digest`: it is running the steps with the digest.
   */
  phase: 'first' | 'final' | 'digest'
  /** True when the owner's own activity is in the batch (no `sendFirst`, or a joiner that took the batch over). */
  own: boolean
  /** What the steps after the batch see. */
  scope?: BatchScope
  handed?: Handed
}

export interface BatchScope {
  activities: Record<string, unknown>[]
  total_activities: number
  actors: string[]
  total_actors: number
}

export interface JoinedState {
  key: string
  opened: string
}

export interface BatchRow {
  app_id: string
  workflow_key: string
  recipient: string
  batch_key: string
  run_id: string
  opened_at: string
  closes_at: string
  total: number
  activities: string | null
  actors: string | null
}

/** The runs a batch changed outside the one being advanced, so the engine reads them again before advancing them. */
export type Touched = Set<string> | undefined

const cut = (value: unknown, depth: number): unknown => {
  if (typeof value === 'string') return value.length > CUT ? value.slice(0, CUT) : value
  if (depth >= DEPTH) return undefined
  if (Array.isArray(value)) return value.map((item) => cut(item, depth + 1) ?? null)
  if (typeof value === 'object' && value !== null) {
    const made: Record<string, unknown> = {}
    for (const [name, item] of Object.entries(value)) {
      const kept = cut(item, depth + 1)
      if (kept !== undefined) made[name] = kept
    }
    return made
  }
  return value
}

/** The activity a run adds: its trigger's data, with long strings cut. */
export function activityOf(db: Database, runId: string, triggerId: string, data: Record<string, unknown>): Activity {
  const trigger = db.query('SELECT activity_actor FROM notify_triggers WHERE id = ?').get(triggerId) as {
    activity_actor: string | null
  } | null
  return { run: runId, actor: trigger?.activity_actor ?? null, data: cut(data, 0) as Record<string, unknown> }
}

/** What a template reads an activity as: the data's own fields, and `actor` unless the data has one. */
const viewOf = (activity: Activity): Record<string, unknown> =>
  activity.actor === null || 'actor' in activity.data
    ? { ...activity.data }
    : { ...activity.data, actor: activity.actor }

export function scopeOf(handed: Handed, render: 'first' | 'last'): BatchScope {
  const shown = render === 'first' ? handed.activities.slice(0, SHOWN) : handed.activities.slice(-SHOWN)
  return {
    activities: shown.map(viewOf),
    total_activities: handed.total,
    actors: handed.actors.slice(0, SHOWN).map(([name]) => name),
    total_actors: handed.actors.length,
  }
}

/** The scope of a `sendFirst` owner's first pass: its own trigger alone. */
export const firstScope = (activity: Activity): BatchScope =>
  scopeOf({ activities: [activity], total: 1, actors: activity.actor === null ? [] : [[activity.actor, 1]] }, 'first')

interface Contents {
  list: Activity[]
  total: number
  actors: [string, number][]
}

const contentsOf = (row: BatchRow): Contents => ({
  list: JSON.parse(row.activities ?? '[]') as Activity[],
  total: row.total,
  actors: JSON.parse(row.actors ?? '[]') as [string, number][],
})

function addTo(contents: Contents, activity: Activity): void {
  contents.list.push(activity)
  // Past 20, the oldest of the last 10 goes: the first 10 and the newest 10 stay.
  if (contents.list.length > KEPT) contents.list.splice(SHOWN, 1)
  contents.total++
  if (activity.actor !== null) {
    const found = contents.actors.find(([name]) => name === activity.actor)
    if (found) found[1]++
    else contents.actors.push([activity.actor, 1])
  }
}

function removeFrom(contents: Contents, runId: string, actor: string | null): void {
  const at = contents.list.findIndex((activity) => activity.run === runId)
  if (at !== -1) contents.list.splice(at, 1)
  contents.total = Math.max(0, contents.total - 1)
  if (actor !== null) {
    const index = contents.actors.findIndex(([name]) => name === actor)
    const found = contents.actors[index]
    if (found) {
      found[1]--
      if (found[1] <= 0) contents.actors.splice(index, 1)
    }
  }
}

function write(db: Database, row: BatchRow, contents: Contents): void {
  db.query(
    `UPDATE notify_batches SET total = ?, activities = ?, actors = ?
     WHERE app_id = ? AND workflow_key = ? AND recipient = ? AND batch_key = ?`,
  ).run(
    contents.total,
    JSON.stringify(contents.list),
    JSON.stringify(contents.actors),
    row.app_id,
    row.workflow_key,
    row.recipient,
    row.batch_key,
  )
}

/**
 * Takes every activity of one actor out of an open batch, for an erasure: the activities kept, the total and the
 * actors list. An owner left with nothing in its batch finds it empty when the window ends.
 */
export function removeActor(db: Database, row: BatchRow, actor: string): void {
  const contents = contentsOf(row)
  const entry = contents.actors.find(([name]) => name === actor)
  if (!entry) return
  contents.total = Math.max(0, contents.total - entry[1])
  contents.actors = contents.actors.filter(([name]) => name !== actor)
  contents.list = contents.list.filter((activity) => activity.actor !== actor)
  write(db, row, contents)
}

export function batchRow(
  db: Database,
  appId: string,
  workflowKey: string,
  recipient: string,
  key: string,
): BatchRow | null {
  return db
    .query('SELECT * FROM notify_batches WHERE app_id = ? AND workflow_key = ? AND recipient = ? AND batch_key = ?')
    .get(appId, workflowKey, recipient, key) as BatchRow | null
}

/** Opens a batch owned by `runId`. `own` puts the owner's activity in it. */
export function openBatch(
  db: Database,
  run: { app_id: string; workflow_key: string; recipient: string; id: string },
  key: string,
  closesAtMs: number,
  nowMs: number,
  own: Activity | null,
): void {
  const contents: Contents = { list: [], total: 0, actors: [] }
  if (own !== null) addTo(contents, own)
  db.query(
    `INSERT INTO notify_batches (app_id, workflow_key, recipient, batch_key, run_id, opened_at, closes_at, total,
       activities, actors)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    run.app_id,
    run.workflow_key,
    run.recipient,
    key,
    run.id,
    new Date(nowMs).toISOString(),
    new Date(closesAtMs).toISOString(),
    contents.total,
    JSON.stringify(contents.list),
    JSON.stringify(contents.actors),
  )
}

/** Adds an activity to an open batch. Returns the new total. */
export function addActivity(db: Database, row: BatchRow, activity: Activity): number {
  const contents = contentsOf(row)
  addTo(contents, activity)
  write(db, row, contents)
  return contents.total
}

const ownerExtra = (extra: string | null): { batch?: OwnerState; joined?: JoinedState } & Record<string, unknown> =>
  JSON.parse(extra ?? '{}') as { batch?: OwnerState; joined?: JoinedState }

/** Deletes the row and hands its contents to the owner, who reads them when it next runs. */
export function closeBatch(db: Database, row: BatchRow, nowMs: number, touched: Touched): void {
  db.query('DELETE FROM notify_batches WHERE app_id = ? AND workflow_key = ? AND recipient = ? AND batch_key = ?').run(
    row.app_id,
    row.workflow_key,
    row.recipient,
    row.batch_key,
  )
  const contents = contentsOf(row)
  const owner = db.query('SELECT extra, state FROM notify_runs WHERE id = ?').get(row.run_id) as {
    extra: string | null
    state: string
  } | null
  if (!owner) return
  const extra = ownerExtra(owner.extra)
  if (!extra.batch) return
  extra.batch.handed = { activities: contents.list, total: contents.total, actors: contents.actors }
  const at = new Date(nowMs).toISOString()
  // An owner waiting for the window wakes now. One still in its first pass finds the digest when it gets there.
  if (owner.state === 'waiting' && extra.batch.phase === 'final') {
    db.query('UPDATE notify_runs SET extra = ?, wake_at = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(extra),
      at,
      at,
      row.run_id,
    )
  } else {
    db.query('UPDATE notify_runs SET extra = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(extra), at, row.run_id)
  }
  touched?.add(row.run_id)
}

/** Takes the closed batch's contents out of the row for an owner that finds the window over. */
export function takeBatch(db: Database, row: BatchRow): Handed {
  db.query('DELETE FROM notify_batches WHERE app_id = ? AND workflow_key = ? AND recipient = ? AND batch_key = ?').run(
    row.app_id,
    row.workflow_key,
    row.recipient,
    row.batch_key,
  )
  const contents = contentsOf(row)
  return { activities: contents.list, total: contents.total, actors: contents.actors }
}

const logEntry = (log: string | null, step: number, outcome: string, reason: string, at: string): string => {
  const entries = JSON.parse(log ?? '[]') as unknown[]
  entries.push({ step, outcome, reason, at })
  return JSON.stringify(entries.slice(-20))
}

/**
 * The owner of a batch has ended (failed, exited or been cancelled) or its own activity is gone. The oldest joined run
 * that is still waiting in the batch takes the batch over and sends the digest; with none left the batch is deleted.
 * `ownActivity` is true when the owner's activity is in the batch, and then it is taken out first.
 */
export function handOver(
  db: Database,
  row: BatchRow,
  owner: { id: string; actor: string | null },
  ownActivity: boolean,
  nowMs: number,
  touched: Touched,
): void {
  const contents = contentsOf(row)
  if (ownActivity) removeFrom(contents, owner.id, owner.actor)
  const at = new Date(nowMs).toISOString()
  if (contents.total <= 0) {
    db.query(
      'DELETE FROM notify_batches WHERE app_id = ? AND workflow_key = ? AND recipient = ? AND batch_key = ?',
    ).run(row.app_id, row.workflow_key, row.recipient, row.batch_key)
    return
  }
  for (const activity of contents.list) {
    if (activity.run === owner.id) continue
    const candidate = db
      .query("SELECT extra, log, step FROM notify_runs WHERE id = ? AND state = 'exited'")
      .get(activity.run) as { extra: string | null; log: string | null; step: number } | null
    if (!candidate) continue
    const extra = ownerExtra(candidate.extra)
    if (extra.joined?.opened !== row.opened_at) continue
    delete extra.joined
    extra.batch = { step: candidate.step, key: row.batch_key, phase: 'final', own: true }
    const wake = Math.max(nowMs, Date.parse(row.closes_at))
    db.query(
      "UPDATE notify_runs SET state = 'waiting', wake_at = ?, extra = ?, log = ?, updated_at = ? WHERE id = ?",
    ).run(
      new Date(wake).toISOString(),
      JSON.stringify(extra),
      logEntry(candidate.log, candidate.step, 'waiting', 'took_over_batch', at),
      at,
      activity.run,
    )
    db.query(
      `UPDATE notify_batches SET run_id = ?, total = ?, activities = ?, actors = ?
       WHERE app_id = ? AND workflow_key = ? AND recipient = ? AND batch_key = ?`,
    ).run(
      activity.run,
      contents.total,
      JSON.stringify(contents.list),
      JSON.stringify(contents.actors),
      row.app_id,
      row.workflow_key,
      row.recipient,
      row.batch_key,
    )
    touched?.add(activity.run)
    return
  }
  // Only activities past the first and last 10 are left, so no run can take it over.
  db.query('DELETE FROM notify_batches WHERE app_id = ? AND workflow_key = ? AND recipient = ? AND batch_key = ?').run(
    row.app_id,
    row.workflow_key,
    row.recipient,
    row.batch_key,
  )
}

/**
 * A run that owns a batch ends. `own` says whether its activity is in the batch; null reads it from the run's stored
 * state. Without a batch this does nothing.
 */
export function releaseOwned(db: Database, runId: string, own: boolean | null, nowMs: number, touched: Touched): void {
  const row = db.query('SELECT * FROM notify_batches WHERE run_id = ?').get(runId) as BatchRow | null
  if (!row) return
  const run = db.query('SELECT extra, trigger_id FROM notify_runs WHERE id = ?').get(runId) as {
    extra: string | null
    trigger_id: string
  } | null
  const inBatch = own ?? ownerExtra(run?.extra ?? null).batch?.own ?? false
  handOver(db, row, { id: runId, actor: actorOfRun(db, run?.trigger_id) }, inBatch, nowMs, touched)
}

function actorOfRun(db: Database, triggerId: string | undefined): string | null {
  if (triggerId === undefined) return null
  const trigger = db.query('SELECT activity_actor FROM notify_triggers WHERE id = ?').get(triggerId) as {
    activity_actor: string | null
  } | null
  return trigger?.activity_actor ?? null
}

/**
 * A joined run is cancelled: its activity leaves the batch it joined, if that batch is still open. When that leaves a
 * `sendFirst` batch with nothing in it, its owner ends `exited` (`empty_batch`) now rather than at the window's end.
 */
export function removeJoined(
  db: Database,
  run: {
    id: string
    app_id: string
    workflow_key: string
    recipient: string
    trigger_id: string
    extra: string | null
  },
  nowMs: number,
  touched: Touched,
): void {
  const joined = ownerExtra(run.extra).joined
  if (!joined) return
  const row = batchRow(db, run.app_id, run.workflow_key, run.recipient, joined.key)
  if (!row || row.opened_at !== joined.opened) return
  const contents = contentsOf(row)
  removeFrom(contents, run.id, actorOfRun(db, run.trigger_id))
  if (contents.total > 0) return write(db, row, contents)
  const owner = db.query('SELECT extra, state, step, log FROM notify_runs WHERE id = ?').get(row.run_id) as {
    extra: string | null
    state: string
    step: number
    log: string | null
  } | null
  const state = owner ? ownerExtra(owner.extra).batch : undefined
  if (owner && state && !state.own && state.phase === 'final' && owner.state === 'waiting') {
    const at = new Date(nowMs).toISOString()
    db.query(
      'DELETE FROM notify_batches WHERE app_id = ? AND workflow_key = ? AND recipient = ? AND batch_key = ?',
    ).run(row.app_id, row.workflow_key, row.recipient, row.batch_key)
    db.query("UPDATE notify_runs SET state = 'exited', wake_at = NULL, log = ?, updated_at = ? WHERE id = ?").run(
      logEntry(owner.log, owner.step, 'exited', 'empty_batch', at),
      at,
      row.run_id,
    )
    touched?.add(row.run_id)
  } else write(db, row, contents)
}
