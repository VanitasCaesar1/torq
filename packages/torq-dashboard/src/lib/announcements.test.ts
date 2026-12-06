import { describe, expect, test } from 'bun:test'
import type { DashAnnouncement } from 'torq-protocol'
import {
  checkField,
  duplicateOf,
  emptyDraft,
  formatMoment,
  fromLocalInput,
  newestFirst,
  parseShow,
  shownInOrder,
  problemsOf,
  requestOf,
  showQuery,
  showingCount,
  stateOf,
  toLocalInput,
  validateAnnouncementSearch,
  whereText,
} from './announcements'

const NOW = new Date('2026-12-05T12:00:00.000Z')

const make = (over: Partial<DashAnnouncement> = {}): DashAnnouncement => ({
  id: 'a1',
  appId: 'my-app',
  platform: null,
  channel: null,
  minBinaryVersion: null,
  title: 'Maintenance on Saturday',
  body: 'Torq is read-only from 02:00 to 03:00 UTC.',
  url: null,
  startsAt: '2026-12-05T10:00:00.000Z',
  endsAt: null,
  createdBy: 'user:u-sam',
  createdByName: 'Sam Rivera',
  createdAt: '2026-12-05T09:00:00.000Z',
  ...over,
})

describe('the list’s address', () => {
  test('Current is the default and is left out of the address', () => {
    expect(parseShow(undefined)).toBe('current')
    expect(parseShow('nonsense')).toBe('current')
    expect(validateAnnouncementSearch({ show: 'current' })).toEqual({})
    expect(validateAnnouncementSearch({ show: 'ended', appId: 'my-app' })).toEqual({ show: 'ended', appId: 'my-app' })
    expect(validateAnnouncementSearch({ appId: '' })).toEqual({})
    expect(showQuery({})).toBe('')
    expect(showQuery({ show: 'ended', appId: 'my-app' })).toBe('?show=ended&appId=my-app')
  })
})

describe('the state of an announcement', () => {
  test('is worked out from its times', () => {
    expect(stateOf(make(), NOW)).toBe('showing')
    expect(stateOf(make({ startsAt: '2026-12-06T10:00:00.000Z' }), NOW)).toBe('scheduled')
    expect(stateOf(make({ endsAt: '2026-12-05T11:00:00.000Z' }), NOW)).toBe('ended')
    expect(stateOf(make({ endsAt: '2026-12-05T12:00:00.000Z' }), NOW)).toBe('ended')
    expect(stateOf(make({ endsAt: '2026-12-06T12:00:00.000Z' }), NOW)).toBe('showing')
  })
})

describe('where an announcement shows', () => {
  test('names the platform and the channel, or says every one', () => {
    expect(whereText({ platform: 'ios', channel: 'production' })).toBe('ios/production')
    expect(whereText({ platform: 'ios', channel: null })).toBe('ios, every channel')
    expect(whereText({ platform: null, channel: 'production' })).toBe('every platform, production')
    expect(whereText({ platform: null, channel: null })).toBe('everywhere')
  })
})

describe('dates', () => {
  test('a local input value round-trips, and is read in the browser’s zone', () => {
    const date = new Date(2026, 11, 5, 14, 5)
    expect(toLocalInput(date)).toBe('2026-12-05T14:05')
    expect(fromLocalInput('2026-12-05T14:05')?.getTime()).toBe(date.getTime())
    expect(fromLocalInput('')).toBeNull()
    expect(fromLocalInput('not a date')).toBeNull()
  })
  test('a moment reads as day, month and time, with the year only when it is another year', () => {
    expect(formatMoment(new Date(2026, 11, 5, 14, 0), new Date(2026, 11, 6), 'en-GB')).toBe('5 Dec, 14:00')
    expect(formatMoment(new Date(2027, 0, 2, 9, 30), new Date(2026, 11, 6), 'en-GB')).toBe('2 Jan 2027, 09:30')
  })
})

