import { canonicalManifest, sha256Hex, type Experiment, type Manifest } from 'torq-protocol'
import { expect } from 'vitest'
import { FRAMEWORK, admin, call, publish, uuidv7 } from './helpers'
import { env } from './target'

// What the experiment tests share (experiments.test.ts, console-experiments.test.ts).

export const OTHER_FRAMEWORK = 'b'.repeat(64)

export interface Row {
  id: string
  label: number
  enabled: number
  paused: number
  rollout_percent: number
  experiment_id: string | null
  arm_lo: number | null
  arm_hi: number | null
}

export async function row(id: string): Promise<Row> {
  return (await env.DB.prepare(
    'SELECT id, label, enabled, paused, rollout_percent, experiment_id, arm_lo, arm_hi FROM releases WHERE id = ?',
  )
    .bind(id)
    .first()) as Row
}

export async function audit(target: string): Promise<string[]> {
  const { results } = await env.DB.prepare('SELECT action, detail FROM audit WHERE target = ? ORDER BY id')
    .bind(target)
    .all<{ action: string; detail: string | null }>()
  return results.map((r) => `${r.action} ${r.detail ?? '-'}`)
}

/** Stopped releases, published as `torq publish --stopped` does. */
export async function arms(appId: string, count = 2, options: { frameworkId?: string; critical?: true } = {}) {
  const ids: string[] = []
  for (let i = 0; i < count; i++) ids.push((await publish({ appId, stopped: true, ...options })).id)
  return ids
}

export function post(path: string, body: unknown): Promise<Response> {
  return admin(path, { method: 'POST', body: JSON.stringify(body) })
}

export const channel = (appId: string) => ({ appId, platform: 'ios', channel: 'production' })

export function start(appId: string, armIds: string[], body: Record<string, unknown> = {}) {
  return post('/v1/admin/experiments', { ...channel(appId), name: 'checkout', arms: armIds, ...body })
}

export async function started(appId: string, armIds: string[], body: Record<string, unknown> = {}) {
  const response = await start(appId, armIds, body)
  expect(response.status, await response.clone().text()).toBe(200)
  return (await response.json()) as { experiment: Experiment; warning: string | null }
}

export async function error(response: Response): Promise<{ status: number; error: string; message: string }> {
  return { status: response.status, ...((await response.json()) as { error: string; message: string }) }
}

export const end = (id: string, body: unknown) => post(`/v1/admin/experiments/${id}/end`, body)
export const raise = (id: string, percent: unknown) => post(`/v1/admin/experiments/${id}/raise`, { percent })

/** A manifest for a live release of `app`, as `postRelease` takes it: manifest text, signature and bundle bytes. */
export async function manifestFor(appId: string, bytes: Uint8Array): Promise<[string, string, Uint8Array]> {
  const manifest: Manifest = {
    v: 1,
    id: uuidv7(),
    keyId: 'deadbeef',
    appId,
    platform: 'ios',
    channel: 'production',
    frameworkId: FRAMEWORK,
    bundle: { sha256: await sha256Hex(bytes), size: bytes.byteLength },
    requires: { classes: [], images: [], fonts: [] },
    createdAt: new Date().toISOString(),
  }
  return [canonicalManifest(manifest), 'sig', bytes]
}

export const sha = (bytes: Uint8Array): Promise<string> => sha256Hex(bytes)
export const call401 = (path: string): Promise<Response> => call(path)

/** `db` whose first batch runs `before` first: another request that commits between a route's read and its write. */
export function racing(before: () => Promise<unknown>): D1Database {
  let done = false
  return {
    prepare: (query: string) => env.DB.prepare(query),
    batch: async (statements: D1PreparedStatement[]) => {
      if (!done) {
        done = true
        await before()
      }
      return env.DB.batch(statements)
    },
  } as unknown as D1Database
}
