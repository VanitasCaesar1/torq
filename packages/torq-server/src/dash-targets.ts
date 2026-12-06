// The notification targets' routes (dashboard.md, "Console API"): list, add, switch on or off and re-scope, delete, and
// Send test. They need an owner's browser session. URLs and secrets are write-only: no route returns them.
import {
  TARGET_SEVERITIES,
  type AlertTarget,
  type AlertTargetKind,
  type AlertTargetsResponse,
  type CreateAlertTargetResponse,
  type PatchAlertTargetResponse,
  type TargetSeverity,
} from 'torq-protocol'
import { deploymentName } from './checks/notify'
import { requestNow } from './clock'
import type { DashContext } from './dash'
import { readObject } from './dash-team'
import { randomToken } from './encoding'
import { HttpError, json } from './http'
import { deliver } from './notify/deliver'
import { MAX_ADDRESSES, parseAddresses } from './notify/email'
import { testNotice } from './notify/message'
import { checkTargetUrl } from './notify/url'
import { actorOf } from './permissions'

const MAX_NAME_LENGTH = 60
const COLUMNS = 'id, kind, name, severities, enabled, created_by, last_error, last_error_at'

interface TargetRow {
  id: string
  kind: AlertTargetKind
  name: string
  severities: string
  enabled: number
  created_by: string
  last_error: string | null
  last_error_at: string | null
}

function toTarget(row: TargetRow): AlertTarget {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    // Always in the one order, so the stored text and the comparison of two lists agree.
    severities: TARGET_SEVERITIES.filter((severity) => row.severities.split(',').includes(severity)),
    enabled: row.enabled === 1,
    createdBy: row.created_by,
    lastError: row.last_error,
    lastErrorAt: row.last_error_at,
  }
}

/** A non-empty list of `alert` and `report`, with no repeats, in the one order. */
function parseSeverities(value: unknown): TargetSeverity[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new HttpError('invalid_request', 'severities must be a list with at least one of alert and report')
  }
  for (const entry of value) {
    if (!TARGET_SEVERITIES.includes(entry as TargetSeverity)) {
      throw new HttpError('invalid_request', 'severities may hold only alert and report')
    }
  }
  return TARGET_SEVERITIES.filter((severity) => value.includes(severity))
}

function refuseUnknown(body: Record<string, unknown>, known: readonly string[]): void {
  for (const key of Object.keys(body)) {
    if (!known.includes(key)) throw new HttpError('invalid_request', `unknown field: ${key}`)
  }
}

/**
 * Remembers the console's address, for the links in a message: a run has no request to take it from. Only an owner's
 * session reaches these routes, so the address is the one an owner reached the console at. Written only when it differs.
 */
const rememberConsole = (db: D1Database, url: URL) =>
  db
    .prepare(
      `INSERT INTO settings (key, value) VALUES ('console_url', ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE value <> excluded.value`,
    )
    .bind(url.origin)

async function findTarget(db: D1Database, id: string): Promise<TargetRow> {
  const row = await db.prepare(`SELECT ${COLUMNS} FROM alert_targets WHERE id = ?`).bind(id).first<TargetRow>()
  if (!row) throw new HttpError('not_found', 'no such target')
  return row
}

/** `GET /v1/dash/alert-targets`, in the order they were added. */
export async function listTargets({ env }: DashContext): Promise<Response> {
  const { results } = await env.DB.prepare(`SELECT ${COLUMNS} FROM alert_targets ORDER BY rowid`).all<TargetRow>()
  const body: AlertTargetsResponse = { targets: results.map(toTarget) }
  return json(body)
}

/**
 * `POST /v1/dash/alert-targets`: `{ kind, name, url, severities? }`, or `{ kind: 'email', name, addresses, severities? }`
 * with 1 to 5 addresses. A webhook gets a signing secret, which the answer shows once. An email target stores no URL: the
 * message goes to Resend, with the key from the Worker's secret.
 */
export async function createTarget({ env, request, url, principal }: DashContext): Promise<Response> {
  const body = await readObject(request)
  refuseUnknown(body, ['kind', 'name', 'url', 'addresses', 'severities'])
  const kind = body.kind
  if (kind !== 'slack' && kind !== 'discord' && kind !== 'webhook' && kind !== 'email') {
    throw new HttpError('invalid_request', 'kind must be slack, discord, webhook or email')
  }
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (name === '' || Array.from(name).length > MAX_NAME_LENGTH) {
    throw new HttpError('invalid_request', `name must be 1 to ${MAX_NAME_LENGTH} characters`)
  }
  let target: string | null = null
  let addresses: string[] | null = null
  if (kind === 'email') {
    if ('url' in body) throw new HttpError('invalid_request', 'an email target has addresses, not a url')
    addresses = parseAddresses(body.addresses)
    if (addresses === null) {
      throw new HttpError('invalid_request', `addresses must be a list of 1 to ${MAX_ADDRESSES} email addresses`)
    }
  } else {
    if ('addresses' in body) throw new HttpError('invalid_request', 'only an email target has addresses')
    target = checkTargetUrl(body.url)
  }
  const severities = body.severities === undefined ? (['alert'] as TargetSeverity[]) : parseSeverities(body.severities)
  const id = randomToken(12)
  const secret = kind === 'webhook' ? `whsec_${randomToken(32)}` : null
  const actor = actorOf(principal)
  const at = requestNow(env, request).toISOString()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO alert_targets (id, kind, name, url, secret, addresses, severities, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, kind, name, target, secret, addresses?.join(',') ?? null, severities.join(','), actor),
    env.DB.prepare('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)').bind(
      at,
      actor,
      'alert_target.changed',
      id,
      JSON.stringify({ change: 'added', kind, name }),
    ),
    rememberConsole(env.DB, url),
  ])
  const response: CreateAlertTargetResponse = {
    target: toTarget(await findTarget(env.DB, id)),
    ...(secret === null ? {} : { secret }),
  }
  return json(response)
}

