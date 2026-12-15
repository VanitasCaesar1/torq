import type { DashBinariesResponse, DashBinaryFrameworksResponse, RegisterBinaryResponse } from 'torq-protocol'
import { describe, expect, it } from 'vitest'
import type { DashContext } from '../src/dash'
import { registerBinary } from '../src/dash-binaries'
import { binaryRow, newestSeq, register, registerBody, unregister } from './binary-helpers'
import { adminHeaders, consoleCall } from './console-helpers'
import { racing } from './experiments-helpers'
import { dash } from './ramps-helpers'
import { FRAMEWORK, freshApp, launch, publish } from './helpers'
import { env } from './target'
import { auditFor, seedToken } from './token-helpers'

const VERSION = '2.0.0/7'

async function listOf(appId: string, query = 'channel=production'): Promise<DashBinariesResponse['binaries']> {
  const response = await consoleCall(`/v1/dash/binaries?appId=${appId}&platform=ios&${query}`, {
    headers: adminHeaders,
  })
  expect(response.status).toBe(200)
  return ((await response.json()) as DashBinariesResponse).binaries
}

describe('POST /v1/dash/binaries', () => {
  it('records a build before any launch: 201, the floor at that moment, not launched, one audit row', async () => {
    const app = freshApp()
    await publish({ appId: app })
    const floor = await newestSeq()
    const response = await register(registerBody(app, { commit: 'c'.repeat(40) }))
    expect(response.status).toBe(201)
    const body = (await response.json()) as RegisterBinaryResponse
    expect(body).toMatchObject({ minSeq: floor, alreadyRegistered: false, floorSet: true, sameVersion: [] })
    expect(body.binary).toMatchObject({
      frameworkId: FRAMEWORK,
      binaryVersion: VERSION,
      firstSeen: null,
      getsNow: null,
      source: 'registered',
      framework: 'nitro-ui',
      engine: 'nitro-ui@0.3.0',
      bytecodeVersion: 96,
      bundleSha256: 'b'.repeat(64),
      channel: 'production',
    })
    expect(body.binary.registeredAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(await binaryRow(app)).toMatchObject({ launched: 0, min_seq: floor, signed_answers: 0 })
    expect(await auditFor('binary.registered', `${app}/ios/${FRAMEWORK}`)).toEqual([
      {
        actor: 'admin-token',
        action: 'binary.registered',
        target: `${app}/ios/${FRAMEWORK}`,
        detail: {
          binaryVersion: VERSION,
          frameworkId: FRAMEWORK,
          bundleSha256: 'b'.repeat(64),
          channel: 'production',
          commit: 'c'.repeat(40),
        },
      },
    ])
  })

  it('gets the release published after it on the registered channel, and none on another', async () => {
    const app = freshApp()
    await register(registerBody(app))
    const newest = (await publish({ appId: app })).id
    await publish({ appId: app, channel: 'beta' })
    expect((await listOf(app, 'channel=production')).find((b) => b.binaryVersion === VERSION)?.getsNow).toBe(newest)
    expect((await listOf(app, 'channel=beta')).find((b) => b.binaryVersion === VERSION)?.getsNow).toBeNull()
  })

  it("names the release of the binary's own framework in getsNow, not a NitroUI one on the same id and channel", async () => {
    const app = freshApp()
    await register(registerBody(app, { framework: 'react-native', engine: 'expo-fingerprint@0.22.0+torq1' }))
    await register(registerBody(app, { binaryVersion: '3.0.0/1' }))
    const native = (await publish({ appId: app, framework: 'react-native' })).id
    // The newer release is NitroUI's, on the same framework id and channel.
    const nitro = (await publish({ appId: app })).id
    const rows = await listOf(app)
    const row = (version: string) => rows.find((b) => b.binaryVersion === version)
    expect(row(VERSION)).toMatchObject({ framework: 'react-native', getsNow: native })
    expect(row('3.0.0/1')).toMatchObject({ framework: 'nitro-ui', getsNow: nitro })
  })

  it('answers 200 alreadyRegistered to the same request again, with no second audit row', async () => {
    const app = freshApp()
    const first = (await (await register(registerBody(app))).json()) as RegisterBinaryResponse
    await publish({ appId: app })
    const again = await register(registerBody(app))
    expect(again.status).toBe(200)
    const body = (await again.json()) as RegisterBinaryResponse
    expect(body.alreadyRegistered).toBe(true)
    // The floor is the first one, not the newest `seq`.
    expect(body.minSeq).toBe(first.minSeq)
    expect(body.binary.registeredAt).toBe(first.binary.registeredAt)
    expect(await auditFor('binary.registered', `${app}/ios/${FRAMEWORK}`)).toHaveLength(1)
  })

  it('answers 409 binary_conflict to another embedded bundle for the same build', async () => {
    const app = freshApp()
    await register(registerBody(app))
    const response = await register(registerBody(app, { bundleSha256: 'd'.repeat(64) }))
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: 'binary_conflict' })
    expect((await binaryRow(app))?.bundle_sha256).toBe('b'.repeat(64))
    expect(await auditFor('binary.registered', `${app}/ios/${FRAMEWORK}`)).toHaveLength(1)
  })

  it('registers a second channel of the same build, with the same or another bundle, and keeps the floor', async () => {
    const app = freshApp()
    const staging = await register(registerBody(app, { channel: 'staging', commit: 'a'.repeat(40) }))
    expect(staging.status).toBe(201)
    const first = (await staging.json()) as RegisterBinaryResponse
    expect(first.floorSet).toBe(true)
    const floor = first.minSeq
    await publish({ appId: app })
    // The same bundle, as NitroUI variants share one (the channel is in the native config), then another bundle.
    const production = await register(registerBody(app, { channel: 'production', commit: 'c'.repeat(40) }))
    expect(production.status).toBe(201)
    const body = (await production.json()) as RegisterBinaryResponse
    expect(body).toMatchObject({ alreadyRegistered: false, minSeq: floor, floorSet: false, floorAt: first.floorAt })
    expect(body.binary.channel).toBe('production')
    expect((await register(registerBody(app, { channel: 'beta', bundleSha256: 'd'.repeat(64) }))).status).toBe(201)
    expect(await auditFor('binary.registered', `${app}/ios/${FRAMEWORK}`)).toHaveLength(3)
    // Each channel is registered once, and a channel's own bundle is the one it keeps.
    expect((await register(registerBody(app, { channel: 'production' }))).status).toBe(200)
    expect((await register(registerBody(app, { channel: 'beta' }))).status).toBe(409)
    expect(await binaryRow(app)).toMatchObject({ registered_channel: 'staging', min_seq: floor })
    const { frameworks } = (await (
      await consoleCall(`/v1/dash/binaries?appId=${app}&platform=ios&group=framework`, { headers: adminHeaders })
    ).json()) as DashBinaryFrameworksResponse
    expect(
      frameworks[0]?.versions
        .filter((v) => v.binaryVersion === VERSION)
        .map((v) => [v.channel, v.commit, v.registeredAt !== null])
        .sort(),
    ).toEqual([
      ['beta', null, true],
      ['production', 'c'.repeat(40), true],
      ['staging', 'a'.repeat(40), true],
    ])
  })

  it('gets the release of a channel the build is registered for, and none on another', async () => {
    const app = freshApp()
    await register(registerBody(app, { channel: 'staging' }))
    await register(registerBody(app, { channel: 'production' }))
    const production = (await publish({ appId: app })).id
    const staging = (await publish({ appId: app, channel: 'staging' })).id
    await publish({ appId: app, channel: 'beta' })
    const getsNow = async (channel: string) =>
      (await listOf(app, `channel=${channel}`)).find((b) => b.binaryVersion === VERSION)?.getsNow
    expect(await getsNow('production')).toBe(production)
    expect(await getsNow('staging')).toBe(staging)
    expect(await getsNow('beta')).toBeNull()
  })

  it("answers a channel's own bundle and time, and the unregister audit row lists every channel", async () => {
    const app = freshApp()
    await register(registerBody(app, { channel: 'staging' }))
    const response = await register(registerBody(app, { channel: 'production', bundleSha256: 'd'.repeat(64) }))
    const body = (await response.json()) as RegisterBinaryResponse
    expect(body.binary).toMatchObject({ channel: 'production', bundleSha256: 'd'.repeat(64) })
    expect((await unregister(app)).status).toBe(200)
    const rows = await auditFor('binary.unregistered', `${app}/ios/${FRAMEWORK}`)
    expect(rows[0]?.detail).toMatchObject({ channels: ['production', 'staging'] })
  })

  it('treats a channel row left by a hand-deleted binaries row as stale', async () => {
    const app = freshApp()
    await register(registerBody(app, { channel: 'production', commit: 'a'.repeat(40) }))
    await env.DB.prepare('DELETE FROM binaries WHERE app_id = ?').bind(app).run()
    await publish({ appId: app })
    await launch({ appId: app }, { binaryVersion: VERSION, statementSeq: 1 })
    const again = await register(registerBody(app, { channel: 'production', bundleSha256: 'e'.repeat(64) }))
    expect(again.status).toBe(201)
    expect(((await again.json()) as RegisterBinaryResponse).binary.bundleSha256).toBe('e'.repeat(64))
    const left = await env.DB.prepare('SELECT bundle_sha256 FROM binary_channels WHERE app_id = ?')
      .bind(app)
      .all<{ bundle_sha256: string }>()
    expect(left.results.map((r) => r.bundle_sha256)).toEqual(['e'.repeat(64)])
  })

  it('keeps every channel when registrations commit in another order than their clocks', async () => {
    const app = freshApp()
    const at = (seconds: number) => ({ at: new Date(Date.UTC(2031, 0, 1, 0, 0, seconds)) })
    // Staging commits first with the later clock, as two Workers whose clocks differ would; then a third channel.
    expect((await dash('POST', '/v1/dash/binaries', registerBody(app, { channel: 'staging' }), at(5))).status).toBe(201)
    expect((await dash('POST', '/v1/dash/binaries', registerBody(app, { channel: 'production' }), at(0))).status).toBe(
      201,
    )
    expect((await dash('POST', '/v1/dash/binaries', registerBody(app, { channel: 'beta' }), at(10))).status).toBe(201)
    const rows = await env.DB.prepare(
      'SELECT channel, registered_at FROM binary_channels WHERE app_id = ? ORDER BY channel',
    )
      .bind(app)
      .all<{ channel: string; registered_at: string }>()
    expect(rows.results.map((r) => r.channel)).toEqual(['beta', 'production', 'staging'])
    // The clocks were honoured: production's row is older than the build's own registration time.
    expect(rows.results[1]?.registered_at).toBe('2031-01-01T00:00:00.000Z')
    expect(
      (await listOf(app, 'channel=production')).find((b) => b.binaryVersion === VERSION)?.registeredAt,
    ).not.toBeNull()
  })

  it('refuses a channel whose artifact differs in signed answers, bytecode version or framework', async () => {
    const app = freshApp()
    expect((await register(registerBody(app, { channel: 'staging' }))).status).toBe(201)
    for (const other of [{ signedAnswers: true }, { bytecodeVersion: 97 }, { framework: 'react-native' as const }]) {
      const response = await register(registerBody(app, { channel: 'production', ...other }))
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ error: 'binary_conflict' })
    }
    const rows = await env.DB.prepare('SELECT channel FROM binary_channels WHERE app_id = ?')
      .bind(app)
      .all<{ channel: string }>()
    expect(rows.results.map((r) => r.channel)).toEqual(['staging'])
    expect(await auditFor('binary.registered', `${app}/ios/${FRAMEWORK}`)).toHaveLength(1)
    // The same facts register.
    expect((await register(registerBody(app, { channel: 'production' }))).status).toBe(201)
  })

  it('keeps a row an older console Worker registered after the migration: gets its release, and a conflict is refused', async () => {
    const app = freshApp()
    await register(registerBody(app, { channel: 'staging' }))
    // What a Worker built before 0019 leaves: only the `binaries` columns.
    await env.DB.prepare('DELETE FROM binary_channels WHERE app_id = ?').bind(app).run()
    const id = (await publish({ appId: app, channel: 'staging' })).id
    expect((await listOf(app, 'channel=staging')).find((b) => b.binaryVersion === VERSION)?.getsNow).toBe(id)
    expect((await listOf(app, 'channel=production')).find((b) => b.binaryVersion === VERSION)?.getsNow).toBeNull()
    const conflict = await register(registerBody(app, { channel: 'staging', bundleSha256: 'd'.repeat(64) }))
    expect(conflict.status).toBe(409)
  })

  it('dates the floor at the registration, not at a launch that came after it', async () => {
    const app = freshApp()
    const staging = (await (
      await register(registerBody(app, { channel: 'staging', signedAnswers: false }))
    ).json()) as RegisterBinaryResponse
    // Let the clock move past the registration, so the launch has a later time.
    await new Promise((resolve) => setTimeout(resolve, 5))
    await launch({ appId: app }, { binaryVersion: VERSION, statementSeq: 1 })
    const launchedAt = (await binaryRow(app))?.first_seen
    expect(launchedAt).not.toBe(staging.floorAt)
    const production = (await (
      await register(registerBody(app, { channel: 'production', signedAnswers: true }))
    ).json()) as RegisterBinaryResponse
    expect(production).toMatchObject({ floorSet: false, minSeq: staging.minSeq, floorAt: staging.floorAt })
    expect(production.floorAt).not.toBe(launchedAt)
  })

  it('dates the floor of a launched-only row at the launch and reports it as not new', async () => {
    const app = freshApp()
    await publish({ appId: app })
    await launch({ appId: app }, { binaryVersion: VERSION, statementSeq: 1 })
    const launchedAt = (await binaryRow(app))?.first_seen
    const body = (await (await register(registerBody(app))).json()) as RegisterBinaryResponse
    expect(body).toMatchObject({ floorSet: false, floorAt: launchedAt })
  })

  it('removes every channel of a build that is unregistered', async () => {
    const app = freshApp()
    await register(registerBody(app, { channel: 'staging' }))
    await register(registerBody(app, { channel: 'production' }))
    expect((await unregister(app)).status).toBe(200)
    const left = await env.DB.prepare('SELECT COUNT(*) AS n FROM binary_channels WHERE app_id = ?')
      .bind(app)
      .first<{ n: number }>()
    expect(left?.n).toBe(0)
    expect((await register(registerBody(app, { channel: 'production' }))).status).toBe(201)
  })

  it('fills in the facts of a launched row and keeps launched, first_seen and min_seq', async () => {
    const app = freshApp()
    await publish({ appId: app })
    await launch({ appId: app }, { binaryVersion: VERSION, statementSeq: 1 })
    const launched = await binaryRow(app)
    await publish({ appId: app })
    const response = await register(registerBody(app, { signedAnswers: false, engine: 'nitro-ui@0.3.1' }))
    expect(response.status).toBe(201)
    const body = (await response.json()) as RegisterBinaryResponse
    expect(body.minSeq).toBe(launched?.min_seq)
    expect(body.binary).toMatchObject({ source: 'reported', firstSeen: launched?.first_seen, engine: 'nitro-ui@0.3.1' })
    expect(await binaryRow(app)).toMatchObject({
      launched: 1,
      first_seen: launched?.first_seen,
      min_seq: launched?.min_seq,
      signed_answers: 1,
      bundle_sha256: 'b'.repeat(64),
    })
    // Devices launched it, so it can not be unregistered.
    const removed = await unregister(app)
    expect(removed.status).toBe(409)
    expect(await removed.json()).toMatchObject({ error: 'binary_reported' })
  })

  it('answers two requests that race with one 201, one 200 and one audit row', async () => {
    const app = freshApp()
    const context = (): DashContext => ({
      env: env as unknown as DashContext['env'],
      request: new Request('https://console.test/v1/dash/binaries', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(registerBody(app)),
      }),
      url: new URL('https://console.test/v1/dash/binaries'),
      principal: { kind: 'admin' },
      session: null,
    })
    // The other request commits between this one's start and its batch.
    let other: Response | undefined
    const raced = racing(async () => void (other = await register(registerBody(app))))
    const losing = await registerBinary(context(), raced)
    expect(other?.status).toBe(201)
    expect(losing.status).toBe(200)
    expect(((await losing.json()) as RegisterBinaryResponse).alreadyRegistered).toBe(true)
    expect(await auditFor('binary.registered', `${app}/ios/${FRAMEWORK}`)).toHaveLength(1)
  })

  it('refuses a body that is not an object, and a bad field, with 400 invalid_request', async () => {
    const app = freshApp()
    const bad = [
      [],
      'text',
      null,
      registerBody(app, { appId: 'No Slug' }),
      registerBody(app, { frameworkId: 'a'.repeat(63) }),
      registerBody(app, { bundleSha256: 'B'.repeat(64) }),
      registerBody(app, { binaryVersion: 'v'.repeat(65) }),
      registerBody(app, { framework: 'flutter' as 'nitro-ui' }),
      registerBody(app, { engine: '' }),
      registerBody(app, { engine: 'e'.repeat(65) }),
      registerBody(app, { engine: 'tab\there' }),
      registerBody(app, { bytecodeVersion: 0 }),
      registerBody(app, { bytecodeVersion: 2 ** 31 }),
      registerBody(app, { bytecodeVersion: 96.5 }),
      registerBody(app, { channel: 'Not A Slug' }),
      registerBody(app, { commit: 'abc123' }),
      registerBody(app, { commit: 'C'.repeat(40) }),
      { ...registerBody(app), platform: 'web' },
      { ...registerBody(app), signedAnswers: 'yes' },
    ]
    for (const body of bad) {
      const response = await register(body)
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(await response.json()).toMatchObject({ error: 'invalid_request' })
    }
    expect(await binaryRow(app)).toBeNull()
  })

  it('stores the channel and a 40-hex or 64-hex commit, and returns them', async () => {
    const app = freshApp()
    const sha1 = 'a1'.repeat(20)
    const sha256 = 'b2'.repeat(32)
    expect(
      (await register(registerBody(app, { binaryVersion: '1.0.0/1', channel: 'beta', commit: sha1 }))).status,
    ).toBe(201)
    expect((await register(registerBody(app, { binaryVersion: '1.0.0/2', commit: sha256 }))).status).toBe(201)
    expect(await binaryRow(app, '1.0.0/1')).toMatchObject({ registered_channel: 'beta', registered_commit: sha1 })
    expect(await binaryRow(app, '1.0.0/2')).toMatchObject({
      registered_channel: 'production',
      registered_commit: sha256,
    })
    const listed = await listOf(app)
    expect(listed.find((b) => b.binaryVersion === '1.0.0/1')?.channel).toBe('beta')
    const { frameworks } = (await (
      await consoleCall(`/v1/dash/binaries?appId=${app}&platform=ios&group=framework`, { headers: adminHeaders })
    ).json()) as DashBinaryFrameworksResponse
    expect(frameworks[0]?.versions.map((v) => [v.binaryVersion, v.channel, v.commit])).toEqual([
      ['1.0.0/1', 'beta', sha1],
      ['1.0.0/2', 'production', sha256],
    ])
  })

  it('names the other framework ids of the same version in sameVersion', async () => {
    const app = freshApp()
    const other = 'e'.repeat(64)
    await register(registerBody(app, { frameworkId: other }))
    await launch({ appId: app, frameworkId: 'f'.repeat(64) }, { binaryVersion: VERSION })
    const response = await register(registerBody(app))
    const body = (await response.json()) as RegisterBinaryResponse
    expect(body.sameVersion.map((s) => [s.frameworkId, s.source]).sort()).toEqual([
      [other, 'registered'],
      ['f'.repeat(64), 'reported'],
    ])
  })

  it('lets a releaser, a releaser service token and the admin token register, and refuses a viewer', async () => {
    const app = freshApp()
    expect(
      (await register(registerBody(app, { binaryVersion: '1.0.0/1' }), (await seedToken('pat', 'viewer')).headers))
        .status,
    ).toBe(403)
    expect(
      (await register(registerBody(app, { binaryVersion: '1.0.0/1' }), (await seedToken('svc', 'viewer')).headers))
        .status,
    ).toBe(403)
    const releaser = await seedToken('pat', 'releaser')
    expect((await register(registerBody(app, { binaryVersion: '1.0.0/1' }), releaser.headers)).status).toBe(201)
    const service = await seedToken('svc', 'releaser')
    expect((await register(registerBody(app, { binaryVersion: '1.0.0/2' }), service.headers)).status).toBe(201)
    expect((await register(registerBody(app, { binaryVersion: '1.0.0/3' }))).status).toBe(201)
    const [one] = await auditFor('binary.registered', `${app}/ios/${FRAMEWORK}`)
    expect(one?.actor).toBe(`pat:${releaser.id}`)
  })
})

