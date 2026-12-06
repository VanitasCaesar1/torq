/**
 * A stand-in for the announcement routes of the console API (`GET /v1/dash/announcements`, `GET …/:id`, `POST` and
 * `POST …/:id/end`), for the Announcements tests. It answers the way the server does: `show=current` is the ones that
 * have not ended, ordered `starts_at DESC, id`; `show=ended` is the others, ordered `ends_at DESC, id`; a page is cut by
 * the `(time, id)` cursor in base64url; a title is 1 to 80 characters, a body 1 to 500; an end must be after the start
 * and after now; ending twice is a 409. It keeps every request in `calls`, and can hold a write until the test lets it
 * go. The projects and the session come from the real server's fixture. All the values here are made up.
 */
import type { Page, Route } from '@playwright/test'
import type { DashAnnouncement } from 'torq-protocol'
import { NOW } from './fixtures/seed'

const day = (offset: number, time = '09:00') => {
  const d = new Date(NOW)
  d.setUTCDate(d.getUTCDate() + offset)
  return `${d.toISOString().slice(0, 10)}T${time}:00.000Z`
}

const row = (id: string, over: Partial<DashAnnouncement>): DashAnnouncement => ({
  id,
  appId: 'my-app',
  platform: null,
  channel: null,
  minBinaryVersion: null,
  title: id,
  body: 'Body',
  url: null,
  startsAt: day(-1),
  endsAt: null,
  createdBy: 'user:u-sam',
  createdByName: 'Sam Rivera',
  createdAt: day(-1),
  ...over,
})

/** A scheduled one, two showing (one open-ended, with a link), two ended, and one on the other project. */
export const ANNOUNCEMENTS: DashAnnouncement[] = [
  row('a-scheduled', {
    title: 'Holiday support hours',
    body: 'Support answers within one business day from 24 Dec to 26 Dec.',
    startsAt: day(19),
    endsAt: day(21),
    createdAt: day(-2),
  }),
  row('a-showing', {
    title: 'Maintenance on Saturday',
    body: 'The console is read-only from 02:00 to 03:00 UTC while we move the database.',
    platform: 'ios',
    channel: 'production',
    startsAt: day(0, '10:00'),
    endsAt: day(1, '14:00'),
    createdAt: day(0, '09:30'),
  }),
  row('a-open', {
    title: 'Update for faster launches',
    body: 'Version 2.3.0 starts up twice as fast. Update from the store when you can.',
    url: 'https://example.com/changelog',
    platform: 'android',
    minBinaryVersion: '2.3.0/12',
    startsAt: day(-4),
    createdAt: day(-4),
  }),
  row('a-ended-new', {
    title: 'Welcome to the new settings',
    body: 'Settings has moved to the account menu.',
    startsAt: day(-8),
    endsAt: day(-2),
    createdAt: day(-8),
  }),
  row('a-ended-old', {
    title: 'Beta ends soon',
    body: 'The beta channel closes at the end of the month.',
    channel: 'staging',
    startsAt: day(-20),
    endsAt: day(-9),
    createdAt: day(-20),
    createdBy: 'user:u-gone',
    createdByName: null,
  }),
  row('a-other', {
    appId: 'other-app',
    title: 'Other app notice',
    body: 'A message for the other app.',
    startsAt: day(-3),
    createdAt: day(-3),
  }),
]

export interface Call {
  method: string
  path: string
  body: unknown
}

type Kind = 'publish' | 'end'

export interface AnnouncementsMock {
  calls: Call[]
  announcements: DashAnnouncement[]
  /** What the next write of that kind answers instead, once: a status. A test that needs a read to fail routes it itself. */
  fail: Partial<Record<Kind, number>>
  /** Holds the next request of that kind until the returned function is called. */
  hold: (kind: 'publish' | 'end') => () => void
  /** The `GET` list requests, without the cursor's value hidden: for "it asked for the next page". */
  lists: () => URLSearchParams[]
}

const answer = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
})

const refuse = (status: number) => answer({ error: 'unavailable', message: 'the database is busy' }, status)

const encode = (time: string, id: string) =>
  Buffer.from(JSON.stringify([time, id]))
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')

const decode = (text: string): [string, string] =>
  JSON.parse(Buffer.from(text.replaceAll('-', '+').replaceAll('_', '/'), 'base64').toString()) as [string, string]

/** The writes the page sent, without the reads. */
export const written = (api: AnnouncementsMock) => api.calls.filter((c) => c.method !== 'GET')

