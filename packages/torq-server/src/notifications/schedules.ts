// Schedules (notifications.md, section 4): `POST`, `GET` and `DELETE …/schedules`, and the engine's expansion of a
// schedule into one run per recipient at that recipient's local time.
//
// A repeat rule says a time of day, and the recipient's own time zone says when that is. The rules are worked out on a
// "wall clock" line: milliseconds written as if the zone were UTC. The wall time `W` of an occurrence is one instant in
// every zone's own clock, so `zonedToUtc(W, zone)` is when that recipient gets it (a nonexistent minute runs at the next
// valid one, an ambiguous one at the later instant). Zones lie between UTC-12 and UTC+14, so an occurrence's instants
// all fall within `[W - 14 h, W + 12 h]`.
//
// The engine expands one occurrence at a time, `LEAD_MS` before its earliest instant: it writes a trigger and a run for
// each recipient, waiting until that recipient's local time. `next_at` is the next occurrence's wall time, written
// as an ISO time. `last_at` is the last occurrence expanded. Both are in the row, so a restart loses nothing. Deleting a
// schedule cancels its runs that have not started.
import type { Database } from 'bun:sqlite'
import type {
  NotifyCreateScheduleResponse,
  NotifyRecipient,
  NotifySchedule,
  NotifyScheduleRepeat,
  NotifySchedulesResponse,
} from 'torq-protocol'
import { WORKFLOW_DAYS, type WorkflowDay } from 'torq-protocol/workflow'
import { isRecord } from 'torq-protocol'
import { NotifyHttpError } from './errors'
import { ulid } from './ids'
import { validZone, zonedToUtc } from './steps'
import { cancelRuns, parseRecipients, MAX_DATA_BYTES, writeTrigger } from './trigger'
import { headOf } from './workflows'

/** Recipients of one schedule. */
export const MAX_SCHEDULE_RECIPIENTS = 100
/** Repeat rules of one schedule. */
export const MAX_REPEATS = 5
/** Schedules of one app. */
export const MAX_SCHEDULES = 1000
/** The most schedules one slice expands. */
const EXPAND_PER_SLICE = 20
/** An occurrence is expanded this long before its earliest instant: the widest gap between a wall time and a zone. */
export const LEAD_MS = 14 * 3_600_000
/** A run whose time passed longer ago than this (the server was down) is not made. */
const MISSED_MS = 3_600_000

const HOUR = 3_600_000
const DAY = 86_400_000

const bad = (message: string) => new NotifyHttpError('invalid_request', message)

/** A repeat rule with its defaults filled in. */
interface Rule {
  frequency: NotifyScheduleRepeat['frequency']
  interval: number
  /** 0 for Monday to 6 for Sunday. Empty means the weekday of `scheduledAt`. */
  days: number[]
  dayOfMonth: number
  hours: number
  minutes: number
}

const MAX_INTERVAL = { hourly: 744, daily: 366, weekly: 53, monthly: 24 } as const

const intIn = (value: unknown, name: string, low: number, high: number): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < low || value > high) {
    throw bad(`${name} must be a whole number from ${low} to ${high}`)
  }
  return value
}

/** Checks the `repeats` list and returns the rules as stored (defaults filled in). */
function parseRepeats(value: unknown): NotifyScheduleRepeat[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_REPEATS) throw bad(`repeats must be a list of at most ${MAX_REPEATS}`)
  return value.map((entry, index): NotifyScheduleRepeat => {
    const where = `repeats[${index}]`
    if (!isRecord(entry)) throw bad(`${where} must be an object`)
    for (const name of Object.keys(entry)) {
      if (!['frequency', 'interval', 'days', 'dayOfMonth', 'hours', 'minutes'].includes(name)) {
        throw bad(`${where}.${name} is not a field of a repeat`)
      }
    }
    const frequency = entry.frequency
    if (frequency !== 'hourly' && frequency !== 'daily' && frequency !== 'weekly' && frequency !== 'monthly') {
      throw bad(`${where}.frequency must be hourly, daily, weekly or monthly`)
    }
    const rule: NotifyScheduleRepeat = {
      frequency,
      interval:
        entry.interval === undefined ? 1 : intIn(entry.interval, `${where}.interval`, 1, MAX_INTERVAL[frequency]),
      minutes: entry.minutes === undefined ? 0 : intIn(entry.minutes, `${where}.minutes`, 0, 55),
    }
    if ((rule.minutes as number) % 5 !== 0) throw bad(`${where}.minutes must be in steps of 5`)
    if (entry.hours !== undefined) {
      if (frequency === 'hourly') throw bad(`${where}.hours does not apply to an hourly repeat`)
      rule.hours = intIn(entry.hours, `${where}.hours`, 0, 23)
    } else if (frequency !== 'hourly') rule.hours = 0
    if (entry.days !== undefined) {
      if (frequency !== 'weekly') throw bad(`${where}.days is for weekly repeats`)
      const days = entry.days
      if (
        !Array.isArray(days) ||
        days.length === 0 ||
        days.length > 7 ||
        days.some((day) => !(WORKFLOW_DAYS as readonly unknown[]).includes(day)) ||
        new Set(days).size !== days.length
      ) {
        throw bad(`${where}.days must be a list of ${WORKFLOW_DAYS.join(', ')}, each once`)
      }
      rule.days = days as string[]
    }
    if (entry.dayOfMonth !== undefined) {
      if (frequency !== 'monthly') throw bad(`${where}.dayOfMonth is for monthly repeats`)
      rule.dayOfMonth = intIn(entry.dayOfMonth, `${where}.dayOfMonth`, 1, 31)
    }
    return rule
  })
}