describe('DELETE /v1/dash/binaries', () => {
  it('deletes a build not launched yet and writes an audit row', async () => {
    const app = freshApp()
    await register(registerBody(app))
    const response = await unregister(app)
    expect(response.status).toBe(200)
    expect(await binaryRow(app)).toBeNull()
    const rows = await auditFor('binary.unregistered', `${app}/ios/${FRAMEWORK}`)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actor: 'admin-token', detail: { binaryVersion: VERSION, frameworkId: FRAMEWORK } })
    // It can be registered again, and takes a new floor.
    expect((await register(registerBody(app))).status).toBe(201)
  })

  it('answers 409 binary_reported for a launched build, and 404 for none', async () => {
    const app = freshApp()
    await launch({ appId: app }, { binaryVersion: VERSION })
    const reported = await unregister(app)
    expect(reported.status).toBe(409)
    expect(await reported.json()).toMatchObject({ error: 'binary_reported' })
    expect(await binaryRow(app)).not.toBeNull()
    expect(await auditFor('binary.unregistered', `${app}/ios/${FRAMEWORK}`)).toEqual([])
    const missing = await unregister(app, { binaryVersion: '9.9.9/9' })
    expect(missing.status).toBe(404)
  })

  it('asks for the same query as the list, and the same permission as register', async () => {
    const app = freshApp()
    await register(registerBody(app))
    const bare = await consoleCall(`/v1/dash/binaries?appId=${app}&platform=ios`, {
      method: 'DELETE',
      headers: adminHeaders,
    })
    expect(bare.status).toBe(400)
    expect((await unregister(app, {}, (await seedToken('svc', 'viewer')).headers)).status).toBe(403)
    expect((await unregister(app, {}, (await seedToken('svc', 'releaser')).headers)).status).toBe(200)
  })
})

