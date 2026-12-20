import { env, TARGET, type TestEnv } from './target'
import { hermesVersion, summarize, type InsightsRow } from 'torq-protocol'
import { describe, expect, it } from 'vitest'
import { AUDIT_SQL, EVENTS_SQL, PROJECT_STATS_SQL } from '../src/dash-reads'
import { summariesOf } from '../src/stats'
import { PREVIOUS_SQL, pickPrevious, previousRelease, type ReleaseRow } from '../src/releases'
import { register, registerBody } from './binary-helpers'
import { adminHeaders, consoleCall, seedMember, type SeededMember } from './console-helpers'
import { FRAMEWORK, freshApp, insightRows, daysAgo } from './helpers'

interface SeedRelease {
  appId: string
  platform?: 'ios' | 'android'
  channel?: string
  frameworkId?: string
  enabled?: boolean
  paused?: boolean
  percent?: number
  createdAt?: string
  bundleSha256?: string
}

/** Inserts a release row directly, so a test controls its state. Releases get rising `seq`s in insert order. */
async function release(options: SeedRelease): Promise<string> {
  const id = crypto.randomUUID()
  await env.DB.prepare(
    `INSERT INTO releases (id, app_id, platform, channel, framework_id, manifest, signature, bundle_sha256, bundle_size,
       rollout_percent, enabled, paused, message, created_at)
     VALUES (?, ?, ?, ?, ?, '{}', 'sig', ?, 1, ?, ?, ?, NULL, ?)`,
  )
    .bind(
      id,
      options.appId,
      options.platform ?? 'ios',
      options.channel ?? 'production',
      options.frameworkId ?? FRAMEWORK,
      options.bundleSha256 ?? 'a'.repeat(64),
      options.percent ?? 100,
      options.enabled === false ? 0 : 1,
      options.paused ? 1 : 0,
      options.createdAt ?? new Date().toISOString(),
    )
    .run()
  return id
}

/** A Hermes file's start: the 8-byte magic, then the version as a little-endian uint32. */
function hermesBytes(version: number, length = 12): Uint8Array {
  const bytes = new Uint8Array(length)
  bytes.set([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f])
  new DataView(bytes.buffer).setUint32(8, version, true)
  return bytes
}

describe('hermesVersion', () => {
  it('reads the little-endian version after the magic', () => {
    expect(hermesVersion(hermesBytes(96))).toBe(96)
    expect(hermesVersion(hermesBytes(0x01020304))).toBe(0x01020304)
    expect(hermesVersion(hermesBytes(0xffffffff))).toBe(0xffffffff)
  })

  it('is null for a short head and a wrong magic', () => {
    expect(hermesVersion(hermesBytes(96).subarray(0, 11))).toBeNull()
    const wrong = hermesBytes(96)
    wrong[0] = 0
    expect(hermesVersion(wrong)).toBeNull()
  })
})

