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
  if (body.recipients !== undefined) {
    const list = body.recipients
    if (!Array.isArray(list) || list.length === 0 || list.length > MAX_RECIPIENTS) {
      throw bad(`recipients must be a list of 1 to ${MAX_RECIPIENTS}`)
    }
    parsed.recipients = list.map((entry, index): NotifyRecipient => {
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
}

/** Writes a trigger. `replayed` is true when the answer is the first one for the same key and body. */
export function createTrigger(db: Database, input: TriggerInput): { answer: NotifyTriggerResponse; replayed: boolean } {
  const { appId, key, body, now } = input
  const at = now.toISOString()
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
      const triggerId = ulid(now.getTime())
      const actor = body.actor ?? input.actor
      const base = [
        triggerId,
        appId,
        key,
        input.version,
        input.idempotencyKey,
        input.bodyHash,
        JSON.stringify(body.data),
      ]
      if (body.audience !== undefined) {
        db.query(
          `INSERT INTO notify_triggers (id, app_id, workflow_key, version, idempotency_key, body_hash, data, audience,
           confirm, status, resolve_phase, resolved_recipients, cancellation_key, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'resolving', 'count', 0, ?, ?, ?)`,
        ).run(...base, JSON.stringify(body.audience), body.confirm, body.cancellationKey, actor, at)
        audit(db, input, triggerId, at)
        return { answer: { triggerId }, replayed: false }
      }
      const counts: Counts = { recipients: 0, installs: 0, unknownUsers: 0, noInstalls: 0 }
      const seen = new Set<string>()
      const addRun = (recipient: string, installs: string[] | null, installCount: number) => {
        const identity = `${recipient}\u0000${installs === null ? '*' : installs.join(',')}`
        if (seen.has(identity)) return
        seen.add(identity)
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
          at,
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
         confirm, status, resolved_recipients, counts, cancellation_key, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'ready', ?, ?, ?, ?, ?)`,
      ).run(...base, counts.recipients, JSON.stringify(counts), body.cancellationKey, actor, at)
      audit(db, input, triggerId, at)
      return {
        answer: answerOf({ id: triggerId, audience: null, counts: JSON.stringify(counts) } as TriggerRow),
        replayed: false,
      }
    })
    .immediate()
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
