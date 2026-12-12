// What the ramp tests share (console-ramps.test.ts). It builds on the checks helpers (seeded releases, counts, settings,
// audit rows) and the experiment helpers (`racing`, `OTHER_FRAMEWORK`, `error`).
import type { Ramp } from 'torq-protocol'
import { adminHeaders, consoleCall } from './console-helpers'
export { consoleCall }
import { env } from './target'

export { auditRows, counts, counting, release, setting } from './checks-helpers'
export { OTHER_FRAMEWORK, error, racing } from './experiments-helpers'

/** Adds `n` active devices for a release on a UTC day: what the reference devices are summed from. */
export async function activeOn(day: string, releaseId: string, n: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO stats (release_id, day, event, reason, count) VALUES (?, ?, 'active', '', ?)
     ON CONFLICT (release_id, day, event, reason) DO UPDATE SET count = count + excluded.count`,
  )
    .bind(releaseId, day, n)
    .run()
}

export interface DashInit {
  /** Fixes the request's clock: sent as `x-torq-now` to a local test server (`TORQ_DEV=1`, host `localhost`). */
  at?: Date
  /** Other headers, instead of the admin token. */
  headers?: Record<string, string>
}

/** A console request with the admin token, as the CLI sends one. */
export function dash(method: string, path: string, body?: unknown, init: DashInit = {}): Promise<Response> {
  const headers: Record<string, string> = {
    ...(init.headers ?? adminHeaders),
    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    ...(init.at ? { 'x-torq-now': init.at.toISOString() } : {}),
  }
  const request = { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }
  return init.at ? consoleCall(path, request, { TORQ_DEV: '1' }, 'http://localhost') : consoleCall(path, request)
}

/** `PUT /v1/dash/releases/:id/ramp`. */
export const startRamp = (id: string, body: Record<string, unknown>, init: DashInit = {}) =>
  dash('PUT', `/v1/dash/releases/${id}/ramp`, body, init)

export const cancel = (id: string, init: DashInit = {}) =>
  dash('DELETE', `/v1/dash/releases/${id}/ramp`, undefined, init)
export const resume = (id: string, init: DashInit = {}) => dash('POST', `/v1/dash/releases/${id}/ramp/resume`, {}, init)

/** The body of an answer that must have succeeded. */
export async function ok<T>(response: Response): Promise<T> {
  const text = await response.clone().text()
  if (response.status !== 200) throw new Error(`expected 200, got ${response.status}: ${text}`)
  return JSON.parse(text) as T
}

export interface RampRow {
  release_id: string
  steps: string
  step: number
  dwell_minutes: number
  threshold: number
  min_sample: number
  reference_devices: number
  state: string
  step_started_at: string
  step_from: number
  base_applied: number
  base_failed: number
  reason: string | null
  end_reason: string | null
  op: string
  created_by: string
  created_at: string
  ended_by: string | null
  ended_at: string | null
}

/** The ramp row of a release, as stored, or null. */
export async function rampOf(id: string): Promise<RampRow | null> {
  return env.DB.prepare('SELECT * FROM ramps WHERE release_id = ?').bind(id).first<RampRow>()
}

export async function rampCount(): Promise<number> {
  return (await env.DB.prepare('SELECT COUNT(*) AS n FROM ramps').first<{ n: number }>())?.n ?? 0
}

/** The release's percent, enabled and paused flags. */
export async function stateOf(id: string) {
  return env.DB.prepare('SELECT rollout_percent, enabled, paused FROM releases WHERE id = ?')
    .bind(id)
    .first<{ rollout_percent: number; enabled: number; paused: number }>() as Promise<{
    rollout_percent: number
    enabled: number
    paused: number
  }>
}

/** The audit actions of a release, oldest first, with their details parsed. */
export async function actionsOf(id: string): Promise<{ actor: string; action: string; detail: any }[]> {
  const { results } = await env.DB.prepare('SELECT actor, action, detail FROM audit WHERE target = ? ORDER BY id')
    .bind(id)
    .all<{ actor: string; action: string; detail: string | null }>()
  return results.map((r) => ({ ...r, detail: r.detail === null ? null : JSON.parse(r.detail) }))
}

/** Holds the ramp, as the ramp check will: the row is `held`. PR 4 writes the hold; these tests write it directly. */
export async function hold(id: string): Promise<void> {
  await env.DB.prepare("UPDATE ramps SET state = 'held', reason = 'failure_rate' WHERE release_id = ?").bind(id).run()
}

/** An open `ramp_held` item for a release, as the ramp check opens one. */
export async function heldItem(appId: string, releaseId: string): Promise<void> {
  const at = new Date().toISOString()
  await env.DB.prepare(
    `INSERT INTO items (app_id, number, kind, severity, fingerprint, platform, channel, release_id, state, title, detail,
       first_at, last_at, clean_runs, acted_by, acted_at)
     VALUES (?, (SELECT COALESCE(MAX(number), 0) + 1 FROM items WHERE app_id = ?), 'ramp_held', 'alert', ?, 'ios',
       'production', ?, 'open', 'Ramp held', '{}', ?, ?, 0, 'guard', ?)`,
  )
    .bind(appId, appId, `ramp_held:${releaseId}`, releaseId, at, at, at)
    .run()
}

export async function itemState(releaseId: string) {
  return env.DB.prepare('SELECT state, quiet_until, acted_by FROM items WHERE fingerprint = ?')
    .bind(`ramp_held:${releaseId}`)
    .first<{ state: string; quiet_until: string | null; acted_by: string | null }>()
}

/** Waits a few milliseconds, so a later write has a later clock than an earlier one. */
export const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

export type { Ramp }