async function stat(releaseId: string, day: string, event: string, count: number, reason = ''): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO stats (release_id, day, event, reason, count) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (release_id, day, event, reason) DO UPDATE SET count = count + excluded.count`,
  )
    .bind(releaseId, day, event, reason, count)
    .run()
}

async function auditRow(
  target: string | null,
  action: string,
  at = new Date().toISOString(),
  actor = 'admin-token',
  detail?: object,
) {
  await env.DB.prepare('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)')
    .bind(at, actor, action, target, detail ? JSON.stringify(detail) : null)
    .run()
}

async function rowOf(id: string): Promise<ReleaseRow> {
  return (await env.DB.prepare('SELECT * FROM releases WHERE id = ?').bind(id).first<ReleaseRow>()) as ReleaseRow
}

const viewer = () => seedMember('viewer')

async function get<T = any>(path: string, member?: SeededMember): Promise<{ status: number; body: T }> {
  const response = await consoleCall(path, { headers: member ? { cookie: member.cookie } : adminHeaders })
  return { status: response.status, body: (await response.json()) as T }
}

describe('every read route for every role', () => {
  it('answers 200 to a viewer, a releaser, an owner and the admin token, 401 to nobody, and 405 to a POST', async () => {
    const appId = freshApp()
    const id = await release({ appId })
    const members = [await seedMember('viewer'), await seedMember('releaser'), await seedMember('owner')]
    const q = `appId=${appId}&platform=ios&channel=production`
    const paths = [
      '/v1/dash/me',
      '/v1/dash/projects',
      `/v1/dash/releases?${q}`,
      `/v1/dash/channel-days?${q}&days=7`,
      `/v1/dash/releases/${id}`,
      `/v1/dash/binaries?appId=${appId}&platform=ios`,
      '/v1/dash/audit',
      `/v1/dash/audit?target=${id}`,
    ]
    for (const path of paths) {
      for (const member of members) expect((await get(path, member)).status, `${member.role} ${path}`).toBe(200)
      expect((await get(path)).status, `admin ${path}`).toBe(200)
      expect((await consoleCall(path)).status, `nobody ${path}`).toBe(401)
      // `POST /v1/dash/binaries` registers a build, so that path takes a POST.
      if (path.startsWith('/v1/dash/binaries')) continue
      expect((await consoleCall(path, { method: 'POST', headers: adminHeaders })).status, `POST ${path}`).toBe(405)
    }
  })

  it('refuses a missing or bad query with 400 invalid_request', async () => {
    const bad = [
      '/v1/dash/releases?platform=ios&channel=production',
      '/v1/dash/releases?appId=a&platform=web&channel=production',
      '/v1/dash/channel-days?appId=a&platform=ios',
      '/v1/dash/binaries?appId=a',
      '/v1/dash/audit?before=x',
      '/v1/dash/audit?limit=101',
      '/v1/dash/audit?limit=0',
    ]
    for (const path of bad) {
      const { status, body } = await get(path)
      expect(status, path).toBe(400)
      expect(body.error).toBe('invalid_request')
    }
  })
})

describe('GET /v1/dash/me', () => {
  it('has the deployment, no checks yet, and no thresholds', async () => {
    const { body } = await get('/v1/dash/me', await viewer())
    expect(body.deployment).toEqual({
      name: 'console.test',
      version: 'test',
      schema: expect.any(Number),
      target: TARGET,
      // The shared test env does not set `NOTIFY_ENABLED`, so this server reports notifications off.
      features: { notifications: false },
    })
    expect(body.checks).toEqual({ lastOk: null, skipped: 0 })
    expect(body.thresholds).toEqual([
      { kind: 'failure_rate', threshold: 0.05 },
      { kind: 'regression', threshold: null },
      { kind: 'no_healthy_launches', threshold: 6 },
      { kind: 'server_outdated', threshold: null },
      { kind: 'server_keys', threshold: null },
      { kind: 'rollout_waiting', threshold: 24 },
      { kind: 'new_error_group', threshold: 20 },
    ])
    expect(body.deviceWorker).toEqual({ version: 'test', schema: body.deployment.schema })
  })

  it("says where it runs from the Docker entry's binding, not from whether a device Worker is bound", async () => {
    const member = await seedMember('viewer')
    const ask = async (overrides: Partial<TestEnv>) => {
      const response = await consoleCall('/v1/dash/me', { headers: { cookie: member.cookie } }, overrides)
      return (await response.json()) as { deployment: { target: string }; deviceWorker: unknown }
    }
    // Docker: the binding is set and there is no device Worker.
    const docker = await ask({ TORQ_TARGET: 'docker', DEVICE: undefined })
    expect(docker.deployment.target).toBe('docker')
    expect(docker.deviceWorker).toBeNull()
    // Cloudflare: no binding. A device Worker that can not be reached is still `cloudflare`, with a null `deviceWorker`.
    const down = { fetch: () => Promise.reject(new Error('down')) } as unknown as Fetcher
    const cloudflare = await ask({ TORQ_TARGET: undefined, DEVICE: down })
    expect(cloudflare.deployment.target).toBe('cloudflare')
    expect(cloudflare.deviceWorker).toBeNull()
  })

  it("reports notifications from the Docker entry's `NOTIFY_ENABLED`, and off on Cloudflare", async () => {
    const member = await seedMember('viewer')
    const features = async (overrides: Partial<TestEnv>) => {
      const response = await consoleCall('/v1/dash/me', { headers: { cookie: member.cookie } }, overrides)
      return ((await response.json()) as { deployment: { features: { notifications: boolean } } }).deployment.features
    }
    expect(await features({ NOTIFY_ENABLED: true })).toEqual({ notifications: true })
    expect(await features({ NOTIFY_ENABLED: undefined })).toEqual({ notifications: false })
  })

  it('names the deployment from its setting', async () => {
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('name', 'Field apps')").run()
    expect((await get('/v1/dash/me', await viewer())).body.deployment.name).toBe('Field apps')
    await env.DB.prepare("DELETE FROM settings WHERE key = 'name'").run()
  })
})

describe('summaries equal what `torq insights` computes', () => {
  async function seeded() {
    const appId = freshApp()
    const older = await release({ appId, percent: 100 })
    const newer = await release({ appId, percent: 25 })
    const embedded = `embedded:${appId}:ios:production`
    const yesterday = daysAgo(1)
    await stat(embedded, yesterday, 'active', 30)
    await stat(older, yesterday, 'active', 50)
    await stat(newer, yesterday, 'active', 20)
    await stat(newer, daysAgo(2), 'downloaded', 40)
    await stat(newer, daysAgo(2), 'applied', 30)
    await stat(newer, daysAgo(2), 'failed', 6, 'js_error')
    await stat(newer, daysAgo(2), 'failed', 2, 'incompatible')
    await stat(older, daysAgo(3), 'applied', 100)
    await stat(older, daysAgo(3), 'failed', 1, 'not_marked')
    return { appId, older, newer, embedded }
  }

  it('on the list, the project page and a release page, equal to summarize() of the admin insights rows', async () => {
    const { appId, older, newer } = await seeded()
    const rows = (await insightRows({ appId }, 14)) as unknown as InsightsRow[]
    const expected = new Map(summarize(rows).map((s) => [s.releaseId, s]))
    const q = `appId=${appId}&platform=ios&channel=production`

    const list = (await get(`/v1/dash/releases?${q}`)).body
    for (const id of [older, newer]) {
      expect(list.releases.find((r: { id: string }) => r.id === id).summary).toEqual(expected.get(id))
    }
    // A release page counts adoption against every release on the channel, from far fewer rows.
    for (const id of [older, newer]) {
      expect((await get(`/v1/dash/releases/${id}`)).body.summary).toEqual(expected.get(id))
    }
    const project = (await get('/v1/dash/projects')).body.projects.find((p: { appId: string }) => p.appId === appId)
    const channel = project.channels[0]
    expect(channel.live).toMatchObject({ ...expected.get(newer), state: 'rolling_out', rolloutPercent: 25 })
    expect(channel.rollingOut.map((r: { releaseId: string }) => r.releaseId)).toEqual([newer])
  })

  it('counts the failure rate as failed, not counting incompatible, over applied plus that', async () => {
    const { newer } = await seeded()
    const { summary } = (await get(`/v1/dash/releases/${newer}`)).body
    expect(summary.failed).toBe(8)
    expect(summary.incompatible).toBe(2)
    expect(summary.failureRate).toBeCloseTo(6 / 36)
    expect(summary.adoptionPercent).toBeCloseTo((20 / 100) * 100)
  })

  it('gives a release with no stats a zero summary, and no adoption when nothing was active', async () => {
    const appId = freshApp()
    const id = await release({ appId })
    const { summary } = (await get(`/v1/dash/releases/${id}`)).body
    expect(summary).toMatchObject({
      releaseId: id,
      downloaded: 0,
      applied: 0,
      failed: 0,
      failureRate: null,
      adoptionPercent: null,
    })
  })

  it('activeOnDay is devices on the latest complete day: the total, and the store build', async () => {
    const { appId } = await seeded()
    const { activeOnDay } = (await get(`/v1/dash/releases?appId=${appId}&platform=ios&channel=production`)).body
    expect(activeOnDay).toEqual({ day: daysAgo(1), total: 100, embedded: 30 })
  })
})

describe('GET /v1/dash/releases', () => {
  it('lists newest first, with the state of each, and pages by seq', async () => {
    const appId = freshApp()
    const stopped = await release({ appId, enabled: false })
    const paused = await release({ appId, paused: true, percent: 40 })
    const rolling = await release({ appId, percent: 10 })
    const live = await release({ appId })
    const q = `appId=${appId}&platform=ios&channel=production`
    const all = (await get(`/v1/dash/releases?${q}`)).body.releases
    expect(all.map((r: { id: string }) => r.id)).toEqual([live, rolling, paused, stopped])
    expect(all.map((r: { state: string }) => r.state)).toEqual(['live', 'rolling_out', 'paused', 'stopped'])
    expect(all[2]).toMatchObject({ paused: true, rolloutPercent: 40, enabled: true, updatedAt: null })
    // Paused and stopped: stopped wins.
    const both = await release({ appId, enabled: false, paused: true })
    expect((await get(`/v1/dash/releases?${q}&limit=1`)).body.releases[0].id).toBe(both)
    expect((await get(`/v1/dash/releases?${q}`)).body.releases[0].state).toBe('stopped')

    const first = (await get(`/v1/dash/releases?${q}&limit=2`)).body.releases
    const next = (await get(`/v1/dash/releases?${q}&limit=10&before=${first[1].seq}`)).body.releases
    expect([...first, ...next].map((r: { id: string }) => r.id)).toEqual([both, live, rolling, paused, stopped])
    expect(next.every((r: { seq: number }) => r.seq < first[1].seq)).toBe(true)
  })

  it('gives each release its own open alert, from one read of the channel’s items', async () => {
    const appId = freshApp()
    const quiet = await release({ appId })
    const alerting = await release({ appId })
    const resolved = await release({ appId })
    const insert = (releaseId: string, state: string, severity: string, channel = 'production') =>
      env.DB.prepare(
        `INSERT INTO items (app_id, number, kind, severity, fingerprint, platform, channel, release_id, state, title,
           first_at, last_at, auto_paused_at)
         VALUES (?, (SELECT COALESCE(MAX(number), 0) + 1 FROM items WHERE app_id = ?), 'failure_rate', ?, ?, 'ios', ?, ?, ?,
           'A title', '2026-12-01T00:00:00.000Z', '2026-12-01T01:00:00.000Z', ?)`,
      )
        .bind(appId, appId, severity, crypto.randomUUID(), channel, releaseId, state, state === 'open' ? 'p' : null)
        .run()
    await insert(alerting, 'acknowledged', 'alert')
    await insert(alerting, 'open', 'alert')
    await insert(resolved, 'resolved', 'alert')
    await insert(quiet, 'open', 'reminder')
    await insert(quiet, 'open', 'alert', 'beta')
    const list = (await get(`/v1/dash/releases?appId=${appId}&platform=ios&channel=production`)).body.releases
    const byId = Object.fromEntries(list.map((r: { id: string; openAlert: unknown }) => [r.id, r.openAlert]))
    // The newest open alert wins, with the strip's fields. A resolved alert, a reminder and another channel's don't count.
    expect(byId[alerting]).toEqual({ number: 2, openedAt: '2026-12-01T00:00:00.000Z', autoPausedAt: 'p' })
    expect(byId[resolved]).toBeNull()
    expect(byId[quiet]).toBeNull()
  })

  it('keeps one channel and platform apart from another', async () => {
    const appId = freshApp()
    await release({ appId, channel: 'beta' })
    await release({ appId, platform: 'android' })
    const mine = await release({ appId })
    const list = (await get(`/v1/dash/releases?appId=${appId}&platform=ios&channel=production`)).body.releases
    expect(list.map((r: { id: string }) => r.id)).toEqual([mine])
  })
})

describe('GET /v1/dash/projects', () => {
  it('lists each channel with its live release and the releases rolling out', async () => {
    const appId = freshApp()
    await env.DB.prepare('INSERT INTO project_settings (app_id, name, feedback_enabled) VALUES (?, ?, 1)')
      .bind(appId, 'Field app')
      .run()
    const old = await release({ appId })
    const pausedNewest = await release({ appId, paused: true, percent: 50 })
    const beta = await release({ appId, channel: 'beta', enabled: false })
    const android = await release({ appId, platform: 'android', percent: 5 })
    const project = (await get('/v1/dash/projects')).body.projects.find((p: { appId: string }) => p.appId === appId)
    expect(project).toMatchObject({ appId, name: 'Field app', feedbackEnabled: true })
    const byName = Object.fromEntries(
      project.channels.map((c: { platform: string; channel: string }) => [`${c.platform}/${c.channel}`, c]),
    )
    expect(Object.keys(byName).sort()).toEqual(['android/production', 'ios/beta', 'ios/production'])
    // Newest enabled release, paused or not; a paused one isn't rolling out.
    expect(byName['ios/production'].live).toMatchObject({
      releaseId: pausedNewest,
      state: 'paused',
      rolloutPercent: 50,
    })
    expect(byName['ios/production'].rollingOut).toEqual([])
    expect(old).toBeDefined()
    // A channel whose releases are all stopped has none live.
    expect(byName['ios/beta']).toMatchObject({ live: null, rollingOut: [] })
    expect(beta).toBeDefined()
    expect(byName['android/production'].live).toMatchObject({ releaseId: android, state: 'rolling_out' })
    expect(byName['android/production'].rollingOut).toHaveLength(1)
    // Items arrive in PR 14.
    expect(byName['ios/production']).toMatchObject({ openItems: 0, openAlerts: 0 })
  })

  it('reads the window’s rows of each release and embedded bundle, and no others', async () => {
    const appId = freshApp()
    const id = await release({ appId })
    const embedded = `embedded:${appId}:ios:production`
    await stat(id, daysAgo(1), 'active', 5)
    await stat(id, daysAgo(40), 'active', 6)
    await stat(embedded, daysAgo(1), 'active', 7)
    await stat(`embedded:${appId}:ios:beta`, daysAgo(1), 'active', 8)
    await stat(crypto.randomUUID(), daysAgo(1), 'active', 9)
    const { results } = await env.DB.prepare(PROJECT_STATS_SQL)
      .bind(daysAgo(13), daysAgo(1))
      .all<{ release_id: string }>()
    const mine = results.filter((r) => r.release_id === id || r.release_id.includes(appId))
    expect(mine.map((r) => r.release_id).sort()).toEqual([embedded, id].sort())
    const project = (await get('/v1/dash/projects')).body.projects.find((p: { appId: string }) => p.appId === appId)
    expect(project.channels[0].live.activeDeviceDays).toBe(5)
  })

  it('gives each channel the summaries the page showed when it read every release’s rows', async () => {
    const appId = freshApp()
    const embedded = `embedded:${appId}:ios:production`
    // Old releases: stopped ones, and superseded ones still enabled at 100%. Devices still run them, so they keep
    // getting `active` rows. They are not shown, but their latest-day count is part of every adoption percentage.
    const old: string[] = []
    for (let i = 0; i < 12; i++) old.push(await release({ appId, enabled: i % 3 === 0 }))
    const ramping = await release({ appId, percent: 25 })
    const paused = await release({ appId, paused: true, percent: 50 })
    const stopped = await release({ appId, enabled: false, percent: 10 })
    const live = await release({ appId })
    const beta = await release({ appId, channel: 'beta', enabled: false })
    const android = await release({ appId, platform: 'android', percent: 5 })
    // A channel that has only an embedded bundle's rows is not listed.
    await stat(`embedded:${appId}:android:nightly`, daysAgo(1), 'active', 4)
    for (const [n, id] of old.entries()) {
      await stat(id, daysAgo(1), 'active', n + 1)
      await stat(id, daysAgo(2), 'active', 2)
      await stat(id, daysAgo(3), 'downloaded', 9)
      await stat(id, daysAgo(3), 'failed', 1, 'js_error')
      await stat(id, daysAgo(40), 'active', 6)
    }
    await stat(stopped, daysAgo(1), 'active', 11)
    await stat(stopped, daysAgo(4), 'applied', 3)
    await stat(beta, daysAgo(1), 'active', 5)
    await stat(beta, daysAgo(2), 'downloaded', 5)
    await stat(android, daysAgo(1), 'active', 2)
    await stat(android, daysAgo(2), 'downloaded', 8)
    await stat(android, daysAgo(2), 'applied', 7)
    await stat(live, daysAgo(0), 'active', 3)
    await stat(live, daysAgo(1), 'active', 30)
    await stat(live, daysAgo(2), 'downloaded', 40)
    await stat(live, daysAgo(2), 'applied', 38)
    await stat(live, daysAgo(2), 'failed', 2, 'js_error')
    await stat(live, daysAgo(2), 'failed', 1, 'incompatible')
    await stat(ramping, daysAgo(1), 'active', 8)
    await stat(ramping, daysAgo(5), 'downloaded', 12)
    await stat(ramping, daysAgo(5), 'failed', 6, 'not_marked')
    await stat(paused, daysAgo(1), 'active', 4)
    await stat(paused, daysAgo(5), 'downloaded', 4)
    await stat(embedded, daysAgo(1), 'active', 17)
    await stat(embedded, daysAgo(2), 'hook_not_run', 7)
    await stat(embedded, daysAgo(9), 'hook_not_run', 2)
    await stat(embedded, daysAgo(30), 'hook_not_run', 50)
    await stat(embedded, daysAgo(2), 'applied', 99)
    // The old read, kept here: every row of the window for every release and embedded id.
    const all = await env.DB.prepare(
      `SELECT release_id, day, event, reason, count FROM stats WHERE day >= ?
       AND release_id IN (SELECT id FROM releases UNION SELECT 'embedded:' || app_id || ':' || platform || ':' || channel FROM releases)`,
    )
      .bind(daysAgo(13))
      .all<{ release_id: string; day: string; event: string; reason: string; count: number }>()
    const releases = (
      await env.DB.prepare(
        'SELECT id, platform, channel, enabled, paused, rollout_percent FROM releases WHERE app_id = ? ORDER BY seq DESC',
      )
        .bind(appId)
        .all<{
          id: string
          platform: string
          channel: string
          enabled: number
          paused: number
          rollout_percent: number
        }>()
    ).results
    const project = (await get('/v1/dash/projects')).body.projects.find((p: { appId: string }) => p.appId === appId)
    expect(project.channels.map((c: { platform: string; channel: string }) => `${c.platform}/${c.channel}`)).toEqual([
      'android/production',
      'ios/beta',
      'ios/production',
    ])
    for (const c of project.channels as { platform: string; channel: string; live: any; rollingOut: any[] }[]) {
      const inChannel = releases.filter((r) => r.platform === c.platform && r.channel === c.channel)
      const ids = new Set([...inChannel.map((r) => r.id), `embedded:${appId}:${c.platform}:${c.channel}`])
      const expected = summariesOf(
        all.results.filter((r) => ids.has(r.release_id)).map((r) => ({ ...r, releaseId: r.release_id })),
        inChannel.filter((r) => r.enabled === 1).map((r) => r.id),
        new Date(),
      )
      const shown = [c.live, ...c.rollingOut].filter(Boolean)
      for (const entry of shown) expect(entry).toMatchObject(expected.get(entry.releaseId) as object)
    }
    const production = project.channels[2]
    expect(production.live.releaseId).toBe(live)
    expect(production.rollingOut.map((r: { releaseId: string }) => r.releaseId)).toEqual([ramping])
    // The adoption denominator counts the stopped and superseded releases' devices and the embedded bundle's.
    const total = old.reduce((sum, _, n) => sum + n + 1, 0) + 11 + 30 + 8 + 4 + 17
    expect(production.live.adoptionPercent).toBeCloseTo((30 / total) * 100, 10)
    expect(production.rollingOut[0].warnings[0]).toContain('hook_not_run on embedded: 9.')
    expect(production.live).toMatchObject({ downloaded: 40, applied: 38, failed: 3, incompatible: 1 })
    expect(paused).toBeDefined()
  })

  it('has no name and feedback off for a project with no settings row', async () => {
    const appId = freshApp()
    await release({ appId })
    const project = (await get('/v1/dash/projects')).body.projects.find((p: { appId: string }) => p.appId === appId)
    expect(project).toMatchObject({ name: null, feedbackEnabled: false })
  })
})

describe('GET /v1/dash/channel-days', () => {
  it('has every UTC day oldest first, with active counts by release and for the store build', async () => {
    const appId = freshApp()
    const a = await release({ appId })
    const b = await release({ appId })
    await stat(a, daysAgo(2), 'active', 5)
    await stat(b, daysAgo(2), 'active', 7)
    await stat(`embedded:${appId}:ios:production`, daysAgo(1), 'active', 3)
    await stat(a, daysAgo(1), 'downloaded', 99)
    const { body } = await get(`/v1/dash/channel-days?appId=${appId}&platform=ios&channel=production&days=3`)
    expect(body.days.map((d: { day: string }) => d.day)).toEqual([daysAgo(2), daysAgo(1), daysAgo(0)])
    expect(body.days[0].active).toEqual({ [a]: 5, [b]: 7 })
    expect(body.days[1].active).toEqual({ embedded: 3 })
    expect(body.days[2].active).toEqual({})
    expect(body.events).toEqual([])
    expect(body.eventsTruncated).toBe(false)
  })

  it('defaults to 14 days, and refuses 0, 91 and text', async () => {
    const q = 'appId=x&platform=ios&channel=production'
    expect((await get(`/v1/dash/channel-days?${q}`)).body.days).toHaveLength(14)
    expect((await get(`/v1/dash/channel-days?${q}&days=90`)).body.days).toHaveLength(90)
    for (const days of ['0', '91', 'abc', '1.5']) {
      const { status, body } = await get(`/v1/dash/channel-days?${q}&days=${days}`)
      expect(status, days).toBe(400)
      expect(body.error).toBe('invalid_request')
    }
  })
})

describe('GET /v1/dash/releases/:id', () => {
  it('lists answer_rejected events by reason in rejectedReasons, apart from the failure reasons', async () => {
    const appId = freshApp()
    const id = await release({ appId })
    await stat(id, daysAgo(1), 'answer_rejected', 4, 'unsigned')
    await stat(id, daysAgo(1), 'answer_rejected', 1, 'bad_signature')
    await stat(id, daysAgo(0), 'answer_rejected', 2, 'unsigned')
    await stat(id, daysAgo(1), 'failed', 3, 'hook_miss')
    const { body } = await get(`/v1/dash/releases/${id}?days=2`)
    expect(body.days[0]).toMatchObject({
      failed: 3,
      reasons: { hook_miss: 3 },
      rejectedReasons: { unsigned: 4, bad_signature: 1 },
    })
    expect(body.days[1]).toMatchObject({ failed: 0, reasons: {}, rejectedReasons: { unsigned: 2 } })
  })

  it('has the release, a series for each day, and no open alert when no check raised one', async () => {
    const appId = freshApp()
    const id = await release({ appId })
    await stat(id, daysAgo(1), 'downloaded', 10)
    await stat(id, daysAgo(1), 'applied', 8)
    await stat(id, daysAgo(1), 'active', 6)
    await stat(id, daysAgo(1), 'failed', 3, 'hook_miss')
    await stat(id, daysAgo(1), 'failed', 1, 'incompatible')
    await stat(id, daysAgo(1), 'js_error', 2)
    const { body } = await get(`/v1/dash/releases/${id}?days=3`)
    expect(body.release).toMatchObject({ id, appId, state: 'live', paused: false, enabled: true })
    expect(body.openAlert).toBeNull()
    expect(body.days.map((d: { day: string }) => d.day)).toEqual([daysAgo(2), daysAgo(1), daysAgo(0)])
    expect(body.days[1]).toEqual({
      day: daysAgo(1),
      downloaded: 10,
      applied: 8,
      active: 6,
      failed: 4,
      jsError: 2,
      reasons: { hook_miss: 3, incompatible: 1 },
      rejectedReasons: {},
    })
    expect(body.days[0]).toMatchObject({ downloaded: 0, failed: 0, reasons: {} })
    expect(body.events).toEqual([])
    expect(body.eventsTruncated).toBe(false)
    expect(body.previous).toBeNull()
  })

  it('reads the Hermes bytecode version from the stored bundle’s header', async () => {
    const appId = freshApp()
    const sha = crypto.randomUUID().replaceAll('-', '').repeat(2)
    await env.BUNDLES.put(sha, hermesBytes(96, 4096))
    const id = await release({ appId, bundleSha256: sha })
    expect((await get(`/v1/dash/releases/${id}`)).body.bytecodeVersion).toBe(96)
  })

  it('has no bytecode version when the bundle is missing, too short or not Hermes, and still answers', async () => {
    const appId = freshApp()
    const sha = () => crypto.randomUUID().replaceAll('-', '').repeat(2)
    const missing = await release({ appId, bundleSha256: sha() })
    const short = sha()
    await env.BUNDLES.put(short, hermesBytes(96).subarray(0, 11))
    const notHermes = sha()
    await env.BUNDLES.put(notHermes, new Uint8Array(64).fill(7))
    for (const bundleSha256 of [undefined, short, notHermes]) {
      const id = await release({ appId, bundleSha256 })
      const { status, body } = await get(`/v1/dash/releases/${id}`)
      expect(status).toBe(200)
      expect(body.bytecodeVersion).toBeNull()
    }
    expect((await get(`/v1/dash/releases/${missing}`)).body.bytecodeVersion).toBeNull()
  })

  it('answers an unknown release, and the store build, with 404, and days over 90 with 400', async () => {
    const appId = freshApp()
    await release({ appId })
    expect((await get('/v1/dash/releases/nothing')).status).toBe(404)
    // The store build has no release row, so it is never a release page, and never a baseline.
    expect((await get(`/v1/dash/releases/embedded:${appId}:ios:production`)).status).toBe(404)
    const id = await release({ appId })
    for (const days of ['0', '91', 'x'])
      expect((await get(`/v1/dash/releases/${id}?days=${days}`)).status, days).toBe(400)
    expect((await get(`/v1/dash/releases/${id}?days=90`)).status).toBe(200)
  })
})

describe('previous release', () => {
  const previousOf = async (id: string) => (await get(`/v1/dash/releases/${id}`)).body.previous

  it('is none for the first release on a framework id, and the store build is never one', async () => {
    const appId = freshApp()
    const first = await release({ appId })
    await stat(`embedded:${appId}:ios:production`, daysAgo(1), 'active', 100)
    expect(await previousOf(first)).toBeNull()
  })

  it('skips a stopped release, and uses the next older enabled one', async () => {
    const appId = freshApp()
    const good = await release({ appId })
    await release({ appId, enabled: false })
    const current = await release({ appId })
    expect((await previousOf(current)).id).toBe(good)
  })

  it('uses a paused release, with its state and its own summary', async () => {
    const appId = freshApp()
    const paused = await release({ appId, paused: true, percent: 30 })
    await stat(paused, daysAgo(1), 'applied', 40)
    await stat(paused, daysAgo(1), 'failed', 10, 'js_error')
    const current = await release({ appId })
    const previous = await previousOf(current)
    expect(previous).toMatchObject({ id: paused, state: 'paused' })
    expect(previous.summary.failureRate).toBeCloseTo(0.2)
    // The same numbers the channel table shows for it.
    const list = (await get(`/v1/dash/releases?appId=${appId}&platform=ios&channel=production`)).body.releases
    expect(previous.summary).toEqual(list.find((r: { id: string }) => r.id === paused).summary)
  })

  it('still shows when this release is itself stopped or paused', async () => {
    const appId = freshApp()
    const base = await release({ appId })
    const stopped = await release({ appId, enabled: false })
    const paused = await release({ appId, paused: true })
    expect((await previousOf(stopped)).id).toBe(base)
    expect((await previousOf(paused)).id).toBe(base)
  })

  it('is none when the only older releases are on another framework id', async () => {
    const appId = freshApp()
    await release({ appId, frameworkId: 'b'.repeat(64) })
    const current = await release({ appId })
    expect(await previousOf(current)).toBeNull()
    // Another platform or channel is not a baseline either.
    await release({ appId, platform: 'android' })
    await release({ appId, channel: 'beta' })
    expect(await previousOf(current)).toBeNull()
  })

  it('has the same previous release as pickPrevious() over a seeded channel with paused and stopped releases', async () => {
    const appId = freshApp()
    const other = 'c'.repeat(64)
    const ids: string[] = []
    const plan: Partial<SeedRelease>[] = [
      {},
      { paused: true },
      { enabled: false },
      { frameworkId: other },
      { enabled: false, paused: true },
      {},
      { paused: true, percent: 10 },
      { enabled: false },
      { platform: 'android' },
      {},
    ]
    for (const options of plan) ids.push(await release({ appId, ...options }))
    const rows = (
      await env.DB.prepare('SELECT * FROM releases WHERE app_id = ? ORDER BY seq').bind(appId).all<ReleaseRow>()
    ).results
    for (const row of rows) {
      const viaRule = pickPrevious(row, rows)
      const viaQuery = await previousRelease(env.DB, row)
      expect(viaQuery?.id ?? null, `previous of seq ${row.seq}`).toBe(viaRule?.id ?? null)
      if (row.platform === 'ios' && row.framework_id === FRAMEWORK) {
        expect((await previousOf(row.id))?.id ?? null).toBe(viaRule?.id ?? null)
      }
    }
    // Spot checks of the rule itself.
    const byId = new Map(rows.map((r) => [r.id, r]))
    expect(pickPrevious(byId.get(ids[5] as string) as ReleaseRow, rows)?.id).toBe(ids[1])
    expect(pickPrevious(byId.get(ids[9] as string) as ReleaseRow, rows)?.id).toBe(ids[6])
    expect(pickPrevious(byId.get(ids[0] as string) as ReleaseRow, rows)).toBeNull()
  })

  it('skips arms of the same experiment like pickPrevious(): arms, a winner and the release after the experiment', async () => {
    const appId = freshApp()
    const ids: string[] = []
    // base, then two arms and a third arm of one experiment, a release in between that is stopped, then a winner kept by
    // a later release, and a second experiment's arm.
    const plan: Partial<SeedRelease>[] = [{}, {}, {}, {}, { enabled: false }, {}, {}, { paused: true }, {}]
    for (const options of plan) ids.push(await release({ appId, ...options }))
    const mark = (experiment: string, ...at: number[]) =>
      Promise.all(
        at.map((i) =>
          env.DB.prepare('UPDATE releases SET experiment_id = ? WHERE id = ?')
            .bind(experiment, ids[i] as string)
            .run(),
        ),
      )
    await mark('x1', 1, 2, 3)
    await mark('x2', 6, 7)
    const rows = (
      await env.DB.prepare('SELECT * FROM releases WHERE app_id = ? ORDER BY seq').bind(appId).all<ReleaseRow>()
    ).results
    for (const row of rows) {
      const viaRule = pickPrevious(row, rows)
      const viaQuery = await previousRelease(env.DB, row)
      expect(viaQuery?.id ?? null, `previous of seq ${row.seq}`).toBe(viaRule?.id ?? null)
    }
    const byId = new Map(rows.map((r) => [r.id, r]))
    // The last arm of x1 skips the other two and finds the base; the release after the experiment finds an arm (the winner).
    expect((await previousRelease(env.DB, byId.get(ids[3] as string) as ReleaseRow))?.id).toBe(ids[0])
    expect((await previousRelease(env.DB, byId.get(ids[5] as string) as ReleaseRow))?.id).toBe(ids[3])
    expect((await previousRelease(env.DB, byId.get(ids[7] as string) as ReleaseRow))?.id).toBe(ids[5])
  })

  it('reads two entries of releases_target_v2, not the channel', async () => {
    for (const paused of [0, 1] as const) {
      const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${PREVIOUS_SQL(paused)}`)
        .bind('a', 'ios', 'production', FRAMEWORK, 10, null)
        .all<{ detail: string }>()
      const text = plan.results.map((r) => r.detail).join('\n')
      expect(text).toContain('releases_target_v2')
      expect(text).not.toContain('SCAN')
      expect(text).not.toContain('TEMP B-TREE')
    }
  })
})

