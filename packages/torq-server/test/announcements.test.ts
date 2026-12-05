import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import type { Announcement } from 'torq-protocol'
import { ANNOUNCEMENTS_SQL, binaryAtLeast, queryAnnouncements } from '../src/announcements'
import worker from '../src/index'
import { at, announce } from './announcement-helpers'
import { freshApp, launch, launchBody, publish, uuidv4 } from './helpers'

/** The announcements a launch from this device carried. */
async function sent(appId: string, device: Parameters<typeof launch>[1] & { channel?: string } = {}) {
  const { channel, platform, ...overrides } = device as { channel?: string; platform?: 'ios' | 'android' }
  const result = await launch({ appId, ...(channel ? { channel } : {}), ...(platform ? { platform } : {}) }, overrides)
  expect(result.status).toBe(200)
  return (result.body.announcements ?? []) as Announcement[]
}

const titles = (list: Announcement[]) => list.map((a) => a.title)

describe('comparing binary versions', () => {
  // [binary, minimum, binary is not older]
  const cases: [string, string, boolean][] = [
    ['2.3.0/41', '2.3.0/41', true],
    ['2.3.0/42', '2.3.0/41', true],
    ['2.3.0/40', '2.3.0/41', false],
    ['2.3.1/1', '2.3.0/99', true],
    ['2.2.9/999', '2.3.0/1', false],
    // Number by number, not text.
    ['2.10.0', '2.9.0', true],
    ['2.9.0', '2.10.0', false],
    ['10.0.0', '9.9.9', true],
    // A missing part is 0.
    ['2.3', '2.3.0', true],
    ['2.3.0', '2.3', true],
    ['2.3', '2.3.1', false],
    ['2.3.0.1', '2.3', true],
    ['2', '2.0.0/5', true],
    // A minimum without a build compares the version only.
    ['2.3.0/1', '2.3.0', true],
    ['2.2.9/999', '2.3.0', false],
    ['2.4.0/1', '2.3.0', true],
    // Builds are compared only when both have one.
    ['2.3.0', '2.3.0/41', true],
    // Leading zeros, and numbers past what a double holds.
    ['02.3.0', '2.3.0', true],
    ['2.3.0/041', '2.3.0/41', true],
    ['99999999999999999999.0', '99999999999999999998.0', true],
    ['99999999999999999998.0', '99999999999999999999.0', false],
    ['1.0/12345678901234567890', '1.0/12345678901234567891', false],
  ]
  for (const [binary, min, want] of cases) {
    it(`${binary} against ${min}: ${want ? 'matches' : 'does not'}`, () => {
      expect(binaryAtLeast(binary, min)).toBe(want)
    })
  }

  it('never matches anything that is not digits and dots, on either side', () => {
    for (const bad of [
      '',
      'beta',
      '2.3.x',
      '2..3',
      '.2',
      '2.',
      '2.3.0/',
      '2.3.0/x',
      '1/2/3',
      ' 2.3.0',
      '2.3.0 ',
      '2,3',
      '2.3.0-rc1',
      'v2.3.0',
    ]) {
      expect(binaryAtLeast(bad, '1.0.0'), `binary ${JSON.stringify(bad)}`).toBe(false)
      expect(binaryAtLeast('9.9.9', bad), `minimum ${JSON.stringify(bad)}`).toBe(false)
    }
  })
})

