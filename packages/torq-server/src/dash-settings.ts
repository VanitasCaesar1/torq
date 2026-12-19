// `GET` and `PATCH /v1/dash/settings`: the deployment's settings (dashboard.md, "Console API"). Defaults live in code,
// so a missing row means the default and nothing is seeded.
import type { DashSettings } from 'torq-protocol'
import { requestNow } from './clock'
import type { DashContext } from './dash'
import { readObject } from './dash-team'
import { HttpError, json } from './http'
import { isSender } from './alerts/email'
import { actorOf } from './permissions'

const MAX_NAME_LENGTH = 60
const MAX_EMAIL_LENGTH = 254

const DEFAULTS = {
  retentionDays: 180,
  feedbackDailyReports: 500,
  feedbackDailyBytes: 209_715_200,
  errorDaily: 2000,
  launchNewBinaries: 1000,
  launchNewEmbeddedRows: 5000,
}

/** The API's key, and the `settings.key` it is stored under. */
const KEYS = [
  ['name', 'name'],
  ['retentionDays', 'retention_days'],
  ['emailFrom', 'email_from'],
  ['feedbackDailyReports', 'feedback_daily_reports'],
  ['feedbackDailyBytes', 'feedback_daily_bytes'],
  ['errorDaily', 'error_daily'],
  ['launchNewBinaries', 'launch_new_binaries'],
  ['launchNewEmbeddedRows', 'launch_new_embedded_rows'],
] as const

type Key = keyof DashSettings

async function readSettings(env: DashContext['env'], url: URL): Promise<DashSettings> {
  const { results } = await env.DB.prepare(
    `SELECT key, value FROM settings WHERE key IN (${KEYS.map(() => '?').join(', ')})`,
  )
    .bind(...KEYS.map(([, column]) => column))
    .all<{ key: string; value: string }>()
  const stored = new Map(results.map((row) => [row.key, row.value]))
  const whole = (column: string, fallback: number) => {
    const value = Number(stored.get(column))
    return stored.has(column) && Number.isSafeInteger(value) ? value : fallback
  }
  return {
    // A deployment nobody has named is known by its console's host.
    name: stored.get('name') ?? url.hostname,
    retentionDays: whole('retention_days', DEFAULTS.retentionDays),
    emailFrom: stored.get('email_from') ?? null,
    feedbackDailyReports: whole('feedback_daily_reports', DEFAULTS.feedbackDailyReports),
    feedbackDailyBytes: whole('feedback_daily_bytes', DEFAULTS.feedbackDailyBytes),
    errorDaily: whole('error_daily', DEFAULTS.errorDaily),
    launchNewBinaries: whole('launch_new_binaries', DEFAULTS.launchNewBinaries),
    launchNewEmbeddedRows: whole('launch_new_embedded_rows', DEFAULTS.launchNewEmbeddedRows),
  }
}

export async function getSettings({ env, url }: DashContext): Promise<Response> {
  return json(await readSettings(env, url))
}

/** The most `errorDaily` takes. 0 is allowed: it stops new error groups. */
const MAX_ERROR_DAILY = 50_000

/** The most `launchNewBinaries` and `launchNewEmbeddedRows` take. 0 is refused: it would stop every new build. */
const MAX_LAUNCH_NEW_BINARIES = 100_000
const MAX_LAUNCH_NEW_EMBEDDED_ROWS = 1_000_000

function wholeNumber(key: string, value: unknown): number {
  if (key === 'errorDaily') {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_ERROR_DAILY) {
      throw new HttpError('invalid_request', `errorDaily must be a whole number from 0 to ${MAX_ERROR_DAILY}`)
    }
    return value
  }
  if (key === 'launchNewBinaries') {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_LAUNCH_NEW_BINARIES) {
      throw new HttpError(
        'invalid_request',
        `launchNewBinaries must be a whole number from 1 to ${MAX_LAUNCH_NEW_BINARIES}`,
      )
    }
    return value
  }
  if (key === 'launchNewEmbeddedRows') {
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > MAX_LAUNCH_NEW_EMBEDDED_ROWS
    ) {
      throw new HttpError(
        'invalid_request',
        `launchNewEmbeddedRows must be a whole number from 1 to ${MAX_LAUNCH_NEW_EMBEDDED_ROWS}`,
      )
    }
    return value
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new HttpError('invalid_request', `${key} must be a whole number, 1 or more`)
  }
  return value
}

/** A value for one key, checked, in the form it is compared and stored in. `emailFrom: null` clears it. */
function checked(key: Key, value: unknown): string | number | null {
  switch (key) {
    case 'name': {
      const name = typeof value === 'string' ? value.trim() : ''
      if (name === '' || Array.from(name).length > MAX_NAME_LENGTH) {
        throw new HttpError('invalid_request', `name must be 1 to ${MAX_NAME_LENGTH} characters`)
      }
      return name
    }
    case 'emailFrom': {
      if (value === null) return null
      const from = typeof value === 'string' ? value.trim() : ''
      // An address, or `Name <address>`: it goes into a request to Resend as the `from`.
      if (from.length > MAX_EMAIL_LENGTH || !isSender(from)) {
        throw new HttpError('invalid_request', 'emailFrom must be an email address, or null to clear it')
      }
      return from
    }
    default:
      return wholeNumber(key, value)
  }
}

/**
 * `PATCH`: any subset of the keys. Only the keys whose value really changes are written, and they are logged as one
 * `settings.changed` row, in the same batch, with their names. A request that changes nothing writes nothing.
 */
export async function patchSettings({ env, request, url, principal }: DashContext): Promise<Response> {
  const body = await readObject(request)
  const known = new Set<string>(KEYS.map(([key]) => key))
  for (const key of Object.keys(body)) {
    if (!known.has(key)) throw new HttpError('invalid_request', `unknown setting: ${key}`)
  }
  const current = await readSettings(env, url)
  const statements: D1PreparedStatement[] = []
  const changed: string[] = []
  for (const [key, column] of KEYS) {
    if (!(key in body)) continue
    const value = checked(key, body[key])
    if (value === current[key]) continue
    changed.push(key)
    statements.push(
      value === null
        ? env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(column)
        : env.DB.prepare(
            'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
          ).bind(column, String(value)),
    )
  }
  if (changed.length === 0) return json(current)
  statements.push(
    env.DB.prepare('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, NULL, ?)').bind(
      requestNow(env, request).toISOString(),
      actorOf(principal),
      'settings.changed',
      JSON.stringify({ keys: changed }),
    ),
  )
  await env.DB.batch(statements)
  return json(await readSettings(env, url))
}
