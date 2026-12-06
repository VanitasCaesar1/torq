import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import type {
  AnnouncementResponse,
  AnnouncementsResponse,
  CreateAnnouncementRequest,
  DashAnnouncement,
  Platform,
} from 'torq-protocol'
import { ANNOUNCEMENT_LIMITS } from 'torq-protocol'
import { copy } from '@/copy'
import { api } from '@/lib/api'
import { threeLetterMonth } from '@/lib/time'

// ---- The list's view -----------------------------------------------------------------------------------------------

/** The list's two views, in the order the toggle lists them. `current` is the default. */
export const SHOWS = ['current', 'ended'] as const
export type AnnouncementShow = (typeof SHOWS)[number]

export const parseShow = (value: unknown): AnnouncementShow =>
  (SHOWS as readonly unknown[]).includes(value) ? (value as AnnouncementShow) : 'current'

/** The list's query string: the view (`Current` is the default) and a project from the switcher. */
export interface AnnouncementSearch {
  show?: AnnouncementShow
  appId?: string
}

export function validateAnnouncementSearch(search: Record<string, unknown>): AnnouncementSearch {
  const show = parseShow(search.show)
  return {
    ...(show !== 'current' ? { show } : {}),
    ...(typeof search.appId === 'string' && search.appId ? { appId: search.appId } : {}),
  }
}

/** The form's query string: the project from the switcher, and the announcement a duplicate is made from. */
export interface NewAnnouncementSearch {
  appId?: string
  from?: string
}

export function validateNewAnnouncementSearch(search: Record<string, unknown>): NewAnnouncementSearch {
  return {
    ...(typeof search.appId === 'string' && search.appId ? { appId: search.appId } : {}),
    ...(typeof search.from === 'string' && search.from ? { from: search.from } : {}),
  }
}

/** `?show=ended&appId=my-app`, or nothing. */
export function showQuery(search: AnnouncementSearch): string {
  const query = new URLSearchParams()
  if (search.show && search.show !== 'current') query.set('show', search.show)
  if (search.appId) query.set('appId', search.appId)
  const text = query.toString()
  return text ? `?${text}` : ''
}

export const announcementHref = (id: string): string => `/announcements/${encodeURIComponent(id)}`

// ---- What an announcement is ---------------------------------------------------------------------------------------

export type AnnouncementState = 'showing' | 'scheduled' | 'ended'

/** Showing and Scheduled are worked out here: the API only knows whether an announcement has ended. */
export function stateOf(a: Pick<DashAnnouncement, 'startsAt' | 'endsAt'>, now: Date): AnnouncementState {
  const time = now.getTime()
  if (a.endsAt !== null && new Date(a.endsAt).getTime() <= time) return 'ended'
  return new Date(a.startsAt).getTime() > time ? 'scheduled' : 'showing'
}

type Where = { platform: Platform | null; channel: string | null }

/**
 * Where an announcement shows, in words: `ios/production`, `ios, every channel`, `every platform, production` or
 * `everywhere`. The pieces are plain strings, so a sentence and a screen reader read it the same way.
 */
export function whereText({ platform, channel }: Where): string {
  if (platform && channel) return `${platform}/${channel}`
  if (platform) return `${platform}${copy.announcements.everyChannelSuffix}`
  if (channel) return `${copy.announcements.everyPlatformLower}, ${channel}`
  return copy.announcements.everywhereLower
}

// ---- Dates ---------------------------------------------------------------------------------------------------------

const withYear = (date: Date, now: Date) =>
  date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' as const }

/** `3 Dec`, with the year when it isn't this year. */
export function formatDay(date: Date, now: Date, locale?: string): string {
  return threeLetterMonth(
    new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', ...withYear(date, now) }).format(date),
  )
}

/**
 * `5 Dec, 14:00` in the browser's time zone, with the year when it isn't this year. The day and the time are formatted
 * apart and joined here, because `Intl` joins them with "at" in some locales.
 */
export function formatMoment(date: Date, now: Date, locale?: string): string {
  const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hour12: false }).format(date)
  return `${formatDay(date, now, locale)}, ${time}`
}

const two = (n: number) => String(n).padStart(2, '0')

