// Triggers (notifications.md, section 4): `POST …/workflows/:key/trigger` and `GET …/triggers/:id`. The trigger route
// writes through the raw database in one synchronous transaction, as the engine does: the idempotency check, the trigger
// row, the user properties and the runs commit together, so no request runs in the middle of them.
//
// A trigger row holds counts and never a recipient id, so the log of triggers is not a list of people.
import type { Database } from 'bun:sqlite'
import type {
  NotifyAudience,
  NotifyRecipient,
  NotifyTriggerResponse,
  NotifyTriggerStatusResponse,
  NotifyUser,
} from 'torq-protocol'
import { isRecord } from 'torq-protocol'
import { parseAudience } from './audience'
import { releaseOwned, removeJoined } from './batch'
import { NotifyHttpError } from './errors'
import { ulid } from './ids'
import { validZone } from './steps'

export const MAX_RECIPIENTS = 1000
export const MAX_DATA_BYTES = 32 * 1024
export const MAX_PROPERTIES_BYTES = 4 * 1024
/** A key older than this is taken over by a new request. */
export const IDEMPOTENCY_HOURS = 24
export const MAX_IDEMPOTENCY_KEY = 255
const MAX_ID = 255

const bad = (message: string) => new NotifyHttpError('invalid_request', message)
const encoder = new TextEncoder()
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length

export interface TriggerBody {
  recipients?: NotifyRecipient[]
  audience?: NotifyAudience
  data: Record<string, unknown>
  actor: string | null
  cancellationKey: string | null
  confirm: number | null
}

const text = (value: unknown, name: string, max: number): string => {
  if (typeof value !== 'string' || value === '' || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw bad(`${name} must be text of 1 to ${max} characters, on one line`)
  }
  return value
}

/** Checks a list of recipients: user ids, `{ user, properties }` and `{ install }`. */
export function parseRecipients(list: unknown, max: number): NotifyRecipient[] {
  if (!Array.isArray(list) || list.length === 0 || list.length > max) {
    throw bad(`recipients must be a list of 1 to ${max}`)
  }
  return list.map((entry, index): NotifyRecipient => {
    const where = `recipients[${index}]`
    if (typeof entry === 'string') return text(entry, where, MAX_ID)
    if (!isRecord(entry)) throw bad(`${where} must be a user id, { user, properties } or { install }`)
    if (entry.install !== undefined) {
      if (Object.keys(entry).length !== 1) throw bad(`${where}: an install recipient has no other fields`)
      return { install: text(entry.install, `${where}.install`, 64) }
    }
    for (const name of Object.keys(entry)) {
      if (name !== 'user' && name !== 'properties') throw bad(`${where}.${name} is not a field of a recipient`)
    }
    const user = text(entry.user, `${where}.user`, MAX_ID)
    if (entry.properties !== undefined && !isRecord(entry.properties))
      throw bad(`${where}.properties must be an object`)
    return { user, ...(entry.properties === undefined ? {} : { properties: entry.properties }) }
  })
}

/** Checks a trigger body. */
export function parseTriggerBody(body: Record<string, unknown>): TriggerBody {
  for (const name of Object.keys(body)) {
    if (!['recipients', 'audience', 'data', 'actor', 'cancellationKey', 'confirm'].includes(name)) {
      throw bad(`${name} is not a field of a trigger`)
    }
  }
  if ((body.recipients === undefined) === (body.audience === undefined)) {
    throw bad('send exactly one of recipients and audience')
  }
  const data = body.data ?? {}
  if (!isRecord(data)) throw bad('data must be an object')
  if (bytes(data) > MAX_DATA_BYTES) throw bad('data may be at most 32 KB')
  let confirm: number | null = null
  if (body.confirm !== undefined) {
    if (typeof body.confirm !== 'number' || !Number.isInteger(body.confirm) || body.confirm < 0) {
      throw bad('confirm must be the whole number of recipients you saw')
    }
    confirm = body.confirm
  }
  const parsed: TriggerBody = {
    data,
    actor: body.actor === undefined ? null : text(body.actor, 'actor', 255),
    cancellationKey: body.cancellationKey === undefined ? null : text(body.cancellationKey, 'cancellationKey', 255),
    confirm,
  }
  if (body.audience !== undefined) parsed.audience = parseAudience(body.audience)
  if (body.recipients !== undefined) parsed.recipients = parseRecipients(body.recipients, MAX_RECIPIENTS)
  return parsed
}