describe('matching an announcement to a launch', () => {
  it('sends the fields of the design, and leaves out a missing link and an open end', async () => {
    const appId = freshApp()
    const ends = at(60)
    const id = await announce({
      appId,
      title: 'Maintenance tonight',
      body: 'Back at 02:00.',
      url: 'https://example.com/status',
      endsAt: ends,
    })
    const open = await announce({ appId, title: 'Hello', body: 'Welcome.', startsAt: at(-120) })
    expect(await sent(appId)).toEqual([
      { id, title: 'Maintenance tonight', body: 'Back at 02:00.', url: 'https://example.com/status', endsAt: ends },
      { id: open, title: 'Hello', body: 'Welcome.' },
    ])
  })

  it('leaves the field out when nothing matches', async () => {
    const appId = freshApp()
    const result = await launch({ appId })
    expect(result.status).toBe(200)
    expect('announcements' in result.body).toBe(false)
    await announce({ appId: freshApp() })
    expect('announcements' in (await launch({ appId })).body).toBe(false)
  })

  it('answers the update check as before, with the announcements beside it', async () => {
    const appId = freshApp()
    await announce({ appId, title: 'News' })
    const { id } = await publish({ appId })
    const { body } = await launch({ appId })
    expect(body).toMatchObject({ action: 'update', eventsAccepted: true })
    expect((body as { manifest: string }).manifest).toContain(id)
    expect(titles(body.announcements as Announcement[])).toEqual(['News'])
  })

  it('matches on platform: a null platform reaches both, a named one only its own', async () => {
    const appId = freshApp()
    await announce({ appId, title: 'both' })
    await announce({ appId, title: 'ios only', platform: 'ios', startsAt: at(-50) })
    await announce({ appId, title: 'android only', platform: 'android', startsAt: at(-40) })
    expect(titles(await sent(appId, { platform: 'ios' }))).toEqual(['ios only', 'both'])
    expect(titles(await sent(appId, { platform: 'android' }))).toEqual(['android only', 'both'])
  })

  it('matches on channel: a null channel reaches all, a named one only its own', async () => {
    const appId = freshApp()
    await announce({ appId, title: 'all channels' })
    await announce({ appId, title: 'beta only', channel: 'beta', startsAt: at(-50) })
    expect(titles(await sent(appId, { channel: 'beta' }))).toEqual(['beta only', 'all channels'])
    expect(titles(await sent(appId, { channel: 'production' }))).toEqual(['all channels'])
  })

  it('matches on the binary: a null minimum reaches every binary, a named one binaries not older than it', async () => {
    const appId = freshApp()
    await announce({ appId, title: 'everyone' })
    await announce({ appId, title: 'from 2.3.0/41', minBinary: '2.3.0/41', startsAt: at(-50) })
    await announce({ appId, title: 'from 2.4', minBinary: '2.4', startsAt: at(-40) })
    const at_ = async (binaryVersion: string) => titles(await sent(appId, { binaryVersion }))
    expect(await at_('2.2.0/90')).toEqual(['everyone'])
    expect(await at_('2.3.0/40')).toEqual(['everyone'])
    expect(await at_('2.3.0/41')).toEqual(['from 2.3.0/41', 'everyone'])
    expect(await at_('2.3.9')).toEqual(['from 2.3.0/41', 'everyone'])
    expect(await at_('2.4.0/1')).toEqual(['from 2.4', 'from 2.3.0/41', 'everyone'])
    // A binary version that is not digits and dots reaches only the announcements with no minimum.
    expect(await at_('2.4.0-beta')).toEqual(['everyone'])
  })

  it('never matches a minimum that is not digits and dots', async () => {
    const appId = freshApp()
    await announce({ appId, title: 'broken minimum', minBinary: 'two' })
    expect(await sent(appId, { binaryVersion: '9.9.9/9' })).toEqual([])
  })

  it('matches on the time window: not yet started and already ended are never sent', async () => {
    const appId = freshApp()
    await announce({ appId, title: 'showing', startsAt: at(-10), endsAt: at(10) })
    await announce({ appId, title: 'scheduled', startsAt: at(5), endsAt: at(30) })
    await announce({ appId, title: 'ended a minute ago', startsAt: at(-30), endsAt: at(-1) })
    await announce({ appId, title: 'ended just now', startsAt: at(-30), endsAt: new Date().toISOString() })
    expect(titles(await sent(appId))).toEqual(['showing'])
  })

  it('sends a scheduled announcement once its start passes, and stops at its end', async () => {
    const appId = freshApp()
    await announce({ appId, title: 'soon', startsAt: new Date(Date.now() + 1500).toISOString(), endsAt: at(10) })
    expect(await sent(appId)).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 1700))
    expect(titles(await sent(appId))).toEqual(['soon'])
  })

  it('sends at most 3: the newest that match, in order', async () => {
    const appId = freshApp()
    for (let i = 1; i <= 5; i++) await announce({ appId, title: `n${i}`, startsAt: at(-100 + i) })
    expect(titles(await sent(appId))).toEqual(['n5', 'n4', 'n3'])
  })

  it('counts only matches towards the 3, and finds them among the 10 newest', async () => {
    const appId = freshApp()
    // Seven newer ones that do not reach an iOS device, then four that do.
    for (let i = 1; i <= 7; i++)
      await announce({ appId, title: `android ${i}`, platform: 'android', startsAt: at(-10 - i) })
    for (let i = 1; i <= 4; i++) await announce({ appId, title: `ios ${i}`, platform: 'ios', startsAt: at(-100 - i) })
    expect(titles(await sent(appId, { platform: 'ios' }))).toEqual(['ios 1', 'ios 2', 'ios 3'])
    expect(titles(await sent(appId, { platform: 'android' }))).toEqual(['android 1', 'android 2', 'android 3'])
  })

  it('looks at the 10 newest that have started, so a match behind ten others is not sent', async () => {
    const appId = freshApp()
    for (let i = 1; i <= 10; i++)
      await announce({ appId, title: `android ${i}`, platform: 'android', startsAt: at(-10 - i) })
    await announce({ appId, title: 'ios', platform: 'ios', startsAt: at(-500) })
    expect(await sent(appId, { platform: 'ios' })).toEqual([])
    expect(titles(await sent(appId, { platform: 'android' }))).toEqual(['android 1', 'android 2', 'android 3'])
  })

  it('orders announcements that start together by id', async () => {
    const appId = freshApp()
    const start = at(-5)
    for (const id of [
      '00000000-0000-4000-8000-00000000000c',
      '00000000-0000-4000-8000-00000000000a',
      '00000000-0000-4000-8000-00000000000b',
    ]) {
      await announce({ appId, id, title: id.slice(-1), startsAt: start })
    }
    expect(titles(await sent(appId))).toEqual(['a', 'b', 'c'])
  })
})