describe('the form’s checks', () => {
  const draft = { ...emptyDraft('my-app', NOW), title: 'Hello', body: 'World' }

  test('a title and a body are 1 to 80 and 1 to 500 characters, and not only spaces', () => {
    expect(checkField('title', draft, NOW)).toBeNull()
    expect(checkField('title', { ...draft, title: '   ' }, NOW)).toBe('Enter a title.')
    expect(checkField('title', { ...draft, title: 'x'.repeat(81) }, NOW)).toBe('Enter a title.')
    expect(checkField('title', { ...draft, title: 'x'.repeat(80) }, NOW)).toBeNull()
    expect(checkField('body', { ...draft, body: '' }, NOW)).toBe('Enter the text to show.')
    expect(checkField('body', { ...draft, body: 'x'.repeat(501) }, NOW)).toBe('Enter the text to show.')
  })

  test('a link is optional, and an https link', () => {
    const bad = 'Use a link that starts with https://.'
    expect(checkField('url', draft, NOW)).toBeNull()
    expect(checkField('url', { ...draft, url: 'https://example.com/changelog' }, NOW)).toBeNull()
    expect(checkField('url', { ...draft, url: 'http://example.com' }, NOW)).toBe(bad)
    expect(checkField('url', { ...draft, url: 'example.com' }, NOW)).toBe(bad)
    expect(checkField('url', { ...draft, url: 'javascript:alert(1)' }, NOW)).toBe(bad)
    expect(checkField('url', { ...draft, url: `https://example.com/${'a'.repeat(500)}` }, NOW)).toBe(bad)
  })

  test('a minimum binary version is digits and dots, with an optional build', () => {
    const bad = 'Use digits and dots, such as 2.3.0 or 2.3.0/41.'
    for (const ok of ['', '2', '2.3.0', '2.3.0/41'])
      expect(checkField('minBinary', { ...draft, minBinary: ok }, NOW)).toBeNull()
    for (const no of ['v2.3', '2.3.', '2.3.0/', '2.3.0/x', 'two']) {
      expect(checkField('minBinary', { ...draft, minBinary: no }, NOW)).toBe(bad)
    }
  })

  test('an end is after the start, and in the future', () => {
    const start = '2026-12-06T09:00'
    const base = { ...draft, starts: start }
    expect(checkField('ends', { ...base, ends: '' }, NOW)).toBeNull()
    expect(checkField('ends', { ...base, ends: '2026-12-06T09:01' }, NOW)).toBeNull()
    expect(checkField('ends', { ...base, ends: start }, NOW)).toBe('Choose a time after the start.')
    expect(checkField('ends', { ...base, ends: '2026-12-06T08:00' }, NOW)).toBe('Choose a time after the start.')
    // A start in the past is fine, but an end must still be ahead of now.
    expect(checkField('ends', { ...draft, starts: '2020-01-01T00:00', ends: '2020-01-02T00:00' }, NOW)).toBe(
      'Choose a time in the future.',
    )
  })

  test('problemsOf lists only the fields that are wrong', () => {
    expect(problemsOf(draft, NOW)).toEqual({})
    expect(Object.keys(problemsOf({ ...draft, title: '', url: 'nope' }, NOW))).toEqual(['title', 'url'])
  })
})

describe('the request a draft makes', () => {
  test('leaves out empty optional fields and sends the times in UTC', () => {
    const draft = { ...emptyDraft('my-app', NOW), title: ' Hello ', body: 'World', starts: '', ends: '' }
    expect(requestOf(draft)).toEqual({ appId: 'my-app', title: 'Hello', body: 'World' })
    const full = {
      ...draft,
      url: ' https://example.com ',
      platform: 'ios' as const,
      channel: 'production',
      minBinary: '2.3.0/41',
      starts: toLocalInput(new Date('2026-12-05T14:00:00.000Z')),
      ends: toLocalInput(new Date('2026-12-06T14:00:00.000Z')),
    }
    expect(requestOf(full)).toEqual({
      appId: 'my-app',
      title: 'Hello',
      body: 'World',
      url: 'https://example.com',
      platform: 'ios',
      channel: 'production',
      minBinaryVersion: '2.3.0/41',
      startsAt: new Date(fromLocalInput(full.starts)!).toISOString(),
      endsAt: new Date(fromLocalInput(full.ends)!).toISOString(),
    })
  })

  test('a duplicate keeps the values, starts now and has no end', () => {
    const a = make({
      platform: 'ios',
      channel: 'production',
      minBinaryVersion: '2.3.0',
      url: 'https://example.com',
      endsAt: '2026-12-06T12:00:00.000Z',
    })
    const copyOf = duplicateOf(a, NOW)
    expect(copyOf).toMatchObject({
      appId: 'my-app',
      title: a.title,
      body: a.body,
      url: 'https://example.com',
      platform: 'ios',
      channel: 'production',
      minBinary: '2.3.0',
      starts: toLocalInput(NOW),
      ends: '',
    })
  })
})