describe('GET /v1/dash/audit', () => {
  it('with a target returns only that release’s rows, newest first, and nobody else’s', async () => {
    const appId = freshApp()
    const a = await release({ appId })
    const b = await release({ appId })
    await auditRow(a, 'release.rollout', undefined, 'admin-token', { from: 10, to: 20 })
    await auditRow(b, 'release.paused')
    await auditRow(a, 'release.paused', undefined, 'admin-token', { percent: 20 })
    await auditRow(null, 'settings.changed')
    const { body } = await get(`/v1/dash/audit?target=${a}`)
    expect(body.entries.map((e: { action: string }) => e.action)).toEqual(['release.paused', 'release.rollout'])
    expect(body.entries.every((e: { target: string }) => e.target === a)).toBe(true)
    expect(body.entries[0].id).toBeGreaterThan(body.entries[1].id)
    expect(body.entries[1].detail).toEqual({ from: 10, to: 20 })
  })

  it('says which channel a release row was made on, and nothing for another target', async () => {
    const id = await release({ appId: freshApp(), platform: 'android', channel: 'staging' })
    await auditRow(id, 'release.paused', undefined, 'admin-token', { percent: 10 })
    await auditRow(null, 'settings.changed')
    const { body } = await get(`/v1/dash/audit?target=${id}`)
    expect(body.entries.map((e: { channel: string | null }) => e.channel)).toEqual(['android/staging'])
    const all = (await get('/v1/dash/audit?limit=1')).body.entries
    expect(all[0].channel).toBeNull()
  })

  it('names the actor: a member by name, the admin token, anyone else not at all', async () => {
    const member = await seedMember('releaser', { name: 'Sam' })
    const id = crypto.randomUUID()
    await auditRow(id, 'release.rollout', undefined, `user:${member.userId}`)
    await auditRow(id, 'release.paused', undefined, 'admin-token')
    await auditRow(id, 'release.stopped', undefined, 'user:gone')
    await auditRow(id, 'release.enabled', undefined, 'check:failure_rate')
    const { body } = await get(`/v1/dash/audit?target=${id}`)
    expect(body.entries.map((e: { actorName: string | null }) => e.actorName)).toEqual([
      null,
      null,
      'Admin token',
      'Sam',
    ])
  })

  it('pages by id with before and limit', async () => {
    const id = crypto.randomUUID()
    for (let i = 0; i < 5; i++) await auditRow(id, 'release.rollout')
    const first = (await get(`/v1/dash/audit?target=${id}&limit=2`)).body.entries
    const next = (await get(`/v1/dash/audit?target=${id}&limit=2&before=${first[1].id}`)).body.entries
    expect(first).toHaveLength(2)
    expect(next).toHaveLength(2)
    expect(next[0].id).toBeLessThan(first[1].id)
    const everything = (await get(`/v1/dash/audit?target=${id}`)).body.entries
    expect(everything).toHaveLength(5)
  })

  it('with an action returns only that action’s rows, however many newer rows there are', async () => {
    const id = crypto.randomUUID()
    await auditRow(id, 'ramp.ended', undefined, 'guard')
    for (let i = 0; i < 6; i++) await auditRow(id, 'release.paused')
    const { body } = await get(`/v1/dash/audit?target=${id}&action=ramp.ended&limit=1`)
    expect(body.entries.map((e: { action: string }) => e.action)).toEqual(['ramp.ended'])
    expect(body.entries[0].actor).toBe('guard')
  })

  it('uses audit_target for a target, and the primary key without one', async () => {
    const plan = async (sql: string, ...binds: (string | number)[]) =>
      (
        await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .bind(...binds)
          .all<{ detail: string }>()
      ).results
        .map((r) => r.detail)
        .join('\n')
    const withTarget = await plan(AUDIT_SQL({ target: true, before: false }), 'x', 50)
    expect(withTarget).toContain('audit_target')
    expect(withTarget).not.toContain('TEMP B-TREE')
    const withCursor = await plan(AUDIT_SQL({ target: true, before: true }), 'x', 5, 50)
    expect(withCursor).toContain('audit_target')
    expect(await plan(AUDIT_SQL({ target: false, before: false }), 50)).not.toContain('TEMP B-TREE')
  })
})

