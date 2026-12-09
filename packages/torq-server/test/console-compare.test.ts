import { armCounts, type CompareResponse, type InsightsRow } from 'torq-protocol'
import { describe, expect, it } from 'vitest'
import { adminHeaders, consoleCall, seedMember } from './console-helpers'
import { env } from './target'
import { daysAgo, freshApp } from './helpers'

async function release(appId: string, platform = 'ios', channel = 'production'): Promise<string> {
  const id = crypto.randomUUID()
  await env.DB.prepare(
    `INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature, bundle_sha256, bundle_size,
       rollout_percent, enabled, paused, message, created_at)
     VALUES (?, ?, ?, ?, 'fw', '{}', 'sig', ?, 1, 100, 1, 0, NULL, ?)`,
  )
    .bind(id, appId, platform, channel, 'a'.repeat(64), new Date().toISOString())
    .run()
  return id
}

async function stat(releaseId: string, day: string, event: string, count: number, reason = ''): Promise<void> {
  await env.DB.prepare('INSERT INTO stats (release_id, day, event, reason, count) VALUES (?, ?, ?, ?, ?)')
    .bind(releaseId, day, event, reason, count)
    .run()
}

async function get(path: string, cookie?: string) {
  const response = await consoleCall(path, { headers: cookie ? { cookie } : adminHeaders })
  return { status: response.status, body: (await response.json()) as any }
}

describe('GET /v1/dash/compare', () => {
  it('counts both releases over the same days with armCounts', async () => {
    const appId = freshApp()
    const a = await release(appId)
    const b = await release(appId)
    await stat(a, daysAgo(0), 'applied', 8)
    await stat(a, daysAgo(0), 'failed', 2, 'js_error_in_window')
    await stat(a, daysAgo(0), 'failed', 3, 'incompatible')
    await stat(a, daysAgo(1), 'active', 50)
    await stat(a, daysAgo(2), 'js_error', 4)
    await stat(a, daysAgo(2), 'failed', 1, 'not_marked')
    await stat(b, daysAgo(1), 'applied', 20)
    await stat(b, daysAgo(1), 'downloaded', 21)
    await stat(b, daysAgo(20), 'applied', 99)

    const viewer = await seedMember('viewer')
    const { status, body } = await get(`/v1/dash/compare?a=${a}&b=${b}&days=7`, viewer.cookie)
    const response = body as CompareResponse
    expect(status).toBe(200)
    expect(response.until).toBe(daysAgo(0))
    expect(response.since).toBe(daysAgo(6))
    expect(response.a.release.id).toBe(a)
    expect(response.b.release.id).toBe(b)
    expect(response.a.counts).toEqual({ f: 3, n: 11, downloads: 0, jsErrors: 4, activeDeviceDays: 50, notMarked: 1 })
    expect(response.b.counts).toEqual({ f: 0, n: 20, downloads: 21, jsErrors: 0, activeDeviceDays: 0, notMarked: 0 })
    expect(response.days.map((d) => d.day)).toHaveLength(7)
    expect(response.days[6]?.day).toBe(daysAgo(0))
    expect(response.days[6]?.releases[a]?.n).toBe(10)
    expect(response.days[5]?.releases[b]?.n).toBe(20)
    const rows: InsightsRow[] = [{ releaseId: a, day: daysAgo(0), event: 'applied', reason: '', count: 8 }]
    expect(armCounts(rows, a, daysAgo(6), daysAgo(0)).n).toBe(8)
  })

  it('defaults to 14 days', async () => {
    const appId = freshApp()
    const a = await release(appId)
    const b = await release(appId)
    const { body } = await get(`/v1/dash/compare?a=${a}&b=${b}`)
    expect(body.days).toHaveLength(14)
    expect(body.since).toBe(daysAgo(13))
  })

  it('refuses releases of different channels or platforms, and bad days', async () => {
    const appId = freshApp()
    const a = await release(appId)
    const other = await release(appId, 'ios', 'staging')
    const android = await release(appId, 'android')
    expect((await get(`/v1/dash/compare?a=${a}&b=${other}`)).body.error).toBe('invalid_request')
    expect((await get(`/v1/dash/compare?a=${a}&b=${android}`)).status).toBe(400)
    expect((await get(`/v1/dash/compare?a=${a}&b=${a}&days=91`)).status).toBe(400)
    expect((await get(`/v1/dash/compare?a=${a}`)).status).toBe(400)
  })

  it('answers 404 for a release that does not exist and 401 without a session', async () => {
    const appId = freshApp()
    const a = await release(appId)
    expect((await get(`/v1/dash/compare?a=${a}&b=nope`)).status).toBe(404)
    expect((await consoleCall(`/v1/dash/compare?a=${a}&b=${a}`)).status).toBe(401)
  })
})
