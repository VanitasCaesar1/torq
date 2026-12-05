// The device Worker's feedback routes (dashboard.md, "Feedback (PR 21)"): `POST /v1/feedback` takes an app user's report
// and an optional screenshot, and `GET /v1/feedback/replies` gives the app the team's replies to its report. Nothing
// here runs on the launch path: `device.ts` reaches this file only for these two paths.
import {
  FEEDBACK_LIMITS,
  ValidationError,
  parseFeedbackReport,
  type FeedbackRepliesResponse,
  type FeedbackReport,
  type FeedbackResponse,
} from 'torq-protocol'
import { randomToken, sha256Url } from './encoding'
import type { DeviceEnv } from './env'
import { HttpError, json } from './http'

/** One install may send this many reports a UTC day. */
const INSTALL_DAILY_REPORTS = 50
/** The deployment's daily caps when `settings` has none (Settings → Feedback changes them). */
const DEFAULT_DAILY_REPORTS = 500
const DEFAULT_DAILY_BYTES = 209_715_200
const TOO_MANY = 'too many reports; try later'

/** Cloudflare's own header, which a client can't set. */
const clientIp = (request: Request) => request.headers.get('cf-connecting-ip') ?? 'unknown'

/** The image's type from its first bytes, whatever the client called it. Null for anything but a JPEG or a PNG. */
function imageType(bytes: Uint8Array): 'image/jpeg' | 'image/png' | null {
  const head = String.fromCharCode(...bytes.subarray(0, 8))
  return head === '\x89PNG\r\n\x1a\n' ? 'image/png' : head.startsWith('\xff\xd8\xff') ? 'image/jpeg' : null
}

function firstLine(message: string): string {
  return (message.trim().split(/[\r\n]/)[0] as string).match(/^.{0,80}/u)?.[0].trim() ?? ''
}

/**
 * The daily limits as one SQL condition: true while the deployment is under both daily caps (the screenshot's bytes
 * included) and the install is under its own. Binds, in order: day, day, screenshot bytes, install id, start of the day.
 */
const ROOM = `IFNULL((SELECT value FROM usage WHERE day = ? AND key = 'reports'), 0) < IFNULL((SELECT value + 0 FROM settings WHERE key = 'feedback_daily_reports'), ${DEFAULT_DAILY_REPORTS}) AND IFNULL((SELECT value FROM usage WHERE day = ? AND key = 'bytes'), 0) + ? <= IFNULL((SELECT value + 0 FROM settings WHERE key = 'feedback_daily_bytes'), ${DEFAULT_DAILY_BYTES}) AND (SELECT COUNT(*) FROM feedback WHERE install_id = ? AND created_at >= ?) < ${INSTALL_DAILY_REPORTS}`

/** Feedback is on for the app. Only an app with a release can be switched on (`PUT /v1/dash/projects/:appId`), so one with no release has no row. */
const GATE_SQL = `SELECT 1 FROM project_settings WHERE app_id = ? AND feedback_enabled = 1`

async function parseForm(request: Request): Promise<{ report: FeedbackReport; screenshot: File | null }> {
  // Read whole, as `/v1/launch` does: the platform caps a body, and a Worker that runs out of memory fails that request.
  const body = await request.arrayBuffer()
  if (body.byteLength > FEEDBACK_LIMITS.bodyBytes) throw new HttpError('payload_too_large', 'body over 1.6 MB')
  try {
    const form = await new Response(body, { headers: request.headers }).formData()
    const part = form.get('report')
    const screenshot = form.get('screenshot')
    // A screenshot that is not a file, and a `report` that is missing, throw a TypeError, and every failure is a 400.
    if (typeof screenshot === 'string') throw new TypeError('screenshot must be a file')
    return {
      report: parseFeedbackReport(JSON.parse(typeof part === 'string' ? part : await (part as File).text())),
      screenshot,
    }
  } catch (error) {
    throw new HttpError('invalid_request', error instanceof ValidationError ? error.message : 'bad body or report')
  }
}

async function limited(limit: RateLimit, key: string): Promise<void> {
  if (!(await limit.limit({ key })).success) throw new HttpError('rate_limited', TOO_MANY)
}