describe('events', () => {
  const EIGHT = [
    'release.rollout',
    'release.paused',
    'release.unpaused',
    'release.stopped',
    'release.enabled',
    'release.rollback',
    'item.opened',
    'item.resolved',
  ]

  it('holds only the eight actions, oldest first', async () => {
    const appId = freshApp()
    const id = await release({ appId })
    for (const action of ['release.created', ...EIGHT, 'item.updated', 'settings.changed', 'member.joined']) {
      await auditRow(id, action)
    }
    const { body } = await get(`/v1/dash/releases/${id}`)
    expect(body.events.map((e: { action: string }) => e.action)).toEqual(EIGHT)
    expect(body.eventsTruncated).toBe(false)
  })

  it('returns the newest 200 oldest first, and says when older ones were left out', async () => {
    const appId = freshApp()
    const id = await release({ appId })
    for (let i = 0; i < 205; i++)
      await auditRow(id, 'release.rollout', undefined, 'admin-token', { from: i, to: i + 1 })
    const { body } = await get(`/v1/dash/releases/${id}`)
    expect(body.events).toHaveLength(200)
    expect(body.eventsTruncated).toBe(true)
    expect(body.events[0].detail.from).toBe(5)
    expect(body.events[199].detail.from).toBe(204)
    // Exactly 200 is not truncated.
    const exact = await release({ appId })
    for (let i = 0; i < 200; i++) await auditRow(exact, 'release.rollout')
    const full = (await get(`/v1/dash/releases/${exact}`)).body
    expect(full.events).toHaveLength(200)
    expect(full.eventsTruncated).toBe(false)
  })

  it('leaves out rows before the window', async () => {
    const appId = freshApp()
    const id = await release({ appId })
    await auditRow(id, 'release.paused', new Date(Date.now() - 20 * 86_400_000).toISOString())
    await auditRow(id, 'release.unpaused')
    expect((await get(`/v1/dash/releases/${id}?days=7`)).body.events.map((e: { action: string }) => e.action)).toEqual([
      'release.unpaused',
    ])
    expect((await get(`/v1/dash/releases/${id}?days=30`)).body.events).toHaveLength(2)
  })

  it('on a channel come only from its releases', async () => {
    const appId = freshApp()
    const mine = await release({ appId })
    const sibling = await release({ appId })
    const beta = await release({ appId, channel: 'beta' })
    const android = await release({ appId, platform: 'android' })
    const elsewhere = await release({ appId: freshApp() })
    for (const [target, action] of [
      [mine, 'release.paused'],
      [sibling, 'release.stopped'],
      [beta, 'release.rollout'],
      [android, 'release.rollout'],
      [elsewhere, 'release.rollout'],
      [null, 'release.rollout'],
      [sibling, 'settings.changed'],
    ] as [string | null, string][]) {
      await auditRow(target, action)
    }
    const { body } = await get(`/v1/dash/channel-days?appId=${appId}&platform=ios&channel=production`)
    expect(body.events.map((e: { target: string; action: string }) => [e.target, e.action])).toEqual([
      [mine, 'release.paused'],
      [sibling, 'release.stopped'],
    ])
  })

  it('read audit_target for a release and the releases index for a channel', async () => {
    const plan = async (sql: string, ...binds: (string | number)[]) =>
      (
        await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .bind(...binds)
          .all<{ detail: string }>()
      ).results
        .map((r) => r.detail)
        .join('\n')
    const actions = EIGHT
    expect(await plan(EVENTS_SQL('release'), 'x', '2026-01-01T00:00:00.000Z', ...actions)).toContain('audit_target')
    expect(await plan(EVENTS_SQL('channel'), 'a', 'ios', 'p', '2026-01-01T00:00:00.000Z', ...actions)).toContain(
      'audit_target',
    )
  })
})

