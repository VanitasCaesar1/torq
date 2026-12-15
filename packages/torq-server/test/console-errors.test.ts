import { beforeEach, describe, expect, it } from 'vitest'
import type { ErrorsResponse } from 'torq-protocol'
import { recordErrorGroups } from '../src/error-groups'
import { ADMIN_TOKEN, browserCall, consoleCall, seedMember, type SeededMember } from './console-helpers'
import { freshApp, freshIp, publish } from './helpers'
import { env } from './target'
import { auditFor, seedToken } from './token-helpers'

type Who = SeededMember | 'admin'

const day = () => new Date().toISOString().slice(0, 10)

function request(who: Who, method: string, path: string) {
  return who === 'admin'
    ? consoleCall(path, { method, headers: { authorization: `Bearer ${ADMIN_TOKEN}` } })
    : browserCall(path, { method, cookie: who.cookie })
}

const list = (who: Who, releaseId: string) => request(who, 'GET', `/v1/dash/releases/${releaseId}/errors`)
const clear = (who: Who, releaseId: string) => request(who, 'DELETE', `/v1/dash/releases/${releaseId}/errors`)

/** Inserts a group the way the device Worker leaves it. */
const group = (
  releaseId: string,
  key: string,
  reports: number,
  extra: { failed?: number; err?: number; lastDay?: string } = {},
) =>
  env.DB.prepare('INSERT INTO error_groups VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(
    releaseId,
    key,
    Number(key.split('.')[0]),
    `${key}.99`,
    reports,
    extra.failed ?? 0,
    extra.err ?? 0,
    '2026-12-01',
    extra.lastDay ?? '2026-12-02',
  )

const charged = async (releaseId: string) =>
  (
    await env.DB.prepare('SELECT value FROM usage WHERE day = ? AND key = ?')
      .bind(day(), `eg:${releaseId}`)
      .first<{ value: number }>()
  )?.value ?? null

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM usage WHERE key LIKE 'eg:%'"),
    env.DB.prepare('DELETE FROM error_groups'),
  ])
})

describe('GET /v1/dash/releases/:id/errors', () => {
  it('lists the groups by reports, most first, as numbers', async () => {
    const { id } = await publish({ appId: freshApp() })
    await env.DB.batch([
      group(id, '3217.3301.40', 5, { failed: 2, err: 1, lastDay: '2026-12-05' }),
      group(id, '9', 40),
      group(id, '12.13', 5, { lastDay: '2026-12-09' }),
    ])
    const viewer = await seedMember('viewer')
    const response = await list(viewer, id)
    expect(response.status).toBe(200)
    const body = (await response.json()) as ErrorsResponse
    expect(body.sourceMap).toBeNull()
    expect(body.groups).toEqual([
      {
        key: [9],
        top: 9,
        sample: [9, 99],
        reports: 40,
        failed: 0,
        err: 0,
        firstDay: '2026-12-01',
        lastDay: '2026-12-02',
      },
      // Equal reports: the newer last day first.
      {
        key: [12, 13],
        top: 12,
        sample: [12, 13, 99],
        reports: 5,
        failed: 0,
        err: 0,
        firstDay: '2026-12-01',
        lastDay: '2026-12-09',
      },
      {
        key: [3217, 3301, 40],
        top: 3217,
        sample: [3217, 3301, 40, 99],
        reports: 5,
        failed: 2,
        err: 1,
        firstDay: '2026-12-01',
        lastDay: '2026-12-05',
      },
    ])
  })

  it('has no groups for a release nothing was reported for, and the stored map when there is one', async () => {
    const { id } = await publish({ appId: freshApp() })
    const admin = await list('admin', id)
    expect(await admin.json()).toEqual({ groups: [], sourceMap: null })
    await env.DB.prepare("INSERT INTO source_maps VALUES (?, ?, 10, '2026-12-01T00:00:00.000Z', 'admin-token')")
      .bind(id, 'a'.repeat(64))
      .run()
    expect(((await (await list('admin', id)).json()) as ErrorsResponse).sourceMap).toEqual({
      bytes: 10,
      sha256: 'a'.repeat(64),
      uploadedAt: '2026-12-01T00:00:00.000Z',
      uploadedBy: 'admin-token',
    })
  })

  it('shows only the release asked for, and answers 404 for an unknown release', async () => {
    const [a, b] = [await publish({ appId: freshApp() }), await publish({ appId: freshApp() })]
    await env.DB.batch([group(a.id, '1.2.3', 4), group(b.id, '5.6.7', 6)])
    expect(((await (await list('admin', a.id)).json()) as ErrorsResponse).groups.map((g) => g.reports)).toEqual([4])
    expect((await list('admin', crypto.randomUUID())).status).toBe(404)
  })

  it('belongs to every member and token that can read, and needs a sign-in', async () => {
    const { id } = await publish({ appId: freshApp() })
    for (const role of ['viewer', 'releaser', 'owner'] as const) {
      expect((await list(await seedMember(role), id)).status, role).toBe(200)
    }
    expect((await list('admin', id)).status).toBe(200)
    const service = await seedToken('svc', 'viewer')
    const viaService = await consoleCall(`/v1/dash/releases/${id}/errors`, { headers: service.headers })
    expect(viaService.status).toBe(200)
    expect((await browserCall(`/v1/dash/releases/${id}/errors`, { method: 'GET' })).status).toBe(401)
  })
})