/**
 * `PATCH /v1/dash/alert-targets/:id`: `{ enabled?, severities? }`, nothing else. A body that changes nothing answers 200
 * and writes nothing. A change writes one `alert_target.updated` row with what changed, in the same batch, under the
 * update's own `WHERE`, so a request that lost a race to an identical one writes none.
 */
export async function patchTarget(
  { env, request, url, principal }: DashContext,
  match: RegExpExecArray,
): Promise<Response> {
  const id = decodeURIComponent(match[1] ?? '')
  const body = await readObject(request)
  refuseUnknown(body, ['enabled', 'severities'])
  if ('enabled' in body && typeof body.enabled !== 'boolean') {
    throw new HttpError('invalid_request', 'enabled must be true or false')
  }
  const severities = 'severities' in body ? parseSeverities(body.severities) : undefined
  const current = await findTarget(env.DB, id)
  const before = toTarget(current)

  const detail: Record<string, unknown> = {}
  const sets: string[] = []
  const setBinds: unknown[] = []
  const differs: string[] = []
  const differBinds: unknown[] = []
  if (typeof body.enabled === 'boolean' && body.enabled !== before.enabled) {
    detail.enabled = body.enabled
    sets.push('enabled = ?')
    setBinds.push(body.enabled ? 1 : 0)
    differs.push('enabled <> ?')
    differBinds.push(body.enabled ? 1 : 0)
  }
  if (severities !== undefined && severities.join(',') !== before.severities.join(',')) {
    detail.severities = severities
    sets.push('severities = ?')
    setBinds.push(severities.join(','))
    differs.push('severities <> ?')
    differBinds.push(severities.join(','))
  }
  if (sets.length === 0) return json({ target: before } satisfies PatchAlertTargetResponse)

  const where = `id = ? AND (${differs.join(' OR ')})`
  const binds = [id, ...differBinds]
  const at = requestNow(env, request).toISOString()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO audit (at, actor, action, target, detail)
       SELECT ?, ?, 'alert_target.updated', id, json_patch(json_object('name', name), json(?)) FROM alert_targets WHERE ${where}`,
    ).bind(at, actorOf(principal), JSON.stringify(detail), ...binds),
    env.DB.prepare(`UPDATE alert_targets SET ${sets.join(', ')} WHERE ${where}`).bind(...setBinds, ...binds),
    rememberConsole(env.DB, url),
  ])
  return json({ target: toTarget(await findTarget(env.DB, id)) } satisfies PatchAlertTargetResponse)
}

/** `DELETE /v1/dash/alert-targets/:id`: the target goes, and so do its unsent messages. */
export async function deleteTarget(
  { env, request, principal }: DashContext,
  match: RegExpExecArray,
): Promise<Response> {
  const id = decodeURIComponent(match[1] ?? '')
  const at = requestNow(env, request).toISOString()
  const [, , removed] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO audit (at, actor, action, target, detail)
       SELECT ?, ?, 'alert_target.changed', id, json_object('change', 'deleted', 'kind', kind, 'name', name)
       FROM alert_targets WHERE id = ?`,
    ).bind(at, actorOf(principal), id),
    env.DB.prepare('DELETE FROM outbox WHERE target_id = ?').bind(id),
    env.DB.prepare('DELETE FROM alert_targets WHERE id = ?').bind(id),
  ])
  if (removed?.meta.changes !== 1) throw new HttpError('not_found', 'no such target')
  return json({ ok: true })
}

/**
 * `POST /v1/dash/alert-targets/:id/test`: sends a test message now, whether the target is on or off. It answers `ok`
 * when the other side accepted it. Otherwise it answers 502 with a short reason that never holds the URL.
 */
export async function testTarget({ env, request, url }: DashContext, match: RegExpExecArray): Promise<Response> {
  const id = decodeURIComponent(match[1] ?? '')
  const target = await env.DB.prepare('SELECT kind, url, secret, addresses FROM alert_targets WHERE id = ?')
    .bind(id)
    .first<{ kind: string; url: string | null; secret: string | null; addresses: string | null }>()
  if (!target) throw new HttpError('not_found', 'no such target')
  const { results } = await env.DB.prepare(
    "SELECT key, value FROM settings WHERE key IN ('name', 'console_url', 'email_from')",
  ).all<{
    key: string
    value: string
  }>()
  const stored = new Map(results.map((row) => [row.key, row.value]))
  const consoleUrl = stored.get('console_url') ?? url.origin
  const now = requestNow(env, request)
  const notice = testNotice(deploymentName(stored.get('name') ?? null, consoleUrl), consoleUrl, now)
  const delivery = await deliver(target, notice, env.NOTIFY_FETCH ?? fetch, now, {
    apiKey: env.RESEND_API_KEY,
    from: stored.get('email_from') ?? null,
  })
  if (!delivery.ok) throw new HttpError('bad_gateway', `the target did not take the message: ${delivery.error}`)
  return json({ ok: true })
}
