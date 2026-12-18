// Audiences (notifications.md, section 4): the installs a trigger reaches, chosen by what Torq knows about them. The
// engine resolves a large one in slices, in two passes over `notify_installs` in install-id order:
//   count   a cursor over the matched installs counts them and the recipients (a user with two matched phones is one),
//           then the `confirm` check decides whether the trigger goes on
//   write   the cursor starts again and each recipient gets a run
// The trigger row holds the phase, the cursor and the totals, and every chunk commits with its slice, so a restart
// goes on from the cursor.
import type { Database } from 'bun:sqlite'
import type { NotifyAudience } from 'torq-protocol'
import { isRecord } from 'torq-protocol'
import { ulid } from './ids'
import { NotifyHttpError } from './errors'
import { binaryKey } from './installs'

/** More recipients than this need the sender's `confirm`. */
export const CONFIRM_ABOVE = 1000
/** `confirm` may be this much lower than the resolved count before the trigger is refused. */
const CONFIRM_SLACK = 1.1
/** Installs one chunk of a pass reads. */
export const AUDIENCE_CHUNK = 500

const bad = (message: string) => new NotifyHttpError('invalid_request', message)

const RANGE = /^\s*(>=|<=|>|<|=)?\s*(\d{1,6}(?:\.\d{1,6}){0,3}(?:\/\d{1,6})?)\s*$/

/** Checks an audience from a request body. Unknown fields are refused, so a misspelled filter does not reach everyone. */
export function parseAudience(value: unknown): NotifyAudience {
  if (!isRecord(value)) throw bad('audience must be an object')
  const audience: NotifyAudience = {}
  for (const [name, entry] of Object.entries(value)) {
    switch (name) {
      case 'platform':
        if (entry !== 'ios' && entry !== 'android') throw bad('audience.platform must be ios or android')
        audience.platform = entry
        break
      case 'channel':
      case 'update':
      case 'rolledBack':
        if (typeof entry !== 'string' || entry === '' || entry.length > 128) {
          throw bad(`audience.${name} must be text of 1 to 128 characters`)
        }
        audience[name] = entry
        break
      case 'binary': {
        const match = typeof entry === 'string' ? RANGE.exec(entry) : null
        if (!match || binaryKey(match[2] as string) === null) {
          throw bad('audience.binary must be a range such as ">=1.4.0" or "<2.0.0"')
        }
        audience.binary = entry as string
        break
      }
      case 'users':
        if (entry !== 'all' && entry !== 'identified' && entry !== 'anonymous') {
          throw bad('audience.users must be all, identified or anonymous')
        }
        audience.users = entry
        break
      default:
        throw bad(`audience.${name} is not an audience field`)
    }
  }
  return audience
}

/** The SQL and binds that keep the installs of `audience`, for the installs table under `alias`. */
function filterOf(audience: NotifyAudience, alias: string): { sql: string; binds: string[] } {
  const where: string[] = []
  const binds: string[] = []
  if (audience.platform !== undefined) {
    where.push(`${alias}.platform = ?`)
    binds.push(audience.platform)
  }
  if (audience.channel !== undefined) {
    where.push(`${alias}.channel = ?`)
    binds.push(audience.channel)
  }
  if (audience.update !== undefined) {
    where.push(`${alias}.update_id = ?`)
    binds.push(audience.update)
  }
  if (audience.rolledBack !== undefined) {
    where.push(
      `EXISTS (SELECT 1 FROM notify_install_failures f WHERE f.install_id = ${alias}.install_id AND f.update_id = ?)`,
    )
    binds.push(audience.rolledBack)
  }
  if (audience.users === 'identified') where.push(`${alias}.user_id IS NOT NULL`)
  if (audience.users === 'anonymous') where.push(`${alias}.user_id IS NULL`)
  if (audience.binary !== undefined) {
    const match = RANGE.exec(audience.binary) as RegExpExecArray
    const operator = match[1] ?? '='
    const version = match[2] as string
    const key = binaryKey(version) as string
    // A version without a build matches every build of it: the key's last part is the build, 6 digits.
    const hasBuild = version.includes('/')
    const first = hasBuild ? key : `${key.slice(0, -6)}000000`
    const last = hasBuild ? key : `${key.slice(0, -6)}999999`
    const column = `${alias}.binary_key`
    if (operator === '>=') {
      where.push(`${column} >= ?`)
      binds.push(first)
    } else if (operator === '>') {
      where.push(`${column} > ?`)
      binds.push(last)
    } else if (operator === '<') {
      where.push(`${column} < ?`)
      binds.push(first)
    } else if (operator === '<=') {
      where.push(`${column} <= ?`)
      binds.push(last)
    } else {
      where.push(`${column} >= ? AND ${column} <= ?`)
      binds.push(first, last)
    }
  }
  return { sql: where.length === 0 ? '' : ` AND ${where.join(' AND ')}`, binds }
}

/** `POST …/audience/count`: the matched installs and the recipients they make. */
export function countAudience(db: Database, appId: string, audience: NotifyAudience) {
  const outer = filterOf(audience, 'i')
  const inner = filterOf(audience, 'j')
  const row = db
    .query(
      `SELECT COUNT(*) AS installs,
         COALESCE(SUM(i.user_id IS NULL OR NOT EXISTS (SELECT 1 FROM notify_installs j WHERE j.app_id = i.app_id
           AND j.user_id = i.user_id AND j.install_id < i.install_id${inner.sql})), 0) AS recipients
       FROM notify_installs i WHERE i.app_id = ?${outer.sql}`,
    )
    .get(...inner.binds, appId, ...outer.binds) as { installs: number; recipients: number }
  return { recipients: row.recipients, installs: row.installs }
}