describe('the limit row', () => {
  const at = { appId: 'my-app', platform: 'ios' as const, channel: 'production' }
  const showing = (n: number, over: Partial<DashAnnouncement> = {}) =>
    Array.from({ length: n }, (_, i) => make({ id: `a${i}`, ...over }))

  test('counts the announcements showing now that reach the same devices', () => {
    expect(showingCount(showing(3), at, NOW)).toBe(3)
    // An announcement for every platform or channel reaches them too.
    expect(showingCount(showing(2, { platform: 'ios' }), at, NOW)).toBe(2)
    expect(showingCount(showing(1, { channel: 'production' }), at, NOW)).toBe(1)
  })

  test('leaves out other targets, other projects, scheduled and ended ones', () => {
    expect(showingCount(showing(3, { platform: 'android' }), at, NOW)).toBe(0)
    expect(showingCount(showing(3, { channel: 'staging' }), at, NOW)).toBe(0)
    expect(showingCount(showing(3, { appId: 'other-app' }), at, NOW)).toBe(0)
    expect(showingCount(showing(3, { startsAt: '2026-12-06T00:00:00.000Z' }), at, NOW)).toBe(0)
    expect(showingCount(showing(3, { endsAt: '2026-12-05T11:00:00.000Z' }), at, NOW)).toBe(0)
  })

  test('a draft for every platform meets an announcement for one', () => {
    expect(
      showingCount(showing(3, { platform: 'android' }), { appId: 'my-app', platform: null, channel: null }, NOW),
    ).toBe(3)
  })
})

describe('the order of the list', () => {
  test('Current is by start and Ended by end, newest first, then by id', () => {
    const a = make({ id: 'b', startsAt: '2026-12-01T00:00:00.000Z' })
    const b = make({ id: 'a', startsAt: '2026-12-03T00:00:00.000Z' })
    const c = make({ id: 'c', startsAt: '2026-12-03T00:00:00.000Z' })
    expect([a, c, b].sort(newestFirst('current')).map((x) => x.id)).toEqual(['a', 'c', 'b'])
    const x = make({ id: 'x', endsAt: '2026-12-01T00:00:00.000Z' })
    const y = make({ id: 'y', endsAt: '2026-12-02T00:00:00.000Z' })
    expect([x, y].sort(newestFirst('ended')).map((z) => z.id)).toEqual(['y', 'x'])
  })
})

describe('shownInOrder', () => {
  const row = (appId: string, startsAt: string, id = `${appId}-${startsAt}`) =>
    ({ id, appId, startsAt, endsAt: null }) as unknown as DashAnnouncement
  const ids = (rows: DashAnnouncement[]) => rows.map((r) => r.id)

  test('holds back rows past the oldest loaded row of a project that has more', () => {
    // a has more than it sent; b sent all it has, reaching further back than a's last row.
    const page = {
      announcements: [row('a', '2026-12-05'), row('a', '2026-12-03'), row('b', '2026-12-04'), row('b', '2026-11-01')],
      next: { a: 'cursor-a' },
    }
    expect(ids(shownInOrder([page], 'current'))).toEqual(['a-2026-12-05', 'b-2026-12-04', 'a-2026-12-03'])
  })

  test('shows every row once no project has more', () => {
    const first = { announcements: [row('a', '2026-12-05'), row('b', '2026-11-01')], next: { a: 'cursor-a' } }
    const second = { announcements: [row('a', '2026-11-20')], next: {} }
    expect(ids(shownInOrder([first, second], 'current'))).toEqual(['a-2026-12-05', 'a-2026-11-20', 'b-2026-11-01'])
  })

  test('stops at the newest of the stops when several projects have more', () => {
    const page = {
      announcements: [row('a', '2026-12-05'), row('a', '2026-12-01'), row('b', '2026-12-04'), row('b', '2026-12-02')],
      next: { a: 'x', b: 'y' },
    }
    expect(ids(shownInOrder([page], 'current'))).toEqual(['a-2026-12-05', 'b-2026-12-04', 'b-2026-12-02'])
  })
})
