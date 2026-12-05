import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import type { Announcement, AnnouncementsResponse, DashAnnouncement } from 'torq-protocol'
import { OPEN_ENDED } from 'torq-protocol'
import { ADMIN_TOKEN, browserCall, consoleCall, seedMember, type SeededMember } from './console-helpers'
import { at, announce } from './announcement-helpers'
import { freshApp, launch } from './helpers'
import { auditFor, seedToken } from './token-helpers'

type Who = SeededMember | 'admin' | { headers: { authorization: string } }

async function request(who: Who, method: string, path: string, body?: unknown) {
  const response =
    who === 'admin' || 'headers' in who
      ? await consoleCall(path, {
          method,
          headers: {
            ...(who === 'admin' ? { authorization: `Bearer ${ADMIN_TOKEN}` } : who.headers),
            'content-type': 'application/json',
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      : await browserCall(path, { method, body, cookie: who.cookie })
  return { status: response.status, body: (await response.json()) as any }
}

const list = (who: Who, appId: string, query = '') =>
  request(who, 'GET', `/v1/dash/announcements?appId=${appId}${query}`)
const publish = (who: Who, body: unknown) => request(who, 'POST', '/v1/dash/announcements', body)

/** Every page of a list, following `next`, as the ids in the order served. */
async function pages(who: Who, appId: string, query: string, limit: number): Promise<{ ids: string[]; pages: number }> {
  const ids: string[] = []
  let next: string | null = null
  let count = 0
  do {
    const page = await list(who, appId, `${query}&limit=${limit}${next ? `&before=${next}` : ''}`)
    expect(page.status).toBe(200)
    const body = page.body as AnnouncementsResponse
    ids.push(...body.announcements.map((a) => a.id))
    next = body.next
    count += 1
    expect(count).toBeLessThan(50)
  } while (next)
  return { ids, pages: count }
}

// Storage is shared between tests, so each test gets its own id prefix; ids still sort by `n` within a test.
let namespace = 0
beforeEach(() => {
  namespace += 1
})
const id = (n: number) =>
  `${namespace.toString(16).padStart(8, '0')}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`

describe('GET /v1/dash/announcements', () => {
  it('lists showing and scheduled announcements as current, ordered starts_at DESC then id, with who made each', async () => {
    const appId = freshApp()
    const sam = await seedMember('releaser', { name: 'Sam' })
    const viewer = await seedMember('viewer')
    const t = at(-30)
    await announce({
      appId,
      id: id(3),
      title: 'showing, started 30 min ago, tie',
      startsAt: t,
      createdBy: `user:${sam.userId}`,
    })
    await announce({ appId, id: id(2), title: 'showing, tie, smaller id', startsAt: t, createdBy: 'admin-token' })
    await announce({
      appId,
      id: id(1),
      title: 'showing, oldest',
      startsAt: at(-90),
      endsAt: at(60),
      createdBy: 'svc:abc',
    })
    await announce({ appId, id: id(4), title: 'scheduled', startsAt: at(120), endsAt: at(240), createdBy: 'user:gone' })
    await announce({ appId, id: id(5), title: 'ended', startsAt: at(-90), endsAt: at(-10) })
    await announce({ appId: freshApp(), title: 'another app' })

    const { status, body } = await list(viewer, appId)
    expect(status).toBe(200)
    const rows = (body as AnnouncementsResponse).announcements
    expect(rows.map((a) => a.id)).toEqual([id(4), id(2), id(3), id(1)])
    const byId = Object.fromEntries(rows.map((a) => [a.id, a]))
    expect(byId[id(3)]).toMatchObject({
      appId,
      platform: null,
      channel: null,
      minBinaryVersion: null,
      url: null,
      endsAt: null,
      createdBy: `user:${sam.userId}`,
      createdByName: 'Sam',
    })
    expect(byId[id(2)]?.createdByName).toBe('Admin token')
    // A service token and a member who is gone have no name to show.
    expect(byId[id(1)]?.createdByName).toBeNull()
    expect(byId[id(4)]?.createdByName).toBeNull()
    expect(byId[id(1)]?.endsAt).not.toBeNull()
    expect(rows.every((a) => a.endsAt === null || a.endsAt > new Date().toISOString())).toBe(true)
    expect((body as AnnouncementsResponse).next).toBeNull()
  })

  it('lists ended announcements as ended, ordered ends_at DESC then id', async () => {
    const appId = freshApp()
    const viewer = await seedMember('viewer')
    const t = at(-20)
    await announce({ appId, id: id(9), title: 'ended long ago', startsAt: at(-900), endsAt: at(-800) })
    await announce({ appId, id: id(7), title: 'tie, larger id', startsAt: at(-200), endsAt: t })
    await announce({ appId, id: id(6), title: 'tie, smaller id', startsAt: at(-500), endsAt: t })
    await announce({ appId, id: id(8), title: 'ended most recently', startsAt: at(-100), endsAt: at(-5) })
    await announce({ appId, id: id(1), title: 'still showing' })
    await announce({ appId, id: id(2), title: 'scheduled', startsAt: at(60) })

    const { status, body } = await list(viewer, appId, '&show=ended')
    expect(status).toBe(200)
    const rows = (body as AnnouncementsResponse).announcements
    expect(rows.map((a) => a.id)).toEqual([id(8), id(6), id(7), id(9)])
    // An ended announcement keeps its own end, and the admin token's rows say so.
    expect(rows[0]).toMatchObject({ createdByName: 'Admin token' })
    expect(rows.every((a) => a.endsAt !== null && a.endsAt <= new Date().toISOString())).toBe(true)
  })

  it('defaults to current, and refuses another show', async () => {
    const appId = freshApp()
    const viewer = await seedMember('viewer')
    await announce({ appId, id: id(1) })
    await announce({ appId, id: id(2), endsAt: at(-1), startsAt: at(-10) })
    expect(((await list(viewer, appId)).body as AnnouncementsResponse).announcements.map((a) => a.id)).toEqual([id(1)])
    expect((await list(viewer, appId, '&show=all')).status).toBe(400)
    expect((await list(viewer, appId, '&show=')).status).toBe(400)
  })

  it('needs an appId, and limit from 1 to 100', async () => {
    const viewer = await seedMember('viewer')
    expect((await request(viewer, 'GET', '/v1/dash/announcements')).status).toBe(400)
    for (const limit of ['0', '101', 'x', '1.5']) {
      expect((await list(viewer, freshApp(), `&limit=${limit}`)).status, limit).toBe(400)
    }
    expect((await list(viewer, freshApp(), '&limit=100')).status).toBe(200)
  })

  it('refuses a cursor it did not give', async () => {
    const appId = freshApp()
    const viewer = await seedMember('viewer')
    const encode = (value: unknown) =>
      btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    for (const before of [
      'not-base64!',
      'abc',
      encode('text'),
      encode([1, 2]),
      encode(['2026-12-01T00:00:00.000Z']),
      encode(['yesterday', 'x']),
      encode(['2026-12-01T00:00:00.000Z', 'x'.repeat(65)]),
    ]) {
      expect((await list(viewer, appId, `&before=${before}`)).status, before).toBe(400)
    }
  })

  it('pages current announcements without a gap or a repeat, across equal start times', async () => {
    const appId = freshApp()
    const viewer = await seedMember('viewer')
    const same = at(-30)
    const older = at(-90)
    const wanted: string[] = []
    // Seven that share a start time, then others before and after it.
    await announce({ appId, id: id(20), startsAt: at(-5) })
    for (let n = 1; n <= 7; n++) await announce({ appId, id: id(n), startsAt: same })
    await announce({ appId, id: id(30), startsAt: older })
    await announce({ appId, id: id(31), startsAt: older })
    await announce({ appId, id: id(40), startsAt: at(-300) })
    wanted.push(id(20), ...[1, 2, 3, 4, 5, 6, 7].map(id), id(30), id(31), id(40))

    for (const limit of [1, 2, 3, 4, 10, 100]) {
      const { ids } = await pages(viewer, appId, '', limit)
      expect(ids, `limit ${limit}`).toEqual(wanted)
    }
    // The last page says so: a full page that ends the list has no next.
    const exact = await list(viewer, appId, `&limit=${wanted.length}`)
    expect((exact.body as AnnouncementsResponse).next).toBeNull()
    const short = await list(viewer, appId, `&limit=${wanted.length - 1}`)
    expect((short.body as AnnouncementsResponse).next).toEqual(expect.any(String))
  })

  it('pages ended announcements without a gap or a repeat, across equal end times', async () => {
    const appId = freshApp()
    const viewer = await seedMember('viewer')
    const same = at(-30)
    await announce({ appId, id: id(20), startsAt: at(-400), endsAt: at(-5) })
    for (let n = 1; n <= 6; n++) await announce({ appId, id: id(n), startsAt: at(-300 - n), endsAt: same })
    await announce({ appId, id: id(40), startsAt: at(-500), endsAt: at(-200) })
    const wanted = [id(20), ...[1, 2, 3, 4, 5, 6].map(id), id(40)]
    for (const limit of [1, 2, 3, 5, 50]) {
      const { ids } = await pages(viewer, appId, '&show=ended', limit)
      expect(ids, `limit ${limit}`).toEqual(wanted)
    }
  })

  it('answers a page that ends exactly on a group of equal times with no gap at the boundary', async () => {
    const appId = freshApp()
    const viewer = await seedMember('viewer')
    const same = at(-30)
    for (let n = 1; n <= 4; n++) await announce({ appId, id: id(n), startsAt: same })
    const first = (await list(viewer, appId, '&limit=2')).body as AnnouncementsResponse
    expect(first.announcements.map((a) => a.id)).toEqual([id(1), id(2)])
    const second = (await list(viewer, appId, `&limit=2&before=${first.next}`)).body as AnnouncementsResponse
    expect(second.announcements.map((a) => a.id)).toEqual([id(3), id(4)])
    expect(second.next).toBeNull()
  })
})

describe('GET /v1/dash/announcements/:id', () => {
  it('returns one announcement, ended or not, with its author', async () => {
    const appId = freshApp()
    const sam = await seedMember('releaser', { name: 'Sam' })
    const viewer = await seedMember('viewer')
    const open = await announce({
      appId,
      id: id(1),
      url: 'https://example.com/x',
      platform: 'ios',
      channel: 'beta',
      minBinary: '2.3.0/41',
      createdBy: `user:${sam.userId}`,
    })
    const over = await announce({ appId, id: id(2), startsAt: at(-90), endsAt: at(-10) })
    const one = await request(viewer, 'GET', `/v1/dash/announcements/${open}`)
    expect(one.status).toBe(200)
    expect((one.body as { announcement: DashAnnouncement }).announcement).toEqual({
      id: open,
      appId,
      platform: 'ios',
      channel: 'beta',
      minBinaryVersion: '2.3.0/41',
      title: expect.any(String),
      body: 'Something to know.',
      url: 'https://example.com/x',
      startsAt: expect.any(String),
      endsAt: null,
      createdBy: `user:${sam.userId}`,
      createdByName: 'Sam',
      createdAt: expect.any(String),
    })
    const ended = await request(viewer, 'GET', `/v1/dash/announcements/${over}`)
    expect(ended.status).toBe(200)
    expect(ended.body.announcement.endsAt).not.toBeNull()
  })

  it('is 404 for an id that is not there, and needs a sign-in', async () => {
    const viewer = await seedMember('viewer')
    expect((await request(viewer, 'GET', `/v1/dash/announcements/${crypto.randomUUID()}`)).status).toBe(404)
    expect((await consoleCall(`/v1/dash/announcements/${crypto.randomUUID()}`)).status).toBe(401)
    expect((await consoleCall(`/v1/dash/announcements?appId=${freshApp()}`)).status).toBe(401)
  })
})

describe('POST /v1/dash/announcements', () => {
  const valid = (appId: string, extra: Record<string, unknown> = {}) => ({
    appId,
    title: 'Maintenance tonight',
    body: 'The app is read-only from 01:00 to 02:00 UTC.',
    ...extra,
  })

  it('publishes for a releaser: a UUID made by the server, showing now, with no end, and an audit row', async () => {
    const appId = freshApp()
    const sam = await seedMember('releaser', { name: 'Sam' })
    const before = Date.now()
    const { status, body } = await publish(sam, valid(appId))
    expect(status).toBe(200)
    const made = (body as { announcement: DashAnnouncement }).announcement
    expect(made.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(made).toMatchObject({
      appId,
      platform: null,
      channel: null,
      minBinaryVersion: null,
      title: 'Maintenance tonight',
      url: null,
      endsAt: null,
      createdBy: `user:${sam.userId}`,
      createdByName: 'Sam',
    })
    expect(Date.parse(made.startsAt)).toBeGreaterThanOrEqual(before - 1000)
    expect(Date.parse(made.startsAt)).toBeLessThanOrEqual(Date.now())
    const row = await env.DB.prepare('SELECT * FROM announcements WHERE id = ?')
      .bind(made.id)
      .first<Record<string, unknown>>()
    expect(row).toMatchObject({ app_id: appId, ends_at: OPEN_ENDED, created_by: `user:${sam.userId}` })
    expect(await auditFor('announcement.created', made.id)).toEqual([
      {
        actor: `user:${sam.userId}`,
        action: 'announcement.created',
        target: made.id,
        detail: { appId, title: 'Maintenance tonight' },
      },
    ])
  })

  it('takes every option, and stores times in UTC', async () => {
    const appId = freshApp()
    const releaser = await seedMember('owner')
    const starts = new Date(Date.now() + 2 * 3_600_000)
    const ends = new Date(Date.now() + 5 * 3_600_000)
    const zoned = (date: Date) => date.toISOString().replace('Z', '+00:00')
    const { status, body } = await publish(releaser, {
      ...valid(appId),
      url: 'https://example.com/status?x=1',
      platform: 'android',
      channel: 'beta',
      minBinaryVersion: '2.3.0/41',
      startsAt: zoned(starts),
      endsAt: ends.toISOString().replace(/\.\d+Z$/, 'Z'),
    })
    expect(status).toBe(200)
    expect(body.announcement).toMatchObject({
      url: 'https://example.com/status?x=1',
      platform: 'android',
      channel: 'beta',
      minBinaryVersion: '2.3.0/41',
      startsAt: starts.toISOString(),
      endsAt: new Date(Math.floor(ends.getTime() / 1000) * 1000).toISOString(),
    })
    // An offset is converted: 09:00 in +01:00 is 08:00 UTC.
    const offset = await publish(
      releaser,
      valid(appId, { startsAt: `${new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)}T09:00:00+01:00` }),
    )
    expect(offset.body.announcement.startsAt).toMatch(/T08:00:00\.000Z$/)
    // Null and absent mean the same.
    const nulls = await publish(
      releaser,
      valid(appId, { url: null, platform: null, channel: null, minBinaryVersion: null, startsAt: null, endsAt: null }),
    )
    expect(nulls.status).toBe(200)
    expect(nulls.body.announcement).toMatchObject({ url: null, platform: null, endsAt: null })
  })

  it('accepts the limits exactly: an 80-character title, a 500-character body and a 500-character link', async () => {
    const appId = freshApp()
    const releaser = await seedMember('releaser')
    const url = `https://example.com/${'a'.repeat(500 - 'https://example.com/'.length)}`
    expect(url).toHaveLength(500)
    const { status } = await publish(releaser, valid(appId, { title: 't'.repeat(80), body: 'b'.repeat(500), url }))
    expect(status).toBe(200)
  })

  const refused: [string, (appId: string) => unknown][] = [
    ['no appId', () => ({ title: 't', body: 'b' })],
    ['an appId that is not an app id', () => ({ appId: 'My App', title: 't', body: 'b' })],
    ['no title', (appId) => ({ appId, body: 'b' })],
    ['a blank title', (appId) => ({ appId, title: '   ', body: 'b' })],
    ['an 81-character title', (appId) => ({ appId, title: 't'.repeat(81), body: 'b' })],
    ['a title that is not text', (appId) => ({ appId, title: 5, body: 'b' })],
    ['no body', (appId) => ({ appId, title: 't' })],
    ['a 501-character body', (appId) => ({ appId, title: 't', body: 'b'.repeat(501) })],
    ['an http link', (appId) => ({ appId, title: 't', body: 'b', url: 'http://example.com' })],
    ['a javascript link', (appId) => ({ appId, title: 't', body: 'b', url: 'javascript:alert(1)' })],
    ['a link that is not a URL', (appId) => ({ appId, title: 't', body: 'b', url: 'example.com' })],
    ['an empty link', (appId) => ({ appId, title: 't', body: 'b', url: '' })],
    [
      'a 501-character link',
      (appId) => ({ appId, title: 't', body: 'b', url: `https://example.com/${'a'.repeat(481)}` }),
    ],
    ['another platform', (appId) => ({ appId, title: 't', body: 'b', platform: 'windows' })],
    ['a channel that is not a channel name', (appId) => ({ appId, title: 't', body: 'b', channel: 'Beta Testers' })],
    ['a minimum binary with letters', (appId) => ({ appId, title: 't', body: 'b', minBinaryVersion: '2.x' })],
    ['a minimum binary with an empty build', (appId) => ({ appId, title: 't', body: 'b', minBinaryVersion: '2.3.0/' })],
    [
      'a minimum binary of 65 characters',
      (appId) => ({ appId, title: 't', body: 'b', minBinaryVersion: `1.${'0'.repeat(63)}` }),
    ],
    ['a start that is not a time', (appId) => ({ appId, title: 't', body: 'b', startsAt: 'tomorrow' })],
    ['a start with no zone', (appId) => ({ appId, title: 't', body: 'b', startsAt: '2030-01-01T00:00:00' })],
    ['an end that is not a time', (appId) => ({ appId, title: 't', body: 'b', endsAt: 12345 })],
    [
      'an end in the past',
      (appId) => ({ appId, title: 't', body: 'b', startsAt: '2020-01-01T00:00:00Z', endsAt: '2020-02-01T00:00:00Z' }),
    ],
    [
      'an end before the start',
      (appId) => ({ appId, title: 't', body: 'b', startsAt: '2031-01-02T00:00:00Z', endsAt: '2031-01-01T00:00:00Z' }),
    ],
    [
      'an end equal to the start',
      (appId) => ({ appId, title: 't', body: 'b', startsAt: '2031-01-01T00:00:00Z', endsAt: '2031-01-01T00:00:00Z' }),
    ],
    ['a body that is not an object', () => ['x']],
  ]
  for (const [name, make] of refused) {
    it(`refuses ${name} with 400 and writes nothing`, async () => {
      const appId = freshApp()
      const releaser = await seedMember('releaser')
      const { status, body } = await publish(releaser, make(appId))
      expect(status).toBe(400)
      expect(body.error).toBe('invalid_request')
      const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM announcements WHERE app_id = ?')
        .bind(appId)
        .first<{ n: number }>()
      expect(row?.n).toBe(0)
    })
  }

  it('is refused for a viewer and signed out, and a refused request writes nothing', async () => {
    const appId = freshApp()
    const viewer = await seedMember('viewer')
    expect((await publish(viewer, valid(appId))).status).toBe(403)
    expect((await browserCall('/v1/dash/announcements', { body: valid(appId) })).status).toBe(401)
    expect(((await list('admin', appId)).body as AnnouncementsResponse).announcements).toEqual([])
  })

  it('needs a JSON body', async () => {
    const releaser = await seedMember('releaser')
    const response = await browserCall('/v1/dash/announcements', {
      cookie: releaser.cookie,
      headers: { 'content-type': 'text/plain' },
      body: 'x',
    })
    expect(response.status).toBe(415)
  })

  it('is open to the admin token and a releaser service token, and not to a viewer service token', async () => {
    const appId = freshApp()
    const admin = await publish('admin', valid(appId))
    expect(admin.status).toBe(200)
    expect(admin.body.announcement).toMatchObject({ createdBy: 'admin-token', createdByName: 'Admin token' })
    const releaser = await seedToken('svc', 'releaser')
    const svc = await publish(releaser, valid(appId))
    expect(svc.status).toBe(200)
    expect(svc.body.announcement).toMatchObject({
      createdBy: `svc:${releaser.id}`,
      createdByName: null,
    })
    expect((await publish(await seedToken('svc', 'viewer'), valid(appId))).status).toBe(403)
    // A personal token acts as its member, with the member's role and name.
    const owner = await seedToken('pat', 'owner')
    const personal = await publish(owner, valid(appId))
    expect(personal.status).toBe(200)
    expect(personal.body.announcement.createdBy).toBe(`user:${owner.userId}`)
    expect(personal.body.announcement.createdByName).toEqual(expect.stringMatching(/^Member /))
    expect((await publish(await seedToken('pat', 'viewer'), valid(appId))).status).toBe(403)
    expect(await auditFor('announcement.created', admin.body.announcement.id)).toMatchObject([{ actor: 'admin-token' }])
    expect(await auditFor('announcement.created', svc.body.announcement.id)).toMatchObject([
      { actor: `svc:${releaser.id}` },
    ])
  })

  it('reaches the devices: a launch carries what was published, and stops after it is ended', async () => {
    const appId = freshApp()
    const releaser = await seedMember('releaser')
    const made = await publish(
      releaser,
      valid(appId, { url: 'https://example.com/status', platform: 'ios', minBinaryVersion: '1.0.0' }),
    )
    const sent = async (device: Parameters<typeof launch>[1] = {}, platform: 'ios' | 'android' = 'ios') =>
      ((await launch({ appId, platform }, device)).body.announcements ?? []) as Announcement[]
    expect(await sent()).toEqual([
      {
        id: made.body.announcement.id,
        title: 'Maintenance tonight',
        body: expect.any(String),
        url: 'https://example.com/status',
      },
    ])
    expect(await sent({}, 'android')).toEqual([])
    expect(await sent({ binaryVersion: '0.9.0' })).toEqual([])
    expect((await request(releaser, 'POST', `/v1/dash/announcements/${made.body.announcement.id}/end`)).status).toBe(
      200,
    )
    expect(await sent()).toEqual([])
  })

  it('shows a scheduled announcement in the console as current, and not to a device yet', async () => {
    const appId = freshApp()
    const releaser = await seedMember('releaser')
    const made = await publish(releaser, valid(appId, { startsAt: at(60), endsAt: at(120) }))
    expect(made.status).toBe(200)
    expect(((await list(releaser, appId)).body as AnnouncementsResponse).announcements.map((a) => a.id)).toEqual([
      made.body.announcement.id,
    ])
    expect(((await launch({ appId })).body as { announcements?: unknown }).announcements).toBeUndefined()
  })
})

describe('POST /v1/dash/announcements/:id/end', () => {
  const end = (who: Who, announcementId: string) => request(who, 'POST', `/v1/dash/announcements/${announcementId}/end`)

  it('sets the end to now, moves it from current to ended, and writes one audit row', async () => {
    const appId = freshApp()
    const releaser = await seedMember('releaser', { name: 'Rae' })
    const showing = await announce({ appId, title: 'Bye', createdBy: 'admin-token' })
    const before = Date.now()
    const { status, body } = await end(releaser, showing)
    expect(status).toBe(200)
    expect(body.announcement.id).toBe(showing)
    expect(Date.parse(body.announcement.endsAt)).toBeGreaterThanOrEqual(before - 1000)
    expect(Date.parse(body.announcement.endsAt)).toBeLessThanOrEqual(Date.now())
    expect(body.announcement.createdByName).toBe('Admin token')
    expect(((await list(releaser, appId)).body as AnnouncementsResponse).announcements).toEqual([])
    expect(
      ((await list(releaser, appId, '&show=ended')).body as AnnouncementsResponse).announcements.map((a) => a.id),
    ).toEqual([showing])
    expect(await auditFor('announcement.ended', showing)).toEqual([
      {
        actor: `user:${releaser.userId}`,
        action: 'announcement.ended',
        target: showing,
        detail: { appId, title: 'Bye' },
      },
    ])
  })

  it('ends a scheduled announcement before it starts', async () => {
    const appId = freshApp()
    const releaser = await seedMember('releaser')
    const scheduled = await announce({ appId, startsAt: at(60), endsAt: at(120) })
    expect((await end(releaser, scheduled)).status).toBe(200)
    expect(((await list(releaser, appId)).body as AnnouncementsResponse).announcements).toEqual([])
    expect(((await list(releaser, appId, '&show=ended')).body as AnnouncementsResponse).announcements).toHaveLength(1)
  })

  it('is 409 for one that has ended, 404 for one that is not there, and writes no second row', async () => {
    const appId = freshApp()
    const releaser = await seedMember('releaser')
    const over = await announce({ appId, startsAt: at(-90), endsAt: at(-10) })
    const again = await end(releaser, over)
    expect(again.status).toBe(409)
    expect(again.body.error).toBe('conflict')
    expect(await auditFor('announcement.ended', over)).toEqual([])
    expect((await end(releaser, crypto.randomUUID())).status).toBe(404)

    const showing = await announce({ appId })
    expect((await end(releaser, showing)).status).toBe(200)
    expect((await end(releaser, showing)).status).toBe(409)
    expect(await auditFor('announcement.ended', showing)).toHaveLength(1)
    const endedAt = (
      await env.DB.prepare('SELECT ends_at FROM announcements WHERE id = ?').bind(showing).first<{ ends_at: string }>()
    )?.ends_at
    expect((await end(releaser, showing)).status).toBe(409)
    expect(
      (
        await env.DB.prepare('SELECT ends_at FROM announcements WHERE id = ?')
          .bind(showing)
          .first<{ ends_at: string }>()
      )?.ends_at,
    ).toBe(endedAt)
  })

  it('logs one row when two requests end it together', async () => {
    const appId = freshApp()
    const releaser = await seedMember('releaser')
    const showing = await announce({ appId })
    const results = await Promise.all([end(releaser, showing), end(releaser, showing), end('admin', showing)])
    const statuses = results.map((r) => r.status).sort()
    expect(statuses.filter((s) => s === 200)).toHaveLength(1)
    expect(statuses.filter((s) => s === 409)).toHaveLength(2)
    expect(await auditFor('announcement.ended', showing)).toHaveLength(1)
  })

  it('is refused for a viewer and signed out, and changes nothing', async () => {
    const appId = freshApp()
    const showing = await announce({ appId })
    expect((await end(await seedMember('viewer'), showing)).status).toBe(403)
    expect((await end(await seedToken('svc', 'viewer'), showing)).status).toBe(403)
    expect((await browserCall(`/v1/dash/announcements/${showing}/end`)).status).toBe(401)
    expect(await auditFor('announcement.ended', showing)).toEqual([])
    expect(((await list('admin', appId)).body as AnnouncementsResponse).announcements.map((a) => a.id)).toEqual([
      showing,
    ])
  })

  it('is open to the admin token and a releaser service token', async () => {
    const appId = freshApp()
    const a = await announce({ appId })
    const b = await announce({ appId })
    expect((await end('admin', a)).status).toBe(200)
    const svc = await seedToken('svc', 'releaser')
    expect((await end(svc, b)).status).toBe(200)
    expect(await auditFor('announcement.ended', a)).toMatchObject([{ actor: 'admin-token' }])
    expect(await auditFor('announcement.ended', b)).toMatchObject([{ actor: `svc:${svc.id}` }])
  })

  it('shows in the audit log under the announcement id, newest first', async () => {
    const appId = freshApp()
    const releaser = await seedMember('releaser')
    const made = await publish(releaser, { appId, title: 'Hello', body: 'World' })
    const announcementId = made.body.announcement.id
    await end(releaser, announcementId)
    const audit = await request(releaser, 'GET', `/v1/dash/audit?target=${announcementId}`)
    expect(audit.body.entries.map((e: { action: string }) => e.action)).toEqual([
      'announcement.ended',
      'announcement.created',
    ])
  })
})