describe('GET /v1/dash/binaries', () => {
  it('leaves releases of another framework out of getsNow', async () => {
    const appId = freshApp()
    const nitro = await release({ appId })
    const native = await release({ appId })
    await env.DB.prepare("UPDATE releases SET framework = 'react-native' WHERE id = ?").bind(native).run()
    await env.DB.prepare(
      "INSERT INTO binaries (app_id, platform, framework_id, binary_version, first_seen, min_seq) VALUES (?, 'ios', ?, '1.0.0', '2026-01-01T00:00:00.000Z', 0)",
    )
      .bind(appId, FRAMEWORK)
      .run()
    const { body } = await get(`/v1/dash/binaries?appId=${appId}&platform=ios&channel=production`)
    expect(body.binaries[0].getsNow).toBe(nitro)
  })

  async function binary(appId: string, frameworkId: string, version: string, minSeq: number, firstSeen: string) {
    await env.DB.prepare(
      'INSERT INTO binaries (app_id, platform, framework_id, binary_version, first_seen, min_seq) VALUES (?, ?, ?, ?, ?, ?)',
    )
      .bind(appId, 'ios', frameworkId, version, firstSeen, minSeq)
      .run()
  }

  it('says which release a new install of each binary gets on a channel', async () => {
    const appId = freshApp()
    const old = await release({ appId })
    const oldSeq = (await rowOf(old)).seq
    await release({ appId, paused: true })
    const live = await release({ appId, percent: 50 })
    await release({ appId, enabled: false })
    await binary(appId, FRAMEWORK, '1.0.0', oldSeq - 1, '2026-01-01T00:00:00.000Z')
    await binary(appId, FRAMEWORK, '2.0.0', (await rowOf(live)).seq, '2026-02-01T00:00:00.000Z')
    await binary(appId, 'd'.repeat(64), '3.0.0', 0, '2026-03-01T00:00:00.000Z')
    const { body } = await get(`/v1/dash/binaries?appId=${appId}&platform=ios&channel=production`)
    const reported = { source: 'reported', registeredAt: null, framework: 'nitro-ui' }
    const unregistered = {
      engine: null,
      bytecodeVersion: null,
      reportedBytecodeVersion: null,
      bundleSha256: null,
      channel: null,
    }
    expect(body.binaries).toEqual([
      {
        frameworkId: 'd'.repeat(64),
        binaryVersion: '3.0.0',
        firstSeen: '2026-03-01T00:00:00.000Z',
        getsNow: null,
        ...reported,
        ...unregistered,
      },
      // Newer than nothing: the binary came with the newest release.
      {
        frameworkId: FRAMEWORK,
        binaryVersion: '2.0.0',
        firstSeen: '2026-02-01T00:00:00.000Z',
        getsNow: null,
        ...reported,
        ...unregistered,
      },
      // The paused release is skipped; the newest unpaused one above min_seq is the 50% release.
      {
        frameworkId: FRAMEWORK,
        binaryVersion: '1.0.0',
        firstSeen: '2026-01-01T00:00:00.000Z',
        getsNow: live,
        ...reported,
        ...unregistered,
      },
    ])
    const noChannel = (await get(`/v1/dash/binaries?appId=${appId}&platform=ios`)).body.binaries
    expect(noChannel.every((b: { getsNow: null }) => b.getsNow === null)).toBe(true)
    expect(noChannel).toHaveLength(3)
  })

  it('names the release published after a registration for its channel, and none for another', async () => {
    const appId = freshApp()
    await release({ appId })
    const registered = await register(registerBody(appId, { channel: 'production' }))
    expect(registered.status).toBe(201)
    const after = await release({ appId })
    const betaAfter = await release({ appId, channel: 'beta' })
    const production = (await get(`/v1/dash/binaries?appId=${appId}&platform=ios&channel=production`)).body.binaries
    expect(production.find((b: { binaryVersion: string }) => b.binaryVersion === '2.0.0/7')).toMatchObject({
      getsNow: after,
      source: 'registered',
      firstSeen: null,
      channel: 'production',
    })
    const beta = (await get(`/v1/dash/binaries?appId=${appId}&platform=ios&channel=beta`)).body.binaries
    expect(beta.find((b: { binaryVersion: string }) => b.binaryVersion === '2.0.0/7')?.getsNow).toBeNull()
    expect(betaAfter).not.toBe(after)
  })
})