describe('DELETE /v1/dash/releases/:id/errors', () => {
  it('needs feedback.admin: owners and the admin token, not viewers, releasers or service tokens', async () => {
    const { id } = await publish({ appId: freshApp() })
    await group(id, '1.2.3', 1).run()
    const service = await seedToken('svc', 'releaser')
    for (const role of ['viewer', 'releaser'] as const) {
      expect((await clear(await seedMember(role), id)).status, role).toBe(403)
    }
    const viaService = await consoleCall(`/v1/dash/releases/${id}/errors`, {
      method: 'DELETE',
      headers: service.headers,
    })
    expect(viaService.status).toBe(403)
    expect((await browserCall(`/v1/dash/releases/${id}/errors`, { method: 'DELETE' })).status).toBe(401)
    expect(((await (await list('admin', id)).json()) as ErrorsResponse).groups).toHaveLength(1)
    const owner = await seedMember('owner')
    expect(await (await clear(owner, id)).json()).toEqual({ cleared: 1 })
    await group(id, '4.5.6', 1).run()
    expect(await (await clear('admin', id)).json()).toEqual({ cleared: 1 })
  })

  it("deletes the release's groups and today's eg: counter, and leaves every other release alone", async () => {
    const [a, b] = [await publish({ appId: freshApp() }), await publish({ appId: freshApp() })]
    await env.DB.batch([
      group(a.id, '1.2.3', 4),
      group(a.id, '4.5.6', 2),
      group(b.id, '1.2.3', 9),
      env.DB.prepare('INSERT INTO usage (day, key, value) VALUES (?, ?, 2), (?, ?, 7), (?, ?, 3)').bind(
        day(),
        `eg:${a.id}`,
        day(),
        `eg:${b.id}`,
        '2020-01-01',
        `eg:${a.id}`,
      ),
    ])
    const owner = await seedMember('owner')
    const response = await clear(owner, a.id)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ cleared: 2 })
    expect(((await (await list('admin', a.id)).json()) as ErrorsResponse).groups).toEqual([])
    expect(((await (await list('admin', b.id)).json()) as ErrorsResponse).groups).toHaveLength(1)
    expect(await charged(a.id)).toBeNull()
    expect(await charged(b.id)).toBe(7)
    // Another day's counter is not today's budget.
    expect(
      (await env.DB.prepare("SELECT value FROM usage WHERE day = '2020-01-01'").first<{ value: number }>())?.value,
    ).toBe(3)
    await env.DB.prepare("DELETE FROM usage WHERE day = '2020-01-01'").run()
    // An audit row, with the count, and none for another release.
    const rows = await auditFor('release.errors_cleared', a.id)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.actor).toBe(`user:${owner.userId}`)
    expect(rows[0]?.detail).toEqual({ cleared: 2 })
    expect(await auditFor('release.errors_cleared', b.id)).toEqual([])
  })

  it('answers 404 for an unknown release, and clears nothing', async () => {
    expect((await clear('admin', crypto.randomUUID())).status).toBe(404)
  })

  it('lets a new group form the same day, after a spent budget', async () => {
    const app = freshApp()
    const { id } = await publish({ appId: app })
    await env.DB.prepare('INSERT INTO usage (day, key, value) VALUES (?, ?, 100)').bind(day(), `eg:${id}`).run()
    const record = (key: string) => recordErrorGroups(env as never, app, freshIp(), [[id, `js_error@${key}`, false]])
    await record('1.2.3')
    expect(((await (await list('admin', id)).json()) as ErrorsResponse).groups).toEqual([])
    expect(await (await clear('admin', id)).json()).toEqual({ cleared: 0 })
    await record('1.2.3')
    expect(((await (await list('admin', id)).json()) as ErrorsResponse).groups).toMatchObject([
      { key: [1, 2, 3], reports: 1 },
    ])
    expect(await charged(id)).toBe(1)
  })
})