/** Merges new properties into a user's: each key is replaced, and `null` removes it. At most 4 KB are kept. */
export function mergeProperties(
  stored: Record<string, unknown>,
  change: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...stored }
  for (const [name, value] of Object.entries(change)) {
    if (name === '' || name.length > 64) throw bad('a property name is 1 to 64 characters')
    // Assigning `__proto__` would set the object's prototype rather than store a property.
    if (name === '__proto__') throw bad('__proto__ is not a property name')
    if (value === null) delete merged[name]
    else merged[name] = value
  }
  if (bytes(merged) > MAX_PROPERTIES_BYTES) throw bad('user properties may be at most 4 KB')
  return merged
}

interface TriggerRow {
  id: string
  body_hash: string | null
  audience: string | null
  counts: string | null
  created_at: string
}

interface Counts {
  recipients: number
  installs: number
  unknownUsers: number
  noInstalls: number
}

function answerOf(row: TriggerRow): NotifyTriggerResponse {
  if (row.audience !== null) return { triggerId: row.id }
  const counts = JSON.parse(row.counts ?? '{}') as Counts
  return {
    triggerId: row.id,
    runs: counts.recipients,
    skipped: { unknownUser: counts.unknownUsers, noInstall: counts.noInstalls },
  }
}

export interface TriggerInput {
  appId: string
  key: string
  version: number
  body: TriggerBody
  /** The SHA-256 of the request body, for idempotency. */
  bodyHash: string
  idempotencyKey: string | null
  actor: string
  now: Date
  /** Set by a schedule: the id to record, and when each recipient's run starts (an ISO time). */
  schedule?: { id: string; wakeAt: (recipient: string, installs: string[] | null) => string | null }
}

/** Writes a trigger. `replayed` is true when the answer is the first one for the same key and body. */
export function createTrigger(db: Database, input: TriggerInput): { answer: NotifyTriggerResponse; replayed: boolean } {
  const { appId, key, now } = input
  return db
    .transaction(() => {
      if (input.idempotencyKey !== null) {
        const existing = db
          .query(
            'SELECT id, body_hash, audience, counts, created_at FROM notify_triggers WHERE app_id = ? AND workflow_key = ? AND idempotency_key = ?',
          )
          .get(appId, key, input.idempotencyKey) as TriggerRow | null
        if (existing) {
          const age = now.getTime() - Date.parse(existing.created_at)
          if (age < IDEMPOTENCY_HOURS * 3_600_000) {
            if (existing.body_hash !== input.bodyHash) {
              throw new NotifyHttpError('idempotency_mismatch', 'this Idempotency-Key was used with another body')
            }
            return { answer: answerOf(existing), replayed: true }
          }
          // An old key is taken over: the old row keeps its history and loses the key, in this transaction.
          db.query('UPDATE notify_triggers SET idempotency_key = NULL WHERE id = ?').run(existing.id)
        }
      }
      return { answer: writeTrigger(db, input), replayed: false }
    })
    .immediate()
}

/**
 * Writes a trigger and, for a list of recipients, its runs. The caller holds the transaction: the route's, or the
 * engine's slice when a schedule fires.
 */
