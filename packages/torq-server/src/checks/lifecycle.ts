// The item lifecycle for check results (dashboard.md, "Item lifecycle"): what a run's findings do to the inbox. The plan
// is a pure function of the findings and the items the run read; the statements are one batch, each item write
// conditional on the state the run read, with its audit row in front of it (see `releases.ts` for the pattern).
import type { CheckKind, PlannedItem } from 'torq-protocol'
import { pauseStatements } from '../releases'
import type { Finding } from './evaluate'

/** The columns of an item that the lifecycle needs. */
export interface ItemRow {
  id: number
  app_id: string
  number: number
  kind: string
  severity: string
  fingerprint: string | null
  platform: string | null
  channel: string | null
  release_id: string | null
  state: 'open' | 'acknowledged' | 'resolved'
  title: string
  quiet_until: string | null
  clean_runs: number
  last_notified_at: string | null
  auto_paused_at: string | null
  first_at: string
}

/** Two clean runs in a row resolve an item. */
export const CLEAN_RUNS_TO_RESOLVE = 2

export type Change =
  /** No item has this fingerprint: a new one opens. */
  | { type: 'open'; finding: Finding; pause: boolean }
  /** A resolved item whose quiet time is over (or never began): it opens again. */
  | { type: 'reopen'; item: ItemRow; finding: Finding; pause: boolean }
  /** An acknowledged item whose quiet time has passed: it opens again, with no audit row. */
  | { type: 'wake'; item: ItemRow; finding: Finding; pause: boolean }
  /** The condition is still true: the item takes the new numbers and its clean runs reset. */
  | { type: 'touch'; item: ItemRow; finding: Finding; pause: boolean }
  /** The condition is false: one more clean run. */
  | { type: 'clean'; item: ItemRow }
  /** The second clean run: the item resolves. */
  | { type: 'resolve'; item: ItemRow }

export interface PlanInput {
  findings: readonly Finding[]
  /** Every item that is not resolved (feedback aside), and the resolved ones that share a finding's fingerprint. */
  items: readonly ItemRow[]
  /** Kinds this run could not decide, such as `server_outdated` with the device Worker out of reach. Left alone. */
  undecided: ReadonlySet<CheckKind>
  now: Date
  /** The failure-rate check pauses a live release when it opens an alert. */
  autoPause: boolean
  /** Items this run did not judge, such as those of a release skipped at the stats row cap. Left as they are. */
  leave?: (item: ItemRow) => boolean
}

/**
 * What each finding and each unresolved item does.
 *
 * - A true condition opens a new item, reopens a resolved one (unless its `quiet_until` is still ahead), wakes an
 *   acknowledged one once `quiet_until` has passed, and otherwise just refreshes the item.
 * - A false condition adds a clean run, and the second in a row resolves the item.
 * - An item the run did not judge (`undecided` kinds, and what `leave` picks) is left as it is: no clean run.
 * - Auto-pause: an item that is open after the run, whose release is live and which has never paused its release, pauses
 *   it, once. `auto_paused_at` stays set for good, so unpausing never invites a second pause.
 */
export function planChanges({ findings, items, undecided, now, autoPause, leave }: PlanInput): Change[] {
  const at = now.toISOString()
  const byFingerprint = new Map<string, ItemRow>()
  for (const item of items) if (item.fingerprint !== null) byFingerprint.set(item.fingerprint, item)
  const changes: Change[] = []
  const found = new Set<string>()
  const quiet = (item: ItemRow) => item.quiet_until !== null && item.quiet_until > at

  for (const finding of findings) {
    found.add(finding.fingerprint)
    const item = byFingerprint.get(finding.fingerprint)
    const pausable = (existing: ItemRow | null) =>
      autoPause && finding.kind === 'failure_rate' && finding.pausable && (existing?.auto_paused_at ?? null) === null
    if (!item) {
      changes.push({ type: 'open', finding, pause: pausable(null) })
    } else if (item.state === 'resolved') {
      if (!quiet(item)) changes.push({ type: 'reopen', item, finding, pause: pausable(item) })
    } else if (item.state === 'acknowledged' && !quiet(item)) {
      changes.push({ type: 'wake', item, finding, pause: pausable(item) })
    } else {
      changes.push({ type: 'touch', item, finding, pause: item.state === 'open' && pausable(item) })
    }
  }

  for (const item of items) {
    if (item.state === 'resolved' || (item.fingerprint !== null && found.has(item.fingerprint))) continue
    if (undecided.has(item.kind as CheckKind) || leave?.(item)) continue
    changes.push(item.clean_runs + 1 >= CLEAN_RUNS_TO_RESOLVE ? { type: 'resolve', item } : { type: 'clean', item })
  }
  return changes
}