function ruleOf(repeat: NotifyScheduleRepeat): Rule {
  return {
    frequency: repeat.frequency,
    interval: repeat.interval ?? 1,
    days: (repeat.days ?? []).map((day) => WORKFLOW_DAYS.indexOf(day as WorkflowDay)).sort((a, b) => a - b),
    dayOfMonth: repeat.dayOfMonth ?? 1,
    hours: repeat.hours ?? 0,
    minutes: repeat.minutes ?? 0,
  }
}

/** The first wall time after `after` that a rule makes, counting its intervals from the start. */
function nextOfRule(rule: Rule, start: number, after: number): number {
  const time = rule.hours * HOUR + rule.minutes * 60_000
  switch (rule.frequency) {
    case 'hourly': {
      const base = Math.floor(start / HOUR) * HOUR + rule.minutes * 60_000
      const step = rule.interval * HOUR
      return base + Math.ceil((after + 1 - base) / step) * step
    }
    case 'daily': {
      const base = Math.floor(start / DAY) * DAY + time
      const step = rule.interval * DAY
      return base + Math.ceil((after + 1 - base) / step) * step
    }
    case 'weekly': {
      const day0 = Math.floor(start / DAY) * DAY
      const weekday = (new Date(day0).getUTCDay() + 6) % 7
      const weekStart = day0 - weekday * DAY
      const days = rule.days.length > 0 ? rule.days : [weekday]
      let week = Math.ceil(Math.floor((after - time - weekStart) / (7 * DAY)) / rule.interval) * rule.interval
      for (;;) {
        for (const day of days) {
          const at = weekStart + week * 7 * DAY + day * DAY + time
          if (at > after) return at
        }
        week += rule.interval
      }
    }
    case 'monthly': {
      const first = new Date(start)
      const startMonth = first.getUTCFullYear() * 12 + first.getUTCMonth()
      const stamp = (month: number): number => {
        const year = Math.floor(month / 12)
        const index = month - year * 12
        // A month without the day (the 31st in April) uses its last day.
        const last = new Date(Date.UTC(year, index + 1, 0)).getUTCDate()
        return Date.UTC(year, index, Math.min(rule.dayOfMonth, last)) + time
      }
      const when = new Date(after)
      const afterMonth = when.getUTCFullYear() * 12 + when.getUTCMonth()
      let k = Math.ceil((afterMonth - 1 - startMonth) / rule.interval)
      for (;;) {
        const at = stamp(startMonth + k * rule.interval)
        if (at > after) return at
        k++
      }
    }
  }
}

/** The first wall time after `after` that any rule makes. */
export function nextOccurrence(rules: Rule[], start: number, after: number): number {
  return Math.min(...rules.map((rule) => nextOfRule(rule, start, after)))
}

const isoTime = (value: unknown, name: string): number => {
  const ms = typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) : Number.NaN
  if (Number.isNaN(ms)) throw bad(`${name} must be an ISO 8601 time such as 2027-03-01T09:00:00Z`)
  return ms
}

interface Row {
  id: string
  app_id: string
  workflow_key: string
  recipients: string
  data: string | null
  repeats: string | null
  scheduled_at: string
  ending_at: string | null
  next_at: string | null
  last_at: string | null
  created_by: string
}