describe('GET /v1/dash/binaries', () => {
  it('returns the new fields, a null firstSeen for a build not launched yet, and the first launch time after', async () => {
    const app = freshApp()
    await register(registerBody(app))
    const [before] = await listOf(app)
    expect(before).toMatchObject({ firstSeen: null, source: 'registered', registeredAt: expect.any(String) })
    await launch({ appId: app }, { binaryVersion: VERSION })
    const [after] = await listOf(app)
    expect(after).toMatchObject({
      source: 'reported',
      registeredAt: before?.registeredAt,
      bundleSha256: 'b'.repeat(64),
    })
    expect(after?.firstSeen).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  const frameworkRead = async (app: string) =>
    (await (
      await consoleCall(`/v1/dash/binaries?appId=${app}&platform=ios&group=framework`, { headers: adminHeaders })
    ).json()) as DashBinaryFrameworksResponse

  it('groups by framework id with sources, dates, sorted versions and signed answers', async () => {
    const app = freshApp()
    const registeredOnly = 'e'.repeat(64)
    await launch({ appId: app }, { binaryVersion: '1.0.0/2' })
    await launch({ appId: app }, { binaryVersion: '1.0.0/1', statementSeq: 4 })
    await register(registerBody(app, { binaryVersion: '1.0.0/3' }))
    await register(registerBody(app, { frameworkId: registeredOnly, binaryVersion: '3.0.0/1', signedAnswers: true }))
    const { frameworks } = await frameworkRead(app)
    expect(frameworks.map((f) => f.frameworkId).sort()).toEqual([FRAMEWORK, registeredOnly].sort())
    const reported = frameworks.find((f) => f.frameworkId === FRAMEWORK)
    expect(reported).toMatchObject({ source: 'reported', signedAnswers: true })
    expect(reported?.firstSeen).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(reported?.versions.map((v) => v.binaryVersion)).toEqual(['1.0.0/1', '1.0.0/2', '1.0.0/3'])
    // The registered version of a reported id is not launched yet.
    expect(reported?.versions[2]).toMatchObject({ firstSeen: null, channel: 'production', commit: null })
    expect(reported?.versions[2]?.registeredAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(reported?.versions[0]).toMatchObject({ registeredAt: null, channel: null, commit: null })
    const only = frameworks.find((f) => f.frameworkId === registeredOnly)
    expect(only).toMatchObject({ source: 'registered', firstSeen: null, signedAnswers: true })
    expect(only?.registeredAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('has no row limit: 150 versions of one id all come back, sorted', async () => {
    const app = freshApp()
    const numbers = Array.from({ length: 150 }, (_, i) => 150 - i)
    await env.DB.prepare(
      `INSERT INTO binaries (app_id, platform, framework_id, binary_version, first_seen, min_seq)
       SELECT ?, 'ios', ?, '1.0.' || substr('000' || value, -3), '2026-01-01T00:00:00.000Z', 0 FROM json_each(?)`,
    )
      .bind(app, FRAMEWORK, JSON.stringify(numbers))
      .run()
    const { frameworks } = await frameworkRead(app)
    expect(frameworks).toHaveLength(1)
    const versions = frameworks[0]?.versions.map((v) => v.binaryVersion) ?? []
    expect(versions).toHaveLength(150)
    expect(versions).toEqual([...versions].sort())
    // The per-version list still stops at 100.
    expect(await listOf(app)).toHaveLength(100)
  })
})