/** The item as the dry run lists it. */
export function plannedItem(change: Change): PlannedItem {
  if ('finding' in change) {
    const { finding } = change
    return {
      appId: finding.appId,
      number: 'item' in change ? change.item.number : null,
      kind: finding.kind,
      severity: finding.severity,
      platform: finding.platform,
      channel: finding.channel,
      releaseId: finding.releaseId,
      title: finding.title,
    }
  }
  const { item } = change
  return {
    appId: item.app_id,
    number: item.number,
    kind: item.kind as PlannedItem['kind'],
    severity: item.severity as PlannedItem['severity'],
    platform: item.platform as PlannedItem['platform'],
    channel: item.channel,
    releaseId: item.release_id,
    title: item.title,
  }
}

export interface Where {
  sql: string
  binds: unknown[]
}

/** The `WHERE` of an item write, plus the finding's own condition when it has one. */
function withWhen(where: Where, finding: Finding): Where {
  return finding.when
    ? { sql: `${where.sql} AND ${finding.when.sql}`, binds: [...where.binds, ...finding.when.binds] }
    : where
}

/**
 * The audit row of an item change: `INSERT … SELECT … FROM items WHERE <the change's own WHERE>`, so it is written only
 * if the change will land. `detail` is `{ appId, number, kind }` plus `extra`; `target` is the item's release id (none
 * for `server_outdated`).
 */
export function itemAudit(
  db: D1Database,
  at: string,
  actor: string,
  action: string,
  where: Where,
  extra: Record<string, unknown> = {},
): D1PreparedStatement {
  // Each extra is a `json(?)` value, so a boolean, a list or a null stays one in the detail (a merge patch would drop a
  // null, which is how a cleared assignee is recorded).
  const entries = Object.entries(extra)
  const detail = `json_object('appId', app_id, 'number', number, 'kind', kind${entries.map(() => ', ?, json(?)').join('')})`
  return db
    .prepare(
      `INSERT INTO audit (at, actor, action, target, detail)
       SELECT ?, ?, ?, release_id, ${detail} FROM items WHERE ${where.sql}`,
    )
    .bind(at, actor, action, ...entries.flatMap(([key, value]) => [key, JSON.stringify(value)]), ...where.binds)
}

/**
 * Who an item's rows name: `check:<kind>`, and `guard` for the two ramp kinds, which the ramp check writes
 * (guarded-rollouts.md, R16).
 */
export const actorFor = (kind: string): string =>
  kind === 'ramp_held' || kind === 'ramp_waiting' ? 'guard' : `check:${kind}`

/** Whether a change is about one of the ramp check's items. */
export const isRampChange = (change: Change): boolean =>
  ['ramp_held', 'ramp_waiting'].includes('finding' in change ? change.finding.kind : change.item.kind)

/** Alerts write `item.opened` and `item.resolved`; reminders and reports write neither. */
const isAlert = (severity: string) => severity === 'alert'

/**
 * The batch for a plan. Every update names the state the run read, so a member who got there first (acknowledged or
 * resolved the item in between) wins and the check's write does nothing, audit row included.
 */
