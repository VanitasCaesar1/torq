// The notification targets' routes (dashboard.md, "Console API"): list, add, switch on or off and re-scope, delete,
// Send test, and Send again. They need an owner's browser session. URLs and secrets are write-only: no route returns them.
import {
  TARGET_SEVERITIES,
  type AlertTarget,
  type AlertTargetKind,
  type AlertTargetsResponse,
  type CreateAlertTargetResponse,
  type PatchAlertTargetResponse,
  type ResendAlertTargetResponse,
  type TargetSeverity,
} from 'torq-protocol'
import { deploymentName, TAKES } from './checks/notify'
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
/** How far back a message Torq gave up on still counts as undelivered, and can be sent again. */
const UNDELIVERED_DAYS = 7
/** The most messages one Send again queues. A run sends 20 at a time, so this is a few runs, not a flood. */
const RESEND_LIMIT = 50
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

function toTarget(row: TargetRow, undelivered = 0): AlertTarget {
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
    undelivered,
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

/**
 * The outbox rows of target `t` that are undelivered messages: a row Torq gave up on (`sent_at` set, with an error that
 * is not a close) in the last 7 days, whose item still exists and whose severity the target still takes, and that no
 * later row for the same item and target follows. A later row, sent or not, means the message was tried again, or went
 * out again 24 hours on, or was already sent again: it is not counted twice. `o2.id > o.id` lets SQLite look only at
 * the rows after `o`. The parameters are the start of the 7 days, and the target when `one` is set.
 */
const undeliveredFrom = (one: boolean) => `FROM outbox o
  JOIN alert_targets t ON t.id = o.target_id
  JOIN items i ON i.id = o.item_id AND ${TAKES}
  WHERE o.sent_at >= ? AND o.error IS NOT NULL AND o.error NOT IN ('target_off', 'item_gone')${one ? ' AND o.target_id = ?' : ''}
    AND NOT EXISTS (SELECT 1 FROM outbox o2 WHERE o2.id > o.id AND o2.item_id = o.item_id AND o2.target_id = o.target_id)`

const undeliveredSince = (now: Date) => new Date(now.getTime() - UNDELIVERED_DAYS * 24 * 3_600_000).toISOString()

/** The count of undelivered messages for every target that has one, in one grouped query. */
const undeliveredCounts = (db: D1Database, now: Date) =>
  db
    .prepare(`SELECT o.target_id AS id, COUNT(*) AS n ${undeliveredFrom(false)} GROUP BY o.target_id`)
    .bind(undeliveredSince(now))

/** One target as the console reads it, with its count of undelivered messages. */
async function readTarget(db: D1Database, id: string, now: Date): Promise<AlertTarget> {
  const [row, counted] = await db.batch([
    db.prepare(`SELECT ${COLUMNS} FROM alert_targets WHERE id = ?`).bind(id),
    db.prepare(`SELECT COUNT(*) AS n ${undeliveredFrom(true)}`).bind(undeliveredSince(now), id),
  ])
  const found = row?.results[0] as TargetRow | undefined
  if (!found) throw new HttpError('not_found', 'no such target')
  return toTarget(found, (counted?.results[0] as { n: number } | undefined)?.n ?? 0)
}

/** `GET /v1/dash/alert-targets`, in the order they were added, each with its count of undelivered messages. */
export async function listTargets({ env, request }: DashContext): Promise<Response> {
  const [targets, counts] = await env.DB.batch([
    env.DB.prepare(`SELECT ${COLUMNS} FROM alert_targets ORDER BY rowid`),
    undeliveredCounts(env.DB, requestNow(env, request)),
  ])
  const undelivered = new Map(((counts?.results ?? []) as { id: string; n: number }[]).map((row) => [row.id, row.n]))
  const body: AlertTargetsResponse = {
    targets: ((targets?.results ?? []) as TargetRow[]).map((row) => toTarget(row, undelivered.get(row.id) ?? 0)),
  }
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
  const now = requestNow(env, request)
  if (sets.length === 0) return json({ target: await readTarget(env.DB, id, now) } satisfies PatchAlertTargetResponse)

  const where = `id = ? AND (${differs.join(' OR ')})`
  const binds = [id, ...differBinds]
  const at = now.toISOString()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO audit (at, actor, action, target, detail)
       SELECT ?, ?, 'alert_target.updated', id, json_patch(json_object('name', name), json(?)) FROM alert_targets WHERE ${where}`,
    ).bind(at, actorOf(principal), JSON.stringify(detail), ...binds),
    env.DB.prepare(`UPDATE alert_targets SET ${sets.join(', ')} WHERE ${where}`).bind(...setBinds, ...binds),
    rememberConsole(env.DB, url),
  ])
  return json({ target: await readTarget(env.DB, id, now) } satisfies PatchAlertTargetResponse)
}

/**
 * `POST /v1/dash/alert-targets/:id/resend`: Send again. It queues one new outbox row, due now, for each undelivered
 * message of the target (the newest 50), and answers how many. Nothing is sent here: the rows go out with the next
 * run, through the normal send step and retry schedule, and the message is built then, from the item as it is.
 *
 * The rows are new, and the old ones stay as they are. The email path gives Resend `Idempotency-Key:
 * torq-<target>-<outbox id>`, and Resend drops a repeat of a key for 24 hours: a new row has a new id, so its key is
 * new, where resetting the old row would send the old key again.
 *
 * The audit row and the new rows read the same undelivered messages, in one batch. Once the rows are in, the old ones
 * have a later row and no longer count, so a second request, even one that runs at once, queues nothing and writes no
 * audit row.
 */
export async function resendTarget(
  { env, request, url, principal }: DashContext,
  match: RegExpExecArray,
): Promise<Response> {
  const id = decodeURIComponent(match[1] ?? '')
  // No body, or an empty object, like Send test's: there is nothing to say but which target.
  const text = await request.text()
  if (text.trim() !== '') {
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      throw new HttpError('invalid_request', 'body is not valid JSON')
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new HttpError('invalid_request', 'body must be an object')
    }
    refuseUnknown(body as Record<string, unknown>, [])
  }
  const target = await findTarget(env.DB, id)
  if (target.enabled !== 1) throw new HttpError('conflict', 'switch the target on first')
  const now = requestNow(env, request)
  const since = undeliveredSince(now)
  const newest = `SELECT o.item_id, o.target_id ${undeliveredFrom(true)} ORDER BY o.id DESC LIMIT ${RESEND_LIMIT}`
  const [, inserted] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO audit (at, actor, action, target, detail)
       SELECT ?, ?, 'alert_target.resent', t.id, json_object('name', t.name, 'count', q.n)
       FROM alert_targets t, (SELECT COUNT(*) AS n FROM (${newest})) q
       WHERE t.id = ? AND q.n > 0`,
    ).bind(now.toISOString(), actorOf(principal), since, id, id),
    env.DB.prepare(
      `INSERT INTO outbox (item_id, target_id, next_at) SELECT item_id, target_id, ? FROM (${newest})`,
    ).bind(now.toISOString(), since, id),
    rememberConsole(env.DB, url),
  ])
  const response: ResendAlertTargetResponse = { queued: inserted?.meta.changes ?? 0 }
  return json(response)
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