/** `POST /v1/feedback`. */
export async function handleFeedback(env: DeviceEnv, request: Request): Promise<Response> {
  // The per-IP limit comes first and costs no read, so a flood is refused before any body is read.
  await limited(env.FEEDBACK_IP_LIMIT, clientIp(request))
  const { report, screenshot } = await parseForm(request)

  const bytes = screenshot && new Uint8Array(await screenshot.arrayBuffer())
  const type = bytes && bytes.byteLength <= FEEDBACK_LIMITS.screenshotBytes ? imageType(bytes) : null
  if (bytes && !type) throw new HttpError('invalid_request', 'screenshot must be a JPEG or PNG, 1.5 MB at most')
  await limited(env.FEEDBACK_INSTALL_LIMIT, report.installId)

  const db = env.DB
  if (!(await db.prepare(GATE_SQL).bind(report.appId).first())) throw new HttpError('not_found', 'feedback is off')

  // The key is not 64 hex characters, so `GET /v1/bundles/:sha256` can never serve it.
  const key = bytes && type ? `feedback/${crypto.randomUUID()}` : null
  if (bytes && key) await env.BUNDLES.put(key, bytes, { httpMetadata: { contentType: type as string } })
  const fail = async (error: unknown): Promise<never> => {
    // Nothing was written, so the screenshot goes too.
    if (key) await env.BUNDLES.delete(key).catch(() => undefined)
    throw error
  }

  const at = new Date().toISOString()
  const day = at.slice(0, 10)
  const size = bytes?.byteLength ?? 0
  const replyToken = randomToken(32)
  const hash = await sha256Url(replyToken)
  // The item's insert checks the daily limits as its own condition, so nothing is written past a cap, even by two
  // reports that arrive together. The statements after it find the item as the insert left it: `last_insert_rowid()` is
  // the item when it was inserted, and the unique reply token hash finds the report from then on. A row with no
  // `feedback` yet exists only inside this batch. A capped insert changes nothing, and so nothing after it does.
  const statements = [
    db
      .prepare(
        `INSERT INTO items (app_id, number, kind, severity, platform, channel, title, first_at, last_at) SELECT ?, (SELECT IFNULL(MAX(number), 0) + 1 FROM items WHERE app_id = ?), 'feedback', 'report', ?, ?, ?, ?, ? WHERE ${ROOM} RETURNING number`,
      )
      .bind(
        report.appId,
        report.appId,
        report.platform,
        report.channel,
        firstLine(report.message),
        at,
        at,
        ...[day, day, size, report.installId, `${day}T00:00:00.000Z`],
      ),
    db
      .prepare(
        `INSERT INTO feedback (item_id, install_id, reply_token_hash, platform, channel, binary_version, update_id, message, email, screen, locale, os, model, screenshot_key, screenshot_bytes, created_at) SELECT i.id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM items i WHERE i.id = last_insert_rowid() AND i.kind = 'feedback' AND NOT EXISTS (SELECT 1 FROM feedback WHERE item_id = i.id)`,
      )
      .bind(
        report.installId,
        hash,
        report.platform,
        report.channel,
        report.binaryVersion,
        report.currentUpdateId,
        report.message,
        report.email,
        report.screen,
        report.locale,
        report.os,
        report.model,
        key,
        size,
        at,
      ),
    db
      .prepare(
        `INSERT INTO feedback_messages (item_id, author, body, created_at) SELECT item_id, 'app-user', message, created_at FROM feedback WHERE reply_token_hash = ?`,
      )
      .bind(hash),
    db
      .prepare(
        `INSERT INTO usage (day, key, value) SELECT ?, key, value FROM json_each(?) WHERE value > 0 AND EXISTS (SELECT 1 FROM feedback WHERE reply_token_hash = ?) ON CONFLICT (day, key) DO UPDATE SET value = value + excluded.value`,
      )
      .bind(day, JSON.stringify({ reports: 1, bytes: size }), hash),
  ]
  // The number comes from the insert's own subquery, and D1 runs one write at a time, so two reports can't share one.
  const results = await db.batch<{ number: number }>(statements).catch(fail)
  // No row back means a cap is full.
  const number = results[0]?.results[0]?.number
  if (number === undefined) return fail(new HttpError('rate_limited', TOO_MANY))
  const body: FeedbackResponse = { number, replyToken }
  return json(body)
}

interface ReplyRow {
  number: number
  state: FeedbackRepliesResponse['state']
  author: string
  body: string
  created_at: string
}

/** `GET /v1/feedback/replies` with `X-Torq-Reply: <token>`. */
export async function handleReplies(env: DeviceEnv, request: Request): Promise<Response> {
  await limited(env.REPLIES_LIMIT, clientIp(request))
  const token = request.headers.get('x-torq-reply')
  if (!token) throw new HttpError('invalid_request', 'send X-Torq-Reply')
  // Every report has its first message, written with it, so the join always has a row for a real token.
  const { results } = await env.DB.prepare(
    `SELECT i.number, i.state, m.author, m.body, m.created_at FROM feedback f JOIN items i ON i.id = f.item_id JOIN feedback_messages m ON m.item_id = f.item_id WHERE f.reply_token_hash = ? ORDER BY m.id`,
  )
    .bind(await sha256Url(token))
    .all<ReplyRow>()
  const first = results[0]
  if (!first) throw new HttpError('not_found', 'no such report')
  const body: FeedbackRepliesResponse = {
    number: first.number,
    state: first.state,
    messages: results.map((row) => ({
      from: row.author === 'app-user' ? 'you' : 'team',
      body: row.body,
      at: row.created_at,
    })),
  }
  return json(body, 200, { 'cache-control': 'private, no-store' })
}