/** What a `datetime-local` input holds for a moment: the local date and the minute, as `2026-12-05T14:00`. */
export function toLocalInput(date: Date): string {
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(date.getHours())}:${two(date.getMinutes())}`
}

/** The moment a `datetime-local` value names, in the browser's time zone. Null for an empty or unreadable value. */
export function fromLocalInput(text: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(text)) return null
  const date = new Date(text)
  return Number.isNaN(date.getTime()) ? null : date
}

// ---- The form ------------------------------------------------------------------------------------------------------

export interface Draft {
  appId: string
  title: string
  body: string
  url: string
  platform: '' | Platform
  channel: string
  minBinary: string
  starts: string
  ends: string
}

export type FieldId = 'title' | 'body' | 'url' | 'minBinary' | 'ends'
export type Problems = Partial<Record<FieldId, string>>

/** The counts show from here: `74 of 80`. */
export const COUNT_FROM = { title: 70, body: 450 } as const

/** The server's own pattern for a minimum binary version: `2.3.0`, or `2.3.0/41`. */
export const BINARY = /^(\d+(?:\.\d+)*)(?:\/(\d+))?$/

/** A draft that starts from nothing, with the start at `now`. */
export const emptyDraft = (appId: string, now: Date): Draft => ({
  appId,
  title: '',
  body: '',
  url: '',
  platform: '',
  channel: '',
  minBinary: '',
  starts: toLocalInput(now),
  ends: '',
})

/** A duplicate: the announcement's own values, a start of now and no end. */
export const duplicateOf = (a: DashAnnouncement, now: Date): Draft => ({
  appId: a.appId,
  title: a.title,
  body: a.body,
  url: a.url ?? '',
  platform: a.platform ?? '',
  channel: a.channel ?? '',
  minBinary: a.minBinaryVersion ?? '',
  starts: toLocalInput(now),
  ends: '',
})

const words = copy.announcements.form

/** The check for one field: its sentence, or null when it holds. `now` is the moment the member is publishing at. */
export function checkField(id: FieldId, draft: Draft, now: Date): string | null {
  switch (id) {
    case 'title': {
      const text = draft.title
      return text.trim() === '' || text.length > ANNOUNCEMENT_LIMITS.title ? words.title.error : null
    }
    case 'body': {
      const text = draft.body
      return text.trim() === '' || text.length > ANNOUNCEMENT_LIMITS.body ? words.body.error : null
    }
    case 'url': {
      const text = draft.url.trim()
      if (text === '') return null
      if (text.length > ANNOUNCEMENT_LIMITS.url) return words.url.error
      try {
        return new URL(text).protocol === 'https:' ? null : words.url.error
      } catch {
        return words.url.error
      }
    }
    case 'minBinary': {
      const text = draft.minBinary.trim()
      return text === '' || (text.length <= 64 && BINARY.test(text)) ? null : words.minBinary.error
    }
    case 'ends': {
      if (draft.ends === '') return null
      const end = fromLocalInput(draft.ends)
      if (end === null) return words.ends.error
      const start = draft.starts === '' ? now : fromLocalInput(draft.starts)
      if (start !== null && end.getTime() <= start.getTime()) return words.ends.error
      // The server also refuses an end that has already passed.
      return end.getTime() <= now.getTime() ? words.ends.past : null
    }
  }
}

export const FIELDS: FieldId[] = ['title', 'body', 'url', 'minBinary', 'ends']

/** Every field's problem, for the ones that have one. The first in the form's order gets the focus. */
export function problemsOf(draft: Draft, now: Date): Problems {
  const problems: Problems = {}
  for (const id of FIELDS) {
    const problem = checkField(id, draft, now)
    if (problem) problems[id] = problem
  }
  return problems
}

/** The request a draft makes. Empty optional fields are left out; an empty start is now. */
export function requestOf(draft: Draft): CreateAnnouncementRequest {
  const start = fromLocalInput(draft.starts)
  const end = fromLocalInput(draft.ends)
  return {
    appId: draft.appId,
    title: draft.title.trim(),
    body: draft.body.trim(),
    ...(draft.url.trim() ? { url: draft.url.trim() } : {}),
    ...(draft.platform ? { platform: draft.platform } : {}),
    ...(draft.channel ? { channel: draft.channel } : {}),
    ...(draft.minBinary.trim() ? { minBinaryVersion: draft.minBinary.trim() } : {}),
    ...(start ? { startsAt: start.toISOString() } : {}),
    ...(end ? { endsAt: end.toISOString() } : {}),
  }
}

/**
 * How many announcements already show to the devices a draft would reach. An announcement counts when it is showing
 * now (not scheduled or ended) and shares devices with the draft: the same project, and a platform and channel that
 * are equal, or empty on either side. Devices get the newest 3, so from 3 the oldest stops showing.
 */
export function showingCount(list: DashAnnouncement[], where: Where & { appId: string }, now: Date): number {
  const overlaps = (a: string | null, b: string | null) => a === null || b === null || a === b
  return list.filter(
    (a) =>
      a.appId === where.appId &&
      stateOf(a, now) === 'showing' &&
      overlaps(a.platform, where.platform) &&
      overlaps(a.channel, where.channel),
  ).length
}

/** What a devices-get cap means for the form: devices get the newest this many. */
export const DEVICE_LIMIT = 3

// ---- Reading -------------------------------------------------------------------------------------------------------

/** A page is 50 rows for each project. */
export const ANNOUNCEMENTS_PAGE = 50

/** The time a list is ordered by: the start for `Current`, the end for `Ended`. */
const timeOf = (a: DashAnnouncement, show: AnnouncementShow): string =>
  show === 'current' ? a.startsAt : (a.endsAt ?? '')

/** The server's order: that time newest first, then the id. */
export const newestFirst =
  (show: AnnouncementShow) =>
  (a: DashAnnouncement, b: DashAnnouncement): number =>
    timeOf(b, show).localeCompare(timeOf(a, show)) || a.id.localeCompare(b.id)

type Cursors = Record<string, string>
type Page = { announcements: DashAnnouncement[]; next: Cursors }

/**
 * The loaded rows that can be shown without a gap, in the server's order. A project that has more stops at its oldest
 * loaded row, and its later rows may be newer than another project's loaded ones. So the list ends at the newest of
 * those stops, and the rows past it wait for `Load more`, which then only adds rows at the end.
 */
export function shownInOrder(pages: readonly Page[], show: AnnouncementShow): DashAnnouncement[] {
  const order = newestFirst(show)
  const rows = pages.flatMap((page) => page.announcements).sort(order)
  const more = new Set(Object.keys(pages.at(-1)?.next ?? {}))
  let stop: DashAnnouncement | undefined
  // Each project's oldest loaded row is its last one in `rows`.
  const oldest = new Map<string, DashAnnouncement>()
  for (const row of rows) if (more.has(row.appId)) oldest.set(row.appId, row)
  for (const last of oldest.values()) if (stop === undefined || order(last, stop) < 0) stop = last
  return stop === undefined ? rows : rows.filter((row) => order(row, stop) <= 0)
}

/**
 * The list for a view. The API lists one project at a time (`appId` is required), so with no project chosen the console
 * asks for each project and merges the rows in the server's order. A page is the next 50 of every project that has
 * more, and `shownInOrder` holds back the rows past the first project that still has more, so nothing is missing from
 * the middle of the list. With one project it is exactly the API's own paging, by its `(time, id)` cursor.
 */
export function useAnnouncements(show: AnnouncementShow, appIds: string[], enabled = true) {
  const key = appIds.join(',')
  const query = useInfiniteQuery({
    queryKey: ['announcements', show, key] as const,
    enabled: enabled && appIds.length > 0,
    initialPageParam: null as Cursors | null,
    queryFn: async ({ pageParam }): Promise<Page> => {
      // The first page asks every project; later ones only the projects whose last answer had a cursor.
      const asks = pageParam === null ? appIds.map((id) => [id, null] as const) : Object.entries(pageParam)
      const answers = await Promise.all(
        asks.map(async ([appId, before]) => {
          const params = new URLSearchParams({ appId, show, limit: String(ANNOUNCEMENTS_PAGE) })
          if (before !== null) params.set('before', before)
          const answer = await api<AnnouncementsResponse>(`/v1/dash/announcements?${params}`)
          return { appId, answer }
        }),
      )
      const next: Cursors = {}
      for (const { appId, answer } of answers) if (answer.next) next[appId] = answer.next
      return { announcements: answers.flatMap((a) => a.answer.announcements), next }
    },
    getNextPageParam: (last) => (Object.keys(last.next).length > 0 ? last.next : undefined),
  })
  const announcements = shownInOrder(query.data?.pages ?? [], show)
  return { ...query, announcements, hasProjects: appIds.length > 0 }
}

/** One announcement. */
export const announcementQuery = (id: string) => ({
  queryKey: ['announcement', id] as const,
  queryFn: () => api<AnnouncementResponse>(`/v1/dash/announcements/${encodeURIComponent(id)}`),
})

// ---- Writing -------------------------------------------------------------------------------------------------------

/**
 * Publish and end. Nothing changes on screen until the server has answered. Then every cached list is fetched again, so
 * each view and the limit row follow, and the audit log has its new row.
 */
export function useAnnouncementWrites() {
  const client = useQueryClient()
  const refresh = (id: string) => {
    void client.invalidateQueries({ queryKey: ['announcements'] })
    void client.invalidateQueries({ queryKey: ['announcement', id] })
    void client.invalidateQueries({ queryKey: ['audit-log'] })
  }
  return {
    async publish(request: CreateAnnouncementRequest): Promise<DashAnnouncement> {
      const answer = await api<AnnouncementResponse>('/v1/dash/announcements', { method: 'POST', body: request })
      client.setQueryData(announcementQuery(answer.announcement.id).queryKey, answer)
      refresh(answer.announcement.id)
      return answer.announcement
    },
    async end(id: string): Promise<DashAnnouncement> {
      const answer = await api<AnnouncementResponse>(`/v1/dash/announcements/${encodeURIComponent(id)}/end`, {
        method: 'POST',
        body: {},
      })
      client.setQueryData(announcementQuery(id).queryKey, answer)
      refresh(id)
      return answer.announcement
    },
    /** An announcement that isn't there any more (404), or that already ended (409): read the lists again. */
    reload: (id: string) => refresh(id),
  }
}