describe('the launch read', () => {
  it('reads current announcements only: 100 ended ones add nothing', async () => {
    const quiet = freshApp()
    const busy = freshApp()
    for (const appId of [quiet, busy]) {
      await announce({ appId, title: 'one', startsAt: at(-20) })
      await announce({ appId, title: 'two', startsAt: at(-10) })
    }
    for (let i = 0; i < 100; i++)
      await announce({ appId: busy, title: `old ${i}`, startsAt: at(-5000 - i), endsAt: at(-60 - i) })
    const without = await queryAnnouncements(env as never, quiet, new Date())
    const withEnded = await queryAnnouncements(env as never, busy, new Date())
    expect(withEnded.results.map((r) => r.title)).toEqual(['two', 'one'])
    // The scan reads one index entry past the app's range to see it has ended, and what sits there depends on the random
    // app ids, so the two can differ by one. 100 ended announcements would add 100 or more.
    expect(withEnded.meta.rows_read).toBeLessThanOrEqual(without.meta.rows_read + 1)
    // An index entry and a row for each of the two, and nothing else.
    expect(withEnded.meta.rows_read).toBeLessThanOrEqual(6)
    // An app with only ended announcements reads next to nothing.
    const onlyEnded = freshApp()
    for (let i = 0; i < 100; i++) await announce({ appId: onlyEnded, startsAt: at(-5000 - i), endsAt: at(-60 - i) })
    const none = await queryAnnouncements(env as never, onlyEnded, new Date())
    expect(none.results).toEqual([])
    expect(none.meta.rows_read).toBeLessThanOrEqual(2)
  })

  it('returns at most 10 rows, however many are current', async () => {
    const appId = freshApp()
    for (let i = 0; i < 30; i++) await announce({ appId, startsAt: at(-100 + i) })
    const result = await queryAnnouncements(env as never, appId, new Date())
    expect(result.results).toHaveLength(10)
  })

  it('answers from announcements_live, which holds the app and the end', async () => {
    const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${ANNOUNCEMENTS_SQL}`)
      .bind('app', 'x', 'x')
      .all<{ detail: string }>()
    const details = plan.results.map((r) => r.detail)
    expect(
      details.some((d) => /SEARCH announcements USING INDEX announcements_live \(app_id=\? AND ends_at>\?\)/.test(d)),
    ).toBe(true)
    expect(details.some((d) => /SCAN announcements/.test(d))).toBe(false)
  })
})

describe('a failing announcements read', () => {
  /** The device Worker with a database that fails the announcements read in the way `fail` says. */
  function brokenWorker(fail: 'prepare' | 'all') {
    const db = new Proxy(env.DB, {
      get(target, property) {
        if (property === 'prepare') {
          return (sql: string) => {
            if (!sql.includes('FROM announcements')) return target.prepare(sql)
            if (fail === 'prepare') throw new Error('prepare failed')
            return { bind: () => ({ all: () => Promise.reject(new Error('read failed')) }) }
          }
        }
        const value = Reflect.get(target, property)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    return (body: unknown) =>
      worker.fetch(
        new Request('https://torq.test/v1/launch', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        { ...env, DB: db } as never,
      )
  }

  for (const fail of ['prepare', 'all'] as const) {
    it(`still answers the launch with the update, and no announcements (the read's ${fail} fails)`, async () => {
      const appId = freshApp()
      await announce({ appId, title: 'never seen' })
      const { id } = await publish({ appId })
      const response = await brokenWorker(fail)(launchBody({ appId }))
      expect(response.status).toBe(200)
      const body = (await response.json()) as Record<string, unknown>
      expect(body).toMatchObject({ action: 'update', eventsAccepted: true })
      expect((body.manifest as string).includes(id)).toBe(true)
      expect('announcements' in body).toBe(false)
    })
  }

  it('still records the launch events', async () => {
    const appId = freshApp()
    const { id } = await publish({ appId })
    const response = await brokenWorker('all')(
      launchBody(
        { appId },
        { events: [{ id: uuidv4(), type: 'downloaded', updateId: id, day: new Date().toISOString().slice(0, 10) }] },
      ),
    )
    expect(((await response.json()) as { eventsAccepted: boolean }).eventsAccepted).toBe(true)
  })
})