export function writeTrigger(db: Database, input: TriggerInput): NotifyTriggerResponse {
  const { appId, key, body, now } = input
  const at = now.toISOString()
  const triggerId = ulid(now.getTime())
  const actor = body.actor ?? input.actor
  const base = [triggerId, appId, key, input.version, input.idempotencyKey, input.bodyHash, JSON.stringify(body.data)]
  if (body.audience !== undefined) {
    db.query(
      `INSERT INTO notify_triggers (id, app_id, workflow_key, version, idempotency_key, body_hash, data, audience,
     confirm, status, resolve_phase, resolved_recipients, cancellation_key, actor, activity_actor, created_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'resolving', 'count', 0, ?, ?, ?, ?)`,
    ).run(...base, JSON.stringify(body.audience), body.confirm, body.cancellationKey, actor, body.actor, at)
    audit(db, input, triggerId, at)
    return { triggerId }
  }
  const counts: Counts = { recipients: 0, installs: 0, unknownUsers: 0, noInstalls: 0 }
  const seen = new Set<string>()
  const addRun = (recipient: string, installs: string[] | null, installCount: number) => {
    const identity = `${recipient}\u0000${installs === null ? '*' : installs.join(',')}`
    if (seen.has(identity)) return
    seen.add(identity)
    // A schedule leaves out a recipient whose local time falls outside the schedule's start and end.
    const wake = input.schedule === undefined ? at : input.schedule.wakeAt(recipient, installs)
    if (wake === null) return
    db.query(
      `INSERT INTO notify_runs (id, trigger_id, app_id, workflow_key, version, recipient, installs, state, step,
     wake_at, cancellation_key, created_at, updated_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', 0, ?, ?, ?, ?)`,
    ).run(
      ulid(now.getTime()),
      triggerId,
      appId,
      key,
      input.version,
      recipient,
      installs === null ? null : JSON.stringify(installs),
      wake,
      body.cancellationKey,
      at,
      at,
    )
    counts.recipients++
    counts.installs += installCount
  }
  for (const recipient of body.recipients as NotifyRecipient[]) {
    if (typeof recipient === 'object' && 'install' in recipient) {
      const install = db
        .query('SELECT user_id FROM notify_installs WHERE install_id = ? AND app_id = ?')
        .get(recipient.install, appId) as { user_id: string | null } | null
      if (!install) {
        counts.noInstalls++
        continue
      }
      addRun(install.user_id === null ? `i:${recipient.install}` : `u:${install.user_id}`, [recipient.install], 1)
      continue
    }
    const userId = typeof recipient === 'string' ? recipient : recipient.user
    const properties = typeof recipient === 'string' ? undefined : recipient.properties
    const stored = db
      .query('SELECT properties FROM notify_users WHERE app_id = ? AND user_id = ?')
      .get(appId, userId) as { properties: string | null } | null
    if (properties !== undefined) {
      const merged = mergeProperties(JSON.parse(stored?.properties ?? '{}') as Record<string, unknown>, properties)
      db.query(
        `INSERT INTO notify_users (app_id, user_id, properties, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (app_id, user_id) DO UPDATE SET properties = excluded.properties, updated_at = excluded.updated_at`,
      ).run(appId, userId, JSON.stringify(merged), at, at)
    }
    const installs = db
      .query('SELECT COUNT(*) AS n FROM notify_installs WHERE app_id = ? AND user_id = ?')
      .get(appId, userId) as { n: number }
    if (stored === null && properties === undefined && installs.n === 0) counts.unknownUsers++
    else if (installs.n === 0) counts.noInstalls++
    else {
      addRun(`u:${userId}`, null, installs.n)
    }
  }
  db.query(
    `INSERT INTO notify_triggers (id, app_id, workflow_key, version, idempotency_key, body_hash, data, audience,
   confirm, status, resolved_recipients, counts, cancellation_key, actor, activity_actor, schedule_id, created_at)
 VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'ready', ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    ...base,
    counts.recipients,
    JSON.stringify(counts),
    body.cancellationKey,
    actor,
    body.actor,
    input.schedule?.id ?? null,
    at,
  )
  audit(db, input, triggerId, at)
  return answerOf({ id: triggerId, audience: null, counts: JSON.stringify(counts) } as TriggerRow)
}

function audit(db: Database, input: TriggerInput, triggerId: string, at: string): void {
  db.query('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)').run(
    at,
    input.actor,
    'notify.trigger',
    input.appId,
    JSON.stringify({ workflow: input.key, triggerId }),
  )
}

/** `GET …/triggers/:id`. */
export function triggerStatus(db: Database, appId: string, id: string): NotifyTriggerStatusResponse | null {
  const row = db
    .query('SELECT status, resolve_phase, counts, reason FROM notify_triggers WHERE id = ? AND app_id = ?')
    .get(id, appId) as {
    status: NotifyTriggerStatusResponse['status']
    resolve_phase: string | null
    counts: string | null
    reason: string | null
  } | null
  if (!row) return null
  // While the first pass is still counting, the totals so far would read as the answer.
  const counting = row.status === 'resolving' && row.resolve_phase === 'count'
  return {
    status: row.status,
    counts: counting || row.counts === null ? null : (JSON.parse(row.counts) as Counts),
    ...(row.reason === null ? {} : { reason: row.reason }),
  }
}

/** `PUT …/users/:userId`: sets a user's time zone, locale and properties. Properties are merged. */
export function putUser(
  db: Database,
  appId: string,
  userId: string,
  body: Record<string, unknown>,
  now: Date,
): NotifyUser {
  for (const name of Object.keys(body)) {
    if (!['timezone', 'locale', 'properties'].includes(name)) throw bad(`${name} is not a field of a user`)
  }
  const field = (name: string, max: number): string | null | undefined => {
    const value = body[name]
    if (value === undefined || value === null) return value
    return text(value, name, max)
  }
  const timezone = field('timezone', 64)
  if (typeof timezone === 'string' && !validZone(timezone))
    throw bad('timezone must be an IANA name such as Europe/Berlin')
  const locale = field('locale', 35)
  if (body.properties !== undefined && !isRecord(body.properties)) throw bad('properties must be an object')
  const at = now.toISOString()
  return db.transaction((): NotifyUser => {
    const stored = db
      .query('SELECT timezone, locale, properties, created_at FROM notify_users WHERE app_id = ? AND user_id = ?')
      .get(appId, userId) as {
      timezone: string | null
      locale: string | null
      properties: string | null
      created_at: string
    } | null
    const properties = mergeProperties(
      JSON.parse(stored?.properties ?? '{}') as Record<string, unknown>,
      (body.properties as Record<string, unknown> | undefined) ?? {},
    )
    const user = {
      userId,
      timezone: timezone === undefined ? (stored?.timezone ?? null) : timezone,
      locale: locale === undefined ? (stored?.locale ?? null) : locale,
      properties,
      createdAt: stored?.created_at ?? at,
      updatedAt: at,
    }
    db.query(
      `INSERT INTO notify_users (app_id, user_id, timezone, locale, properties, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (app_id, user_id) DO UPDATE SET timezone = excluded.timezone, locale = excluded.locale,
         properties = excluded.properties, updated_at = excluded.updated_at`,
    ).run(appId, userId, user.timezone, user.locale, JSON.stringify(properties), user.createdAt, at)
    return user
  })()
}

// ---- Cancellation ------------------------------------------------------------------------------------------------

export interface CancelBody {
  cancellationKey: string
  recipients: NotifyRecipient[] | null
}

/** Checks a cancel body: `{ cancellationKey, recipients? }`. */
export function parseCancelBody(body: Record<string, unknown>): CancelBody {
  for (const name of Object.keys(body)) {
    if (name !== 'cancellationKey' && name !== 'recipients') throw bad(`${name} is not a field of a cancel`)
  }
  return {
    cancellationKey: text(body.cancellationKey, 'cancellationKey', 255),
    recipients: body.recipients === undefined ? null : parseRecipients(body.recipients, MAX_RECIPIENTS),
  }
}

/** A SQL condition on `notify_runs` (and its parameters) that picks the runs the cancel names. */
export interface RunSelector {
  sql: string
  params: string[]
}

/** The runs of a workflow with a cancellation key, for the named recipients or for all. */
export function cancelSelector(workflowKey: string, body: CancelBody): RunSelector {
  let sql = 'workflow_key = ? AND cancellation_key = ?'
  const params = [workflowKey, body.cancellationKey]
  if (body.recipients !== null) {
    const users: string[] = []
    const installs: string[] = []
    for (const recipient of body.recipients) {
      if (typeof recipient === 'string') users.push(recipient)
      else if ('install' in recipient) installs.push(recipient.install)
      else users.push(recipient.user)
    }
    // An install recipient is a run of its own user (pushing to that install only) or of the install itself.
    sql += ` AND (recipient IN (SELECT 'u:' || value FROM json_each(?))
      OR recipient IN (SELECT 'i:' || value FROM json_each(?))
      OR EXISTS (SELECT 1 FROM json_each(notify_runs.installs) j WHERE j.value IN (SELECT value FROM json_each(?))))`
    params.push(JSON.stringify(users), JSON.stringify(installs), JSON.stringify(installs))
  }
  return { sql, params }
}

interface CancelRow {
  id: string
  app_id: string
  workflow_key: string
  recipient: string
  trigger_id: string
  extra: string | null
  log: string | null
  step: number
}

/**
 * Cancels the runs a selector names: a `waiting` run ends `cancelled`, a run that joined a batch that is still open
 * leaves it (its activity is removed, and the run ends `cancelled`), and an owner of a batch hands it to a joined run.
 * A run already sending is not stopped. Returns how many runs were cancelled. The caller holds the transaction.
 */
export function cancelRuns(db: Database, appId: string, selector: RunSelector, now: Date): number {
  const at = now.toISOString()
  const nowMs = now.getTime()
  let cancelled = 0
  const entry = (row: CancelRow, reason: string): string => {
    const entries = JSON.parse(row.log ?? '[]') as unknown[]
    entries.push({ step: row.step, outcome: 'cancelled', reason, at })
    return JSON.stringify(entries.slice(-20))
  }
  const end = db.query(
    "UPDATE notify_runs SET state = 'cancelled', wake_at = NULL, log = ?, updated_at = ? WHERE id = ?",
  )
  const columns = 'id, app_id, workflow_key, recipient, trigger_id, extra, log, step'
  // Joined runs first, so no cancelled run is picked to take a batch over.
  const joined = db
    .query(
      `SELECT ${columns} FROM notify_runs WHERE app_id = ? AND (${selector.sql}) AND state = 'exited'
         AND json_extract(extra, '$.joined') IS NOT NULL`,
    )
    .all(appId, ...selector.params) as CancelRow[]
  for (const row of joined) {
    const extra = JSON.parse(row.extra ?? '{}') as { joined?: { key: string; opened: string } }
    const open = db
      .query(
        'SELECT opened_at FROM notify_batches WHERE app_id = ? AND workflow_key = ? AND recipient = ? AND batch_key = ?',
      )
      .get(row.app_id, row.workflow_key, row.recipient, extra.joined?.key ?? '') as { opened_at: string } | null
    // A batch that closed already has sent the activity: the run stays as it ended.
    if (open?.opened_at !== extra.joined?.opened) continue
    removeJoined(db, row, nowMs, undefined)
    end.run(entry(row, 'batch_cancelled'), at, row.id)
    cancelled++
  }
  const owners = db
    .query(
      `SELECT ${columns} FROM notify_runs WHERE app_id = ? AND (${selector.sql}) AND state = 'waiting'
         AND json_extract(extra, '$.batch') IS NOT NULL`,
    )
    .all(appId, ...selector.params) as CancelRow[]
  for (const row of owners) {
    end.run(entry(row, 'cancelled'), at, row.id)
    releaseOwned(db, row.id, null, nowMs, undefined)
    cancelled++
  }
  cancelled += db
    .query(
      `UPDATE notify_runs SET state = 'cancelled', wake_at = NULL, updated_at = ? WHERE app_id = ? AND (${selector.sql})
         AND state = 'waiting'`,
    )
    .run(at, appId, ...selector.params).changes
  return cancelled
}

/** `POST …/workflows/:key/cancel`. */
export function cancelWorkflowRuns(
  db: Database,
  appId: string,
  workflowKey: string,
  body: CancelBody,
  actor: string,
  now: Date,
): number {
  return db
    .transaction(() => {
      const cancelled = cancelRuns(db, appId, cancelSelector(workflowKey, body), now)
      db.query('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)').run(
        now.toISOString(),
        actor,
        'notify.cancel',
        appId,
        JSON.stringify({ workflow: workflowKey, cancelled }),
      )
      return cancelled
    })
    .immediate()
}