/** `POST …/schedules`. */
export function createSchedule(
  db: Database,
  appId: string,
  body: Record<string, unknown>,
  actor: string,
  now: Date,
): NotifyCreateScheduleResponse {
  for (const name of Object.keys(body)) {
    if (!['workflow', 'recipients', 'data', 'scheduledAt', 'repeats', 'endingAt'].includes(name)) {
      throw bad(`${name} is not a field of a schedule`)
    }
  }
  if (typeof body.workflow !== 'string' || body.workflow === '') throw bad('workflow is required')
  const recipients: NotifyRecipient[] = parseRecipients(body.recipients, MAX_SCHEDULE_RECIPIENTS)
  const data = body.data ?? {}
  if (!isRecord(data)) throw bad('data must be an object')
  if (new TextEncoder().encode(JSON.stringify(data)).length > MAX_DATA_BYTES) throw bad('data may be at most 32 KB')
  const scheduledAt = isoTime(body.scheduledAt, 'scheduledAt')
  const repeats = parseRepeats(body.repeats)
  const endingAt = body.endingAt === undefined ? null : isoTime(body.endingAt, 'endingAt')
  if (endingAt !== null && endingAt <= scheduledAt) throw bad('endingAt must be after scheduledAt')
  if (repeats.length === 0 && scheduledAt < now.getTime() - MISSED_MS) {
    throw bad('scheduledAt is in the past; a schedule without repeats runs once')
  }
  return db
    .transaction((): NotifyCreateScheduleResponse => {
      if (!headOf(db, appId, body.workflow as string)) throw new NotifyHttpError('workflow', 'no such workflow')
      const count = db.query('SELECT COUNT(*) AS n FROM notify_schedules WHERE app_id = ?').get(appId) as { n: number }
      if (count.n >= MAX_SCHEDULES)
        throw new NotifyHttpError('conflict', `an app has at most ${MAX_SCHEDULES} schedules`)
      const id = ulid(now.getTime())
      const first =
        repeats.length === 0
          ? scheduledAt
          : nextOccurrence(repeats.map(ruleOf), scheduledAt, scheduledAt - 15 * HOUR - 1)
      const nextAt = endingAt !== null && first - LEAD_MS > endingAt ? null : new Date(first).toISOString()
      const at = now.toISOString()
      db.query(
        `INSERT INTO notify_schedules (id, app_id, workflow_key, recipients, data, repeats, scheduled_at, ending_at,
           next_at, last_at, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      ).run(
        id,
        appId,
        body.workflow as string,
        JSON.stringify(recipients),
        JSON.stringify(data),
        JSON.stringify(repeats),
        new Date(scheduledAt).toISOString(),
        endingAt === null ? null : new Date(endingAt).toISOString(),
        nextAt,
        actor,
        at,
      )
      db.query('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)').run(
        at,
        actor,
        'notify.schedule.create',
        appId,
        JSON.stringify({ id, workflow: body.workflow }),
      )
      return { id, nextAt }
    })
    .immediate()
}

/** `GET …/schedules`. */
export function listSchedules(db: Database, appId: string): NotifySchedulesResponse {
  const rows = db.query('SELECT * FROM notify_schedules WHERE app_id = ? ORDER BY created_at, id').all(appId) as Row[]
  const items: NotifySchedule[] = rows.map((row) => ({
    id: row.id,
    workflow: row.workflow_key,
    recipients: JSON.parse(row.recipients) as NotifyRecipient[],
    scheduledAt: row.scheduled_at,
    repeats: JSON.parse(row.repeats ?? '[]') as NotifyScheduleRepeat[],
    endingAt: row.ending_at,
    nextAt: row.next_at,
    lastAt: row.last_at,
  }))
  return { items }
}

/** `DELETE …/schedules/:id`: removes the schedule and cancels the runs it wrote that have not started. */
export function deleteSchedule(db: Database, appId: string, id: string, actor: string, now: Date): void {
  db.transaction(() => {
    const removed = db.query('DELETE FROM notify_schedules WHERE id = ? AND app_id = ?').run(id, appId)
    if (removed.changes === 0) throw new NotifyHttpError('schedule', 'no such schedule')
    const cancelled = cancelRuns(
      db,
      appId,
      { sql: 'trigger_id IN (SELECT id FROM notify_triggers WHERE schedule_id = ?)', params: [id] },
      now,
    )
    db.query('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)').run(
      now.toISOString(),
      actor,
      'notify.schedule.delete',
      appId,
      JSON.stringify({ id, cancelled }),
    )
  }).immediate()
}

/** A recipient's time zone: the user's, then their most recently registered install's, then UTC. */
function zoneOf(db: Database, appId: string, recipient: string, installs: string[] | null): string {
  const id = recipient.slice(2)
  if (recipient.startsWith('u:')) {
    const user = db.query('SELECT timezone FROM notify_users WHERE app_id = ? AND user_id = ?').get(appId, id) as {
      timezone: string | null
    } | null
    if (user?.timezone && validZone(user.timezone)) return user.timezone
  }
  const install =
    installs !== null
      ? (db
          .query(
            `SELECT timezone FROM notify_installs WHERE app_id = ? AND install_id IN (SELECT value FROM json_each(?))
             ORDER BY updated_at DESC, install_id LIMIT 1`,
          )
          .get(appId, JSON.stringify(installs)) as { timezone: string | null } | null)
      : (db
          .query(
            `SELECT timezone FROM notify_installs WHERE app_id = ? AND ${recipient.startsWith('u:') ? 'user_id' : 'install_id'} = ?
             ORDER BY updated_at DESC, install_id LIMIT 1`,
          )
          .get(appId, id) as { timezone: string | null } | null)
  return install?.timezone && validZone(install.timezone) ? install.timezone : 'UTC'
}

/** The earliest moment a schedule needs the engine, or null. */
export function nextScheduleAt(db: Database): number | null {
  const row = db.query('SELECT MIN(next_at) AS at FROM notify_schedules WHERE next_at IS NOT NULL').get() as {
    at: string | null
  }
  return row.at === null ? null : Date.parse(row.at) - LEAD_MS
}

/**
 * Expands the schedules that are due: one occurrence of each, so a schedule that fell behind catches up over several
 * slices. Returns true when more is due.
 */
export function expandDueSchedules(db: Database, now: Date, outOfTime: () => boolean): boolean {
  const nowMs = now.getTime()
  const due = db
    .query('SELECT * FROM notify_schedules WHERE next_at IS NOT NULL AND next_at <= ? ORDER BY next_at LIMIT ?')
    .all(new Date(nowMs + LEAD_MS).toISOString(), EXPAND_PER_SLICE) as Row[]
  for (const row of due) {
    if (outOfTime()) return true
    expand(db, row, now)
  }
  return due.length === EXPAND_PER_SLICE
}

function expand(db: Database, row: Row, now: Date): void {
  const nowMs = now.getTime()
  const repeats = JSON.parse(row.repeats ?? '[]') as NotifyScheduleRepeat[]
  const recipients = JSON.parse(row.recipients) as NotifyRecipient[]
  const start = Date.parse(row.scheduled_at)
  const endingAt = row.ending_at === null ? null : Date.parse(row.ending_at)
  const setNext = (lastWall: number | null, nextWall: number | null) =>
    db
      .query('UPDATE notify_schedules SET last_at = COALESCE(?, last_at), next_at = ? WHERE id = ?')
      .run(
        lastWall === null ? null : new Date(lastWall).toISOString(),
        nextWall === null || (endingAt !== null && nextWall - LEAD_MS > endingAt)
          ? null
          : new Date(nextWall).toISOString(),
        row.id,
      )

  if (repeats.length === 0) {
    // A schedule without repeats runs once, at one instant for everybody. One the server missed by over an hour is dropped.
    const missed = start < nowMs - MISSED_MS
    writeOccurrence(db, row, recipients, () => (missed ? null : row.scheduled_at), now)
    setNext(start, null)
    return
  }
  const rules = repeats.map(ruleOf)
  // Occurrences whose every instant is long past are skipped over without being made.
  const after = Math.max(
    row.last_at === null ? -Infinity : Date.parse(row.last_at),
    start - 15 * HOUR - 1,
    nowMs - LEAD_MS,
  )
  const wall = nextOccurrence(rules, start, after)
  if (wall - LEAD_MS > nowMs) {
    // The server was down past some occurrences, and the next one is not due yet.
    setNext(null, wall)
    return
  }
  writeOccurrence(
    db,
    row,
    recipients,
    (recipient, installs) => {
      const instant = zonedToUtc(wall, zoneOf(db, row.app_id, recipient, installs))
      if (instant < start || (endingAt !== null && instant > endingAt) || instant < nowMs - MISSED_MS) return null
      return new Date(instant).toISOString()
    },
    now,
  )
  setNext(wall, nextOccurrence(rules, start, wall))
}

/** One occurrence: a trigger of the workflow's head version, with a run for each recipient. */
function writeOccurrence(
  db: Database,
  row: Row,
  recipients: NotifyRecipient[],
  wakeAt: (recipient: string, installs: string[] | null) => string | null,
  now: Date,
): void {
  const head = headOf(db, row.app_id, row.workflow_key)
  // A workflow that was switched off, or never pushed again, makes no runs; the schedule goes on.
  if (!head || !head.active) return
  writeTrigger(db, {
    appId: row.app_id,
    key: row.workflow_key,
    version: head.version,
    body: {
      recipients,
      data: JSON.parse(row.data ?? '{}') as Record<string, unknown>,
      actor: null,
      cancellationKey: null,
      confirm: null,
    },
    bodyHash: '',
    idempotencyKey: null,
    actor: row.created_by,
    now,
    schedule: { id: row.id, wakeAt },
  })
}
