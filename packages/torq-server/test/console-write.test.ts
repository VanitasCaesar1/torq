import { env } from './target'
import { describe, expect, it } from 'vitest'
import type { ReleaseRow } from '../src/releases'
import { ADMIN_TOKEN, ORIGIN, browserCall, consoleCall, seedMember, type SeededMember } from './console-helpers'
import { FRAMEWORK, freshApp } from './helpers'

interface SeedRelease {
  appId: string
  platform?: 'ios' | 'android'
  channel?: string
  enabled?: boolean
  paused?: boolean
  percent?: number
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
      FRAMEWORK,
      'a'.repeat(64),
      options.percent ?? 100,
      options.enabled === false ? 0 : 1,
      options.paused ? 1 : 0,
      new Date().toISOString(),
    )
    .run()
  return id
}

async function rowOf(id: string): Promise<ReleaseRow> {
  return (await env.DB.prepare('SELECT * FROM releases WHERE id = ?').bind(id).first<ReleaseRow>()) as ReleaseRow
}

interface Audited {
  actor: string
  action: string
  target: string
  detail: Record<string, unknown> | null
}

/** A release's audit rows, oldest first. */
async function rowsFor(...ids: string[]): Promise<Audited[]> {
  const { results } = await env.DB.prepare(
    `SELECT actor, action, target, detail FROM audit WHERE target IN (${ids.map(() => '?').join(',')}) ORDER BY id`,
  )
    .bind(...ids)
    .all<Omit<Audited, 'detail'> & { detail: string | null }>()
  return results.map((row) => ({ ...row, detail: row.detail === null ? null : JSON.parse(row.detail) }))
}

const rollbackBody = (appId: string) => ({ appId, platform: 'ios', channel: 'production' })

/** A credential: a member's session cookie, or the admin token as a bearer header. */
type Who = SeededMember | 'admin'