describe('release labels in the console reads', () => {
  it('number each platform and channel from 1, on the release list and the release page', async () => {
    const appId = freshApp()
    const first = await release({ appId })
    const second = await release({ appId })
    const android = await release({ appId, platform: 'android' })
    const beta = await release({ appId, channel: 'beta' })
    const list = (await get(`/v1/dash/releases?appId=${appId}&platform=ios&channel=production`)).body
    expect(list.releases.map((r: { id: string; label: number }) => [r.id, r.label])).toEqual([
      [second, 2],
      [first, 1],
    ])
    expect((await get(`/v1/dash/releases/${second}`)).body.release.label).toBe(2)
    expect((await get(`/v1/dash/releases/${android}`)).body.release.label).toBe(1)
    expect((await get(`/v1/dash/releases/${beta}`)).body.release.label).toBe(1)
  })

  it('are on the live and rolling-out releases of a channel', async () => {
    const appId = freshApp()
    await release({ appId })
    const rolling = await release({ appId, percent: 20 })
    const project = (await get('/v1/dash/projects')).body.projects.find((p: { appId: string }) => p.appId === appId)
    const channel = project.channels[0]
    expect(channel.live).toMatchObject({ releaseId: rolling, label: 2 })
    expect(channel.rollingOut.map((r: { label: number }) => r.label)).toEqual([2])
  })

  it('are on audit entries about a release, and null on any other entry', async () => {
    const appId = freshApp()
    await release({ appId })
    const second = await release({ appId })
    await auditRow(second, 'release.paused', undefined, 'admin-token', { percent: 10 })
    await auditRow(null, 'settings.changed')
    expect((await get(`/v1/dash/audit?target=${second}`)).body.entries.map((e: { label: number }) => e.label)).toEqual([
      2,
    ])
    expect((await get('/v1/dash/audit?limit=1')).body.entries[0].label).toBeNull()
    const channel = (await get(`/v1/dash/channel-days?appId=${appId}&platform=ios&channel=production`)).body
    expect(channel.events.map((e: { label: number | null }) => e.label)).toEqual([2])
    expect((await get(`/v1/dash/releases/${second}`)).body.events.map((e: { label: number }) => e.label)).toEqual([2])
  })
})