export function changeStatements(db: D1Database, changes: readonly Change[], now: Date): D1PreparedStatement[] {
  const at = now.toISOString()
  const statements: D1PreparedStatement[] = []

  /** The pause that follows an item write which set `auto_paused_at` to this run's time. */
  const pause = (finding: Finding, fingerprint: string) =>
    statements.push(
      ...pauseStatements(db, `check:${finding.kind}`, at, finding.releaseId as string, {
        sql: 'EXISTS (SELECT 1 FROM items WHERE fingerprint = ? AND auto_paused_at = ?)',
        binds: [fingerprint, at],
      }),
    )

  for (const change of changes) {
    switch (change.type) {
      case 'open': {
        const { finding } = change
        const actor = actorFor(finding.kind)
        const columns = `app_id, number, kind, severity, fingerprint, platform, channel, release_id, state, title,
                 detail, first_at, last_at, clean_runs, auto_paused_at, acted_by, acted_at`
        const number = '(SELECT COALESCE((SELECT last FROM item_counters WHERE app_id = ?), 0) + 1)'
        const binds = [
          finding.appId,
          finding.appId,
          finding.kind,
          finding.severity,
          finding.fingerprint,
          finding.platform,
          finding.channel,
          finding.releaseId,
          finding.title,
          JSON.stringify(finding.detail),
          at,
          at,
          change.pause ? at : null,
          actor,
          at,
        ]
        // A finding with a condition inserts only while it holds. `WHERE` also keeps `ON CONFLICT` from reading as a join.
        const source = finding.when
          ? `SELECT ?, ${number}, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, 0, ?, ?, ? WHERE ${finding.when.sql}`
          : `VALUES (?, ${number}, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, 0, ?, ?, ?)`
        statements.push(
          db
            .prepare(`INSERT INTO items (${columns}) ${source} ON CONFLICT (fingerprint) DO NOTHING`)
            .bind(...binds, ...(finding.when?.binds ?? [])),
        )
        // The row exists only after the insert, so this audit row follows it and finds it by what the insert stamped.
        if (isAlert(finding.severity)) {
          statements.push(
            itemAudit(db, at, actor, 'item.opened', {
              sql: "fingerprint = ? AND state = 'open' AND acted_by = ? AND acted_at = ?",
              binds: [finding.fingerprint, actor, at],
            }),
          )
        }
        if (change.pause) pause(finding, finding.fingerprint)
        break
      }
      case 'reopen':
      case 'wake': {
        const { item, finding } = change
        const actor = actorFor(finding.kind)
        const where = withWhen({ sql: 'id = ? AND state = ?', binds: [item.id, item.state] }, finding)
        if (change.type === 'reopen' && isAlert(item.severity)) {
          statements.push(itemAudit(db, at, actor, 'item.opened', where, { reopened: true }))
        }
        statements.push(
          db
            .prepare(
              `UPDATE items SET state = 'open', title = ?, detail = ?, first_at = ?, last_at = ?, clean_runs = 0,
                 quiet_until = NULL, last_notified_at = NULL, auto_paused_at = COALESCE(?, auto_paused_at),
                 acted_by = ?, acted_at = ?
               WHERE ${where.sql}`,
            )
            .bind(
              finding.title,
              JSON.stringify(finding.detail),
              at,
              at,
              change.pause ? at : null,
              actor,
              at,
              ...where.binds,
            ),
        )
        if (change.pause) pause(finding, item.fingerprint as string)
        break
      }
      case 'touch': {
        const { item, finding } = change
        const where = withWhen({ sql: 'id = ? AND state = ?', binds: [item.id, item.state] }, finding)
        statements.push(
          db
            .prepare(
              `UPDATE items SET title = ?, detail = ?, last_at = ?, clean_runs = 0,
                 auto_paused_at = COALESCE(?, auto_paused_at)
               WHERE ${where.sql}`,
            )
            .bind(finding.title, JSON.stringify(finding.detail), at, change.pause ? at : null, ...where.binds),
        )
        if (change.pause) pause(finding, item.fingerprint as string)
        break
      }
      case 'clean':
        statements.push(
          db
            .prepare('UPDATE items SET clean_runs = ? WHERE id = ? AND state = ?')
            .bind(change.item.clean_runs + 1, change.item.id, change.item.state),
        )
        break
      case 'resolve': {
        const { item } = change
        const actor = actorFor(item.kind)
        const where = { sql: 'id = ? AND state = ?', binds: [item.id, item.state] }
        if (isAlert(item.severity)) statements.push(itemAudit(db, at, actor, 'item.resolved', where))
        statements.push(
          db
            .prepare(
              `UPDATE items SET state = 'resolved', clean_runs = ?, acted_by = ?, acted_at = ? WHERE ${where.sql}`,
            )
            .bind(item.clean_runs + 1, actor, at, ...where.binds),
        )
        break
      }
    }
  }
  return statements
}