interface Chunk {
  install_id: string
  user_id: string | null
  first: number
}

/** The matched installs after `cursor`, in install-id order, each flagged when it is its recipient's first. */
function chunkOf(db: Database, appId: string, audience: NotifyAudience, cursor: string | null, limit: number): Chunk[] {
  const outer = filterOf(audience, 'i')
  const inner = filterOf(audience, 'j')
  return db
    .query(
      `SELECT i.install_id, i.user_id,
         (i.user_id IS NULL OR NOT EXISTS (SELECT 1 FROM notify_installs j WHERE j.app_id = i.app_id
           AND j.user_id = i.user_id AND j.install_id < i.install_id${inner.sql})) AS first
       FROM notify_installs i WHERE i.app_id = ? AND i.install_id > ?${outer.sql} ORDER BY i.install_id LIMIT ?`,
    )
    .all(...inner.binds, appId, cursor ?? '', ...outer.binds, limit) as Chunk[]
}

interface TriggerRow {
  id: string
  app_id: string
  workflow_key: string
  version: number
  audience: string
  confirm: number | null
  resolve_phase: 'count' | 'write'
  resolve_cursor: string | null
  resolved_recipients: number
  counts: string | null
  cancellation_key: string | null
}

interface Totals {
  recipients: number
  installs: number
}

/** True when a count of `recipients` needs `confirm` and the sender gave none, or one that fell short. */
export function needsRefusal(recipients: number, confirm: number | null): boolean {
  return recipients > CONFIRM_ABOVE && (confirm === null || recipients > confirm * CONFIRM_SLACK)
}

/**
 * Advances the triggers that are still resolving by one chunk each, until `outOfTime` says stop. Runs inside the
 * engine's transaction. Returns true when some trigger is still resolving.
 */
export function resolveAudiences(db: Database, now: Date, chunk: number, outOfTime: () => boolean): boolean {
  const resolving = db
    .query("SELECT * FROM notify_triggers WHERE status = 'resolving' ORDER BY created_at, id LIMIT 20")
    .all() as TriggerRow[]
  let more = false
  for (const trigger of resolving) {
    if (outOfTime()) return true
    const audience = JSON.parse(trigger.audience) as NotifyAudience
    const rows = chunkOf(db, trigger.app_id, audience, trigger.resolve_cursor, chunk)
    const last = rows.at(-1)?.install_id ?? null
    const done = rows.length < chunk
    if (trigger.resolve_phase === 'count') {
      const totals = JSON.parse(trigger.counts ?? '{"recipients":0,"installs":0}') as Totals
      totals.installs += rows.length
      totals.recipients += rows.reduce((sum, row) => sum + row.first, 0)
      if (!done) {
        db.query('UPDATE notify_triggers SET counts = ?, resolve_cursor = ? WHERE id = ?').run(
          JSON.stringify(totals),
          last,
          trigger.id,
        )
        more = true
        continue
      }
      const counts = JSON.stringify({ ...totals, unknownUsers: 0, noInstalls: 0 })
      if (needsRefusal(totals.recipients, trigger.confirm)) {
        db.query(
          "UPDATE notify_triggers SET status = 'refused', reason = 'audience_grew', counts = ?, resolve_cursor = NULL WHERE id = ?",
        ).run(counts, trigger.id)
      } else if (totals.recipients === 0) {
        db.query("UPDATE notify_triggers SET status = 'ready', counts = ?, resolve_cursor = NULL WHERE id = ?").run(
          counts,
          trigger.id,
        )
      } else {
        db.query(
          "UPDATE notify_triggers SET resolve_phase = 'write', resolve_cursor = NULL, counts = ? WHERE id = ?",
        ).run(counts, trigger.id)
        more = true
      }
      continue
    }
    // The write pass: a run for each recipient whose first matched install is in this chunk.
    const at = now.toISOString()
    let written = 0
    for (const row of rows) {
      if (row.first === 0) continue
      const recipient = row.user_id === null ? `i:${row.install_id}` : `u:${row.user_id}`
      const installs =
        row.user_id === null
          ? [row.install_id]
          : (
              db
                .query(
                  `SELECT j.install_id FROM notify_installs j WHERE j.app_id = ? AND j.user_id = ?${filterOf(audience, 'j').sql} ORDER BY j.install_id`,
                )
                .all(trigger.app_id, row.user_id, ...filterOf(audience, 'j').binds) as { install_id: string }[]
            ).map((install) => install.install_id)
      db.query(
        `INSERT INTO notify_runs (id, trigger_id, app_id, workflow_key, version, recipient, installs, state, step,
           wake_at, cancellation_key, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', 0, ?, ?, ?, ?)`,
      ).run(
        ulid(now.getTime()),
        trigger.id,
        trigger.app_id,
        trigger.workflow_key,
        trigger.version,
        recipient,
        JSON.stringify(installs),
        at,
        trigger.cancellation_key,
        at,
        at,
      )
      written++
    }
    if (done) {
      db.query(
        "UPDATE notify_triggers SET status = 'ready', resolved_recipients = resolved_recipients + ?, resolve_cursor = NULL WHERE id = ?",
      ).run(written, trigger.id)
    } else {
      db.query(
        'UPDATE notify_triggers SET resolved_recipients = resolved_recipients + ?, resolve_cursor = ? WHERE id = ?',
      ).run(written, last, trigger.id)
      more = true
    }
  }
  return more
}
