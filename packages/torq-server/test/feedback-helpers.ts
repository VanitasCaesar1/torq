// Helpers for the feedback tests: a report sent through the device Worker, with a screenshot if a test wants one, and
// a clean slate for the rows and objects a report leaves behind. They run in both test projects.
import { env } from 'cloudflare:workers'
import type { FeedbackReport } from 'torq-protocol'
import device from '../src/device'
import type { DeviceEnv } from '../src/env'

let counter = 0
/** An address no other request in the file used, so the per-IP limit never links two tests. */
export function freshIp(): string {
  counter += 1
  return `198.51.${Math.floor(counter / 250) % 250}.${(counter % 250) + 1}`
}

export function installId(): string {
  return crypto.randomUUID()
}

/** The smallest bytes that pass the type check: the signature, then filler. */
export function png(size = 64): Uint8Array {
  const bytes = new Uint8Array(size).fill(7)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return bytes
}

export function jpeg(size = 64): Uint8Array {
  const bytes = new Uint8Array(size).fill(7)
  bytes.set([0xff, 0xd8, 0xff, 0xe0])
  return bytes
}

export function reportOf(appId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const report: FeedbackReport = {
    appId,
    platform: 'ios',
    channel: 'production',
    installId: installId(),
    binaryVersion: '1.0.0',
    currentUpdateId: null,
    message: 'The checkout button does nothing',
    email: null,
    screen: null,
    locale: null,
    os: null,
    model: null,
  }
  return { ...report, ...overrides }
}

export interface Send {
  /** The `report` part as an object (the default is a valid report), or as text for a malformed one. */
  report?: Record<string, unknown> | string | null
  screenshot?: { bytes: Uint8Array; type?: string; name?: string } | null
  /** Sent as a plain string part, which is not a file. */
  screenshotText?: string
  ip?: string
  /** Replaces the whole body, with this content type. */
  raw?: { body: BodyInit; type: string }
  /** Sends the `report` part as a file (a JSON blob) rather than a text field. */
  reportAsFile?: boolean
}

/** `POST /v1/feedback` the way a device sends it: multipart with a `report` part and an optional `screenshot` part. */
export function send(appId: string, options: Send = {}): Promise<Response> {
  const headers: Record<string, string> = { 'cf-connecting-ip': options.ip ?? freshIp() }
  let body: BodyInit
  if (options.raw) {
    body = options.raw.body
    headers['content-type'] = options.raw.type
  } else {
    const form = new FormData()
    const report = options.report === undefined ? reportOf(appId) : options.report
    if (report !== null) {
      const text = typeof report === 'string' ? report : JSON.stringify(report)
      form.set('report', options.reportAsFile ? new File([text], 'report.json', { type: 'application/json' }) : text)
    }
    if (options.screenshot) {
      const { bytes, type = 'image/png', name = 'screenshot.png' } = options.screenshot
      form.set('screenshot', new File([bytes], name, { type }))
    }
    if (options.screenshotText !== undefined) form.set('screenshot', options.screenshotText)
    body = form
  }
  return device.fetch(new Request('https://torq.test/v1/feedback', { method: 'POST', headers, body }), env as DeviceEnv)
}

export function replies(token: string | null, ip = freshIp()): Promise<Response> {
  const headers: Record<string, string> = { 'cf-connecting-ip': ip }
  if (token !== null) headers['x-torq-reply'] = token
  return device.fetch(new Request('https://torq.test/v1/feedback/replies', { headers }), env as DeviceEnv)
}

/** Switches feedback on (or off) for an app, the way `PUT /v1/dash/projects/:appId` does. */
export async function setFeedback(appId: string, on = true): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO project_settings (app_id, feedback_enabled) VALUES (?, ?)
     ON CONFLICT (app_id) DO UPDATE SET feedback_enabled = excluded.feedback_enabled`,
  )
    .bind(appId, on ? 1 : 0)
    .run()
}

export async function setSetting(key: string, value: string | null): Promise<void> {
  await (
    value === null
      ? env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(key)
      : env.DB.prepare(
          'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
        ).bind(key, value)
  ).run()
}

/** The R2 keys under `feedback/`. */
export async function screenshotKeys(): Promise<string[]> {
  const keys: string[] = []
  let cursor: string | undefined
  do {
    const page = await env.BUNDLES.list({ prefix: 'feedback/', cursor })
    keys.push(...page.objects.map((object) => object.key))
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return keys
}

/** Removes every report, thread, counter and screenshot, and the settings the feedback limits and the prune read. */
export async function clearFeedback(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM item_tags WHERE item_id IN (SELECT id FROM items WHERE kind = 'feedback')"),
    env.DB.prepare('DELETE FROM feedback'),
    env.DB.prepare('DELETE FROM feedback_messages'),
    env.DB.prepare("DELETE FROM items WHERE kind = 'feedback'"),
    env.DB.prepare('DELETE FROM usage'),
    env.DB.prepare(
      "DELETE FROM settings WHERE key IN ('feedback_daily_reports', 'feedback_daily_bytes', 'retention_days', 'last_prune_day')",
    ),
  ])
  const keys = await screenshotKeys()
  if (keys.length > 0) await env.BUNDLES.delete(keys)
}

export async function count(sql: string, ...binds: unknown[]): Promise<number> {
  return (
    (
      await env.DB.prepare(sql)
        .bind(...binds)
        .first<{ n: number }>()
    )?.n ?? 0
  )
}