async function send(who: Who, method: 'PATCH' | 'POST', path: string, body: unknown) {
  const response =
    who === 'admin'
      ? await consoleCall(path, {
          method,
          headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      : await browserCall(path, { method, body, cookie: who.cookie })
  return { status: response.status, body: (await response.json()) as any }
}

const patch = (who: Who, id: string, body: unknown) => send(who, 'PATCH', `/v1/dash/releases/${id}`, body)
const rollback = (who: Who, body: unknown) => send(who, 'POST', '/v1/dash/rollback', body)

describe('who can write', () => {
  it('lets a releaser, an owner and the admin token act, and refuses a viewer and nobody', async () => {
    const appId = freshApp()
    const id = await release({ appId, percent: 10 })
    const viewer = await seedMember('viewer')
    expect((await patch(viewer, id, { rolloutPercent: 20 })).status).toBe(403)
    expect((await rollback(viewer, { ...rollbackBody(appId), embedded: true })).status).toBe(403)
    // A browser with no session, and a bearer request with the wrong token.
    const nobody = await browserCall(`/v1/dash/releases/${id}`, { method: 'PATCH', body: { rolloutPercent: 20 } })
    expect(nobody.status).toBe(401)
    const wrong = await consoleCall(`/v1/dash/releases/${id}`, {
      method: 'PATCH',
      headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' },
      body: '{"rolloutPercent":20}',
    })
    expect(wrong.status).toBe(401)
    expect((await rowOf(id)).rollout_percent).toBe(10)
    expect(await rowsFor(id)).toEqual([])

    for (const who of [await seedMember('releaser'), await seedMember('owner'), 'admin' as const]) {
      const raised = await patch(who, id, { rolloutPercent: (await rowOf(id)).rollout_percent + 10 })
      expect(raised.status, typeof who === 'string' ? who : who.role).toBe(200)
    }
    expect((await rowOf(id)).rollout_percent).toBe(40)
    expect((await rollback(await seedMember('releaser'), { ...rollbackBody(appId), newest: true })).status).toBe(200)
  })

  it('applies the request rules to a cookie write: the header, the origin and the content type', async () => {
    const id = await release({ appId: freshApp(), percent: 10 })
    const member = await seedMember('releaser')
    const call = (init: { headers?: Record<string, string> }) =>
      consoleCall(`/v1/dash/releases/${id}`, {
        method: 'PATCH',
        body: '{"rolloutPercent":20}',
        headers: {
          'content-type': 'application/json',
          'x-torq': '1',
          origin: ORIGIN,
          cookie: member.cookie,
          ...init.headers,
        },
      })
    expect((await call({ headers: { 'x-torq': '' } })).status).toBe(403)
    expect((await call({ headers: { origin: 'https://evil.test' } })).status).toBe(403)
    expect((await call({ headers: { 'content-type': 'text/plain' } })).status).toBe(415)
    expect((await call({})).status).toBe(200)
    // The same rules guard a rollback.
    const rolled = (headers: Record<string, string>) =>
      consoleCall('/v1/dash/rollback', {
        method: 'POST',
        body: JSON.stringify({ ...rollbackBody('x'), embedded: true }),
        headers: {
          'content-type': 'application/json',
          'x-torq': '1',
          origin: ORIGIN,
          cookie: member.cookie,
          ...headers,
        },
      })
    expect((await rolled({ origin: 'https://evil.test' })).status).toBe(403)
    expect((await rolled({ 'content-type': 'text/plain' })).status).toBe(415)
    expect((await rolled({})).status).toBe(200)
  })

  it('wants a JSON content type on a bearer write too', async () => {
    const id = await release({ appId: freshApp(), percent: 10 })
    const response = await consoleCall(`/v1/dash/releases/${id}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'text/plain' },
      body: '{"rolloutPercent":20}',
    })
    expect(response.status).toBe(415)
    expect((await rowOf(id)).rollout_percent).toBe(10)
  })
})

describe('PATCH /v1/dash/releases/:id', () => {
  it('writes each action × credential as one audit row, with the actor, the release as target and the detail', async () => {
    const releaser = await seedMember('releaser')
    const owner = await seedMember('owner')
    for (const who of [releaser, owner, 'admin' as const]) {
      const actor = who === 'admin' ? 'admin-token' : `user:${who.userId}`
      const id = await release({ appId: freshApp(), percent: 10 })
      expect((await patch(who, id, { rolloutPercent: 40 })).status).toBe(200)
      expect((await patch(who, id, { paused: true })).status).toBe(200)
      expect((await patch(who, id, { paused: false })).status).toBe(200)
      expect((await patch(who, id, { enabled: false })).status).toBe(200)
      expect((await patch(who, id, { enabled: true })).status).toBe(200)
      expect(await rowsFor(id)).toEqual([
        { actor, action: 'release.rollout', target: id, detail: { from: 10, to: 40 } },
        { actor, action: 'release.paused', target: id, detail: { percent: 40 } },
        { actor, action: 'release.unpaused', target: id, detail: { percent: 40 } },
        { actor, action: 'release.stopped', target: id, detail: null },
        { actor, action: 'release.enabled', target: id, detail: { percent: 40 } },
      ])
    }
  })

  it('writes no audit row for a request that changes nothing', async () => {
    const id = await release({ appId: freshApp(), percent: 50 })
    for (const body of [{ rolloutPercent: 50 }, { paused: false }, { enabled: true }]) {
      expect((await patch('admin', id, body)).status, JSON.stringify(body)).toBe(200)
    }
    await patch('admin', id, { paused: true })
    expect((await patch('admin', id, { paused: true })).status).toBe(200)
    await patch('admin', id, { enabled: false })
    expect((await patch('admin', id, { enabled: false })).status).toBe(200)
    expect((await rowsFor(id)).map((row) => row.action)).toEqual(['release.paused', 'release.stopped'])
  })

  it('returns the release with its state', async () => {
    const id = await release({ appId: freshApp(), percent: 10 })
    const raised = await patch('admin', id, { rolloutPercent: 60 })
    expect(raised.body.release).toMatchObject({
      id,
      rolloutPercent: 60,
      enabled: true,
      paused: false,
      state: 'rolling_out',
    })
    expect(raised.body.release.updatedAt).toEqual(expect.any(String))
    expect((await patch('admin', id, { paused: true })).body.release).toMatchObject({ paused: true, state: 'paused' })
    expect((await patch('admin', id, { enabled: false })).body.release).toMatchObject({
      enabled: false,
      state: 'stopped',
    })
    expect((await patch('admin', id, { enabled: true })).body.release).toMatchObject({
      paused: false,
      state: 'rolling_out',
    })
  })

  it('takes one field per request', async () => {
    const id = await release({ appId: freshApp(), percent: 10 })
    for (const body of [{ rolloutPercent: 20, paused: true }, { paused: true, enabled: false }, {}, []]) {
      const response = await patch('admin', id, body)
      expect(response.status, JSON.stringify(body)).toBe(400)
      expect(response.body.error).toBe('invalid_request')
    }
    for (const body of [
      { rolloutPercent: 0 },
      { rolloutPercent: 101 },
      { rolloutPercent: 1.5 },
      { paused: 'yes' },
      { enabled: 1 },
    ]) {
      expect((await patch('admin', id, body)).status, JSON.stringify(body)).toBe(400)
    }
    expect(await rowsFor(id)).toEqual([])
    expect(await rowOf(id)).toMatchObject({ rollout_percent: 10, enabled: 1, paused: 0 })
  })

  it('answers 409 to a lower raise and to pausing a stopped release, and 404 to a missing one, and writes no row', async () => {
    const id = await release({ appId: freshApp(), percent: 50 })
    const lower = await patch('admin', id, { rolloutPercent: 20 })
    expect([lower.status, lower.body.error]).toEqual([409, 'rollout_decrease'])
    await patch('admin', id, { enabled: false })
    const paused = await patch('admin', id, { paused: true })
    expect([paused.status, paused.body.error]).toEqual([409, 'conflict'])
    expect((await patch('admin', crypto.randomUUID(), { paused: true })).status).toBe(404)
    expect((await rowsFor(id)).map((row) => row.action)).toEqual(['release.stopped'])
  })

  it('keeps the largest value and one chain of audit rows when raises race', async () => {
    const id = await release({ appId: freshApp(), percent: 5 })
    const answers = await Promise.all(
      [20, 60, 40, 60, 90].map((rolloutPercent) => patch('admin', id, { rolloutPercent })),
    )
    expect(answers.every((r) => r.status === 200 || r.status === 409)).toBe(true)
    expect((await rowOf(id)).rollout_percent).toBe(90)
    let at = 5
    for (const row of await rowsFor(id)) {
      const { from, to } = row.detail as { from: number; to: number }
      expect(from).toBe(at)
      expect(to).toBeGreaterThan(from)
      at = to
    }
    expect(at).toBe(90)
  })
})

describe('POST /v1/dash/rollback', () => {
  async function channel(states: Omit<SeedRelease, 'appId'>[] = [{}, {}, {}, {}]) {
    const appId = freshApp()
    const ids: string[] = []
    for (const state of states) ids.push(await release({ appId, ...state }))
    return { appId, ids, body: rollbackBody(appId) }
  }

  it('to: stops every newer release (paused too) and makes the target live, with a row for each', async () => {
    const owner = await seedMember('owner')
    const { ids, body } = await channel([{ enabled: false, paused: true }, {}, { paused: true }, {}])
    const [r1, r2, r3, r4] = ids as [string, string, string, string]
    const answer = await rollback(owner, { ...body, to: r1 })
    expect([answer.status, answer.body]).toEqual([200, { disabled: 3, enabledId: r1, endedExperiments: [] }])
    for (const id of [r1]) expect(await rowOf(id)).toMatchObject({ enabled: 1, paused: 0 })
    for (const id of [r2, r3, r4]) expect((await rowOf(id)).enabled).toBe(0)
    const actor = `user:${owner.userId}`
    for (const id of [r2, r3, r4]) {
      expect(await rowsFor(id)).toEqual([
        { actor, action: 'release.rollback', target: id, detail: { to: r1, effect: 'stopped' } },
      ])
    }
    expect(await rowsFor(r1)).toEqual([
      { actor, action: 'release.rollback', target: r1, detail: { to: r1, effect: 'enabled' } },
    ])
  })

  it('to a paused release makes it live', async () => {
    const { ids, body } = await channel([{ paused: true }, {}])
    const [r1, r2] = ids as [string, string]
    expect((await rollback('admin', { ...body, to: r1 })).status).toBe(200)
    expect(await rowOf(r1)).toMatchObject({ enabled: 1, paused: 0 })
    expect((await rowOf(r2)).enabled).toBe(0)
    expect((await rowsFor(r1)).map((row) => row.detail)).toEqual([{ to: r1, effect: 'enabled' }])
  })

  it('to a live release with nothing newer enabled is a no-op that writes nothing', async () => {
    const { ids, body } = await channel([{}, {}])
    await rollback('admin', { ...body, to: ids[0] })
    const answer = await rollback('admin', { ...body, to: ids[0] })
    expect([answer.status, answer.body]).toEqual([200, { disabled: 0, enabledId: ids[0], endedExperiments: [] }])
    expect(await rowsFor(...ids)).toHaveLength(1)
  })

  it('newest: stops only the newest enabled release, paused or not', async () => {
    // r4 is stopped already, r3 is paused: r3 is the newest enabled release, and r2 and r1 stay.
    const { ids, body } = await channel([{}, {}, { paused: true }, { enabled: false }])
    const [r1, r2, r3, r4] = ids as [string, string, string, string]
    const answer = await rollback('admin', { ...body, newest: true })
    expect([answer.status, answer.body]).toEqual([200, { disabled: 1, enabledId: null, endedExperiments: [] }])
    expect([
      (await rowOf(r1)).enabled,
      (await rowOf(r2)).enabled,
      (await rowOf(r3)).enabled,
      (await rowOf(r4)).enabled,
    ]).toEqual([1, 1, 0, 0])
    expect(await rowsFor(r1, r2, r4)).toEqual([])
    expect(await rowsFor(r3)).toEqual([{ actor: 'admin-token', action: 'release.stopped', target: r3, detail: null }])
    // A live newest release is stopped the same way, and the one below is next.
    expect((await rollback('admin', { ...body, newest: true })).status).toBe(200)
    expect([(await rowOf(r1)).enabled, (await rowOf(r2)).enabled]).toEqual([1, 0])
  })

  it('newest: answers 409 when no release is enabled, and never touches another channel', async () => {
    const { ids, body } = await channel([{ enabled: false }])
    const other = await channel([{}, {}])
    const answer = await rollback('admin', { ...body, newest: true })
    expect([answer.status, answer.body.error]).toEqual([409, 'conflict'])
    expect(await rowsFor(...ids)).toEqual([])
    expect((await rollback('admin', { ...body, platform: 'android', newest: true })).status).toBe(409)
    for (const id of other.ids) expect((await rowOf(id)).enabled).toBe(1)
  })

  it('newest: two requests at once never stop two releases for one click each', async () => {
    const { ids, body } = await channel([{}, {}, {}])
    const answers = await Promise.all([
      rollback('admin', { ...body, newest: true }),
      rollback('admin', { ...body, newest: true }),
    ])
    const won = answers.filter((a) => a.status === 200).length
    // Either the second read the first one's result and stopped the next release, or it lost the race and got 409.
    expect(answers.every((a) => a.status === 200 || a.status === 409)).toBe(true)
    expect(won).toBeGreaterThan(0)
    expect(await rowsFor(...ids)).toHaveLength(won)
    expect((await Promise.all(ids.map(rowOf))).filter((row) => row.enabled === 0)).toHaveLength(won)
  })

  it('embedded: stops every enabled release and writes a row for each with to: embedded', async () => {
    const { ids, body } = await channel([{ enabled: false }, { paused: true }, {}])
    const [r1, r2, r3] = ids as [string, string, string]
    const answer = await rollback('admin', { ...body, embedded: true })
    expect([answer.status, answer.body]).toEqual([200, { disabled: 2, enabledId: null, endedExperiments: [] }])
    for (const id of ids) expect((await rowOf(id)).enabled).toBe(0)
    expect(await rowsFor(r1)).toEqual([])
    for (const id of [r2, r3]) {
      expect(await rowsFor(id)).toEqual([
        { actor: 'admin-token', action: 'release.rollback', target: id, detail: { to: 'embedded', effect: 'stopped' } },
      ])
    }
    // Nothing left to stop: 200, no rows.
    expect((await rollback('admin', { ...body, embedded: true })).body).toEqual({
      disabled: 0,
      enabledId: null,
      endedExperiments: [],
    })
    expect(await rowsFor(...ids)).toHaveLength(2)
  })

  it('wants the channel and exactly one of to, newest and embedded', async () => {
    const { ids, body } = await channel([{}, {}])
    const bad: unknown[] = [
      body,
      { ...body, to: ids[0], newest: true },
      { ...body, newest: true, embedded: true },
      { ...body, newest: false },
      { ...body, embedded: 'yes' },
      { ...body, to: 5 },
      { ...body, to: '' },
      { appId: body.appId, channel: 'production', embedded: true },
      { ...body, platform: 'web', embedded: true },
      [],
    ]
    for (const request of bad) {
      const answer = await rollback('admin', request)
      expect(answer.status, JSON.stringify(request)).toBe(400)
    }
    expect((await rollback('admin', { ...body, to: crypto.randomUUID() })).status).toBe(404)
    for (const id of ids) expect((await rowOf(id)).enabled).toBe(1)
    expect(await rowsFor(...ids)).toEqual([])
  })

  it('does not stop a release of another channel when `to` names it', async () => {
    const one = await channel([{}, {}])
    const other = await channel([{}, {}])
    expect((await rollback('admin', { ...one.body, to: other.ids[0] })).status).toBe(404)
    for (const id of [...one.ids, ...other.ids]) expect((await rowOf(id)).enabled).toBe(1)
  })
})

describe('what the writes leave for the read routes', () => {
  it("shows a release's rows on its audit list and as chart events, named for the member", async () => {
    const appId = freshApp()
    const id = await release({ appId, percent: 10 })
    const member = await seedMember('releaser', { name: 'Sam' })
    await patch(member, id, { rolloutPercent: 30 })
    await patch('admin', id, { paused: true })
    const audit = await consoleCall(`/v1/dash/audit?target=${id}`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    })
    const entries = ((await audit.json()) as any).entries
    expect(entries.map((e: any) => [e.action, e.actorName])).toEqual([
      ['release.paused', 'Admin token'],
      ['release.rollout', 'Sam'],
    ])
    const page = await consoleCall(`/v1/dash/releases/${id}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } })
    const body = (await page.json()) as any
    expect(body.events.map((e: any) => e.action)).toEqual(['release.rollout', 'release.paused'])
    expect(body.events[0].detail).toEqual({ from: 10, to: 30 })
    const days = await consoleCall(`/v1/dash/channel-days?appId=${appId}&platform=ios&channel=production&days=7`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    })
    expect(((await days.json()) as any).events).toHaveLength(2)
  })

  it('moves the previous release when the one below is stopped', async () => {
    const appId = freshApp()
    const [r1, r2, r3] = [await release({ appId }), await release({ appId }), await release({ appId })]
    const previous = async () =>
      (
        (await (
          await consoleCall(`/v1/dash/releases/${r3}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } })
        ).json()) as any
      ).previous?.id
    expect(await previous()).toBe(r2)
    await patch('admin', r2, { enabled: false })
    expect(await previous()).toBe(r1)
  })
})
