// Helpers for the notification tests: targets written directly, what the sink Worker recorded, and the outbox.
import { env } from 'cloudflare:workers'

export interface Recorded {
  url: string
  method: string
  headers: Record<string, string>
  body: string
}

/** Everything the console project fetched since the last call, oldest first. The record is then cleared. */
export async function sunk(): Promise<Recorded[]> {
  return (await (await env.SINK.fetch('http://sink/requests')).json()) as Recorded[]
}

export interface SeedTarget {
  kind?: 'slack' | 'discord' | 'webhook' | 'email'
  name?: string
  /** Default `https://hooks.example/<random>`. A path `/status/500` makes the sink answer 500. */
  url?: string
  secret?: string | null
  /** An email target's addresses, comma-separated. Default `ops@example.com`. */
  addresses?: string
  severities?: string
  enabled?: boolean
}

/** Inserts a target row directly and returns its id. */
export async function target(options: SeedTarget = {}): Promise<string> {
  const id = crypto.randomUUID().slice(0, 12)
  await env.DB.prepare(
    `INSERT INTO alert_targets (id, kind, name, url, secret, addresses, severities, enabled, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'user:test')`,
  )
    .bind(
      id,
      options.kind ?? 'slack',
      options.name ?? `target-${id}`,
      options.kind === 'email' ? null : (options.url ?? `https://hooks.example/${id}`),
      options.secret === undefined ? (options.kind === 'webhook' ? 'whsec_test' : null) : options.secret,
      options.kind === 'email' ? (options.addresses ?? 'ops@example.com') : null,
      options.severities ?? 'alert',
      options.enabled === false ? 0 : 1,
    )
    .run()
  return id
}

export interface OutboxRow {
  id: number
  item_id: number
  target_id: string
  attempts: number
  next_at: string
  sent_at: string | null
  error: string | null
}

export async function outbox(targetId?: string): Promise<OutboxRow[]> {
  const { results } =
    targetId === undefined
      ? await env.DB.prepare('SELECT * FROM outbox ORDER BY id').all<OutboxRow>()
      : await env.DB.prepare('SELECT * FROM outbox WHERE target_id = ? ORDER BY id').bind(targetId).all<OutboxRow>()
  return results
}

export interface TargetState {
  enabled: number
  severities: string
  last_error: string | null
  last_error_at: string | null
}

export async function targetState(id: string): Promise<TargetState> {
  return (await env.DB.prepare('SELECT enabled, severities, last_error, last_error_at FROM alert_targets WHERE id = ?')
    .bind(id)
    .first<TargetState>()) as TargetState
}

/** A report (feedback) item, inserted directly the way the feedback route will: open, never notified. */
export async function report(
  appId: string,
  title: string,
  options: { number?: number; platform?: string; channel?: string } = {},
): Promise<number> {
  const at = new Date().toISOString()
  const result = await env.DB.prepare(
    `INSERT INTO items (app_id, number, kind, severity, platform, channel, title, first_at, last_at)
     VALUES (?, ?, 'feedback', 'report', ?, ?, ?, ?, ?)`,
  )
    .bind(appId, options.number ?? 1, options.platform ?? null, options.channel ?? null, title, at, at)
    .run()
  return result.meta.last_row_id
}

/** The signature header's check, written apart from the code that makes it: HMAC-SHA256 of `<t>.<body>` in hex. */
export async function verifies(header: string | undefined, secret: string, body: string): Promise<boolean> {
  const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? '')
  if (!match) return false
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  )
  const bytes = Uint8Array.from(match[2]!.match(/../g)!.map((pair) => Number.parseInt(pair, 16)))
  return crypto.subtle.verify('HMAC', key, bytes, new TextEncoder().encode(`${match[1]}.${body}`))
}