export async function mockAnnouncements(
  page: Page,
  options: { announcements?: DashAnnouncement[] } = {},
): Promise<AnnouncementsMock> {
  const gates: Partial<Record<'publish' | 'end', Promise<void>>> = {}
  const state: AnnouncementsMock = {
    calls: [],
    announcements: (options.announcements ?? ANNOUNCEMENTS).map((a) => ({ ...a })),
    fail: {},
    hold: (kind) => {
      let release = () => {}
      gates[kind] = new Promise<void>((resolve) => (release = resolve))
      return release
    },
    lists: () =>
      state.calls
        .filter((c) => c.method === 'GET' && c.path === '/v1/dash/announcements')
        .map((c) => new URLSearchParams((c.body as { query: string }).query)),
  }
  const failure = (kind: Kind) => {
    const status = state.fail[kind]
    state.fail[kind] = undefined
    return status ? refuse(status) : null
  }
  const gate = async (kind: 'publish' | 'end') => {
    const held = gates[kind]
    gates[kind] = undefined
    if (held) await held
  }
  let next = 1

  await page.route(/\/v1\/dash\/announcements(\/[^/?]+)?(\/end)?(\?.*)?$/, async (route: Route) => {
    const request = route.request()
    const url = new URL(request.url())
    const text = request.postData()
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : null
    state.calls.push({
      method: request.method(),
      path: url.pathname,
      body: request.method() === 'GET' ? { query: url.search } : body,
    })
    const parts = url.pathname.split('/').filter(Boolean)
    const id = parts[3] ? decodeURIComponent(parts[3]) : null

    if (request.method() === 'GET' && id === null) {
      const appId = url.searchParams.get('appId')
      const show = url.searchParams.get('show') ?? 'current'
      const limit = Number(url.searchParams.get('limit') ?? 50)
      const before = url.searchParams.get('before')
      const ended = (a: DashAnnouncement) => a.endsAt !== null && a.endsAt <= NOW
      const time = (a: DashAnnouncement) => (show === 'current' ? a.startsAt : a.endsAt!)
      let rows = state.announcements
        .filter((a) => a.appId === appId && (show === 'current' ? !ended(a) : ended(a)))
        .sort((a, b) => time(b).localeCompare(time(a)) || a.id.localeCompare(b.id))
      if (before) {
        const [t, i] = decode(before)
        rows = rows.filter((a) => time(a) < t || (time(a) === t && a.id > i))
      }
      const pageRows = rows.slice(0, limit)
      const last = pageRows[pageRows.length - 1]
      return route.fulfill(
        answer({
          announcements: pageRows,
          next: rows.length > limit && last ? encode(time(last), last.id) : null,
        }),
      )
    }

    if (request.method() === 'GET' && id !== null) {
      const found = state.announcements.find((a) => a.id === id)
      return route.fulfill(
        found ? answer({ announcement: found }) : answer({ error: 'not_found', message: 'no such announcement' }, 404),
      )
    }

    if (request.method() === 'POST' && id === null) {
      await gate('publish')
      const refused = failure('publish')
      if (refused) return route.fulfill(refused)
      const b = body ?? {}
      const title = typeof b.title === 'string' ? b.title : ''
      const text2 = typeof b.body === 'string' ? b.body : ''
      if (title.trim() === '' || title.length > 80) {
        return route.fulfill(answer({ error: 'invalid_request', message: 'title must be 1 to 80 characters' }, 400))
      }
      if (text2.trim() === '' || text2.length > 500) {
        return route.fulfill(answer({ error: 'invalid_request', message: 'body must be 1 to 500 characters' }, 400))
      }
      const startsAt = typeof b.startsAt === 'string' ? new Date(b.startsAt).toISOString() : NOW
      const endsAt = typeof b.endsAt === 'string' ? new Date(b.endsAt).toISOString() : null
      if (endsAt !== null && (endsAt <= startsAt || endsAt <= NOW)) {
        return route.fulfill(
          answer({ error: 'invalid_request', message: 'endsAt must be after startsAt and after now' }, 400),
        )
      }
      const made: DashAnnouncement = {
        id: `a-new-${next++}`,
        appId: String(b.appId),
        platform: (b.platform as DashAnnouncement['platform']) ?? null,
        channel: (b.channel as string | null | undefined) ?? null,
        minBinaryVersion: (b.minBinaryVersion as string | null | undefined) ?? null,
        title,
        body: text2,
        url: (b.url as string | null | undefined) ?? null,
        startsAt,
        endsAt,
        createdBy: 'user:u-sam',
        createdByName: 'Sam Rivera',
        createdAt: NOW,
      }
      state.announcements = [made, ...state.announcements]
      return route.fulfill(answer({ announcement: made }))
    }

    if (request.method() === 'POST' && id !== null && url.pathname.endsWith('/end')) {
      await gate('end')
      const refused = failure('end')
      if (refused) return route.fulfill(refused)
      const found = state.announcements.find((a) => a.id === id)
      if (!found) return route.fulfill(answer({ error: 'not_found', message: 'no such announcement' }, 404))
      if (found.endsAt !== null && found.endsAt <= NOW) {
        return route.fulfill(answer({ error: 'conflict', message: 'this announcement has already ended' }, 409))
      }
      found.endsAt = NOW
      return route.fulfill(answer({ announcement: found }))
    }
    return route.fallback()
  })

  return state
}
