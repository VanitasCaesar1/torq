import { describe, expect, test } from 'bun:test'
import { createAnnouncementStore, hasEnded, readAnnouncements } from '../src/announcements'
import type { Announcement } from '../src/types'

const a = (n: number, extra: Partial<Announcement> = {}): Announcement => ({
  id: `a${n}`,
  title: `T${n}`,
  body: `B${n}`,
  ...extra,
})

/** A native module that holds a list, the way the stores do: `dismiss` hides an id. */
function fakeAnnouncementNative(initial: unknown) {
  let stored: unknown = initial
  const dismissed: string[] = []
  return {
    dismissed,
    set: (value: unknown) => (stored = value),
    getAnnouncements: () =>
      typeof stored === 'string'
        ? stored
        : JSON.stringify((stored as Announcement[]).filter((item) => !dismissed.includes(item?.id))),
    dismissAnnouncement: (id: string) => {
      dismissed.push(id)
    },
  }
}

const NOW = Date.parse('2026-12-05T10:00:00.000Z')

describe('hasEnded', () => {
  test('an announcement with no end, or an end that is not a time, never ends', () => {
    expect(hasEnded(a(1), NOW)).toBe(false)
    expect(hasEnded(a(1, { endsAt: 'soon' }), NOW)).toBe(false)
  })

  test('it ends at its endsAt, not before', () => {
    expect(hasEnded(a(1, { endsAt: '2026-12-05T10:00:00.001Z' }), NOW)).toBe(false)
    expect(hasEnded(a(1, { endsAt: '2026-12-05T10:00:00.000Z' }), NOW)).toBe(true)
    expect(hasEnded(a(1, { endsAt: '2026-12-05T09:59:59.999Z' }), NOW)).toBe(true)
  })
})

describe('readAnnouncements', () => {
  test('keeps the order native gave and drops the ones that ended', () => {
    const native = fakeAnnouncementNative([
      a(1),
      a(2, { endsAt: '2026-12-05T09:00:00.000Z' }),
      a(3, { endsAt: '2026-12-06T00:00:00.000Z' }),
    ])
    expect(readAnnouncements(native, NOW).map((item) => item.id)).toEqual(['a1', 'a3'])
  })

  test('unreadable answers are no announcements, and never throw', () => {
    for (const text of ['', 'garbage', '{}', 'null', '"text"', '5']) {
      expect(readAnnouncements(fakeAnnouncementNative(text), NOW)).toEqual([])
    }
    const throwing = {
      getAnnouncements: () => {
        throw new Error('no native module')
      },
      dismissAnnouncement: () => {},
    }
    expect(readAnnouncements(throwing, NOW)).toEqual([])
  })

  test('items of the wrong shape are skipped', () => {
    const native = fakeAnnouncementNative([
      a(1),
      { id: 5, title: 'x', body: 'y' },
      { id: 'b', title: 'no body' },
      null,
      7,
      a(2),
    ])
    expect(readAnnouncements(native, NOW).map((item) => item.id)).toEqual(['a1', 'a2'])
  })
})

describe('announcement store', () => {
  test('the first snapshot reads native, and the same array comes back until the list changes', () => {
    const native = fakeAnnouncementNative([a(1)])
    const store = createAnnouncementStore(native, () => NOW)
    const first = store.getSnapshot()
    expect(first).toEqual([a(1)])
    expect(store.getSnapshot()).toBe(first)
    store.refresh()
    expect(store.getSnapshot()).toBe(first)
  })

  test('refresh tells the listeners only when the list changed', () => {
    const native = fakeAnnouncementNative([a(1)])
    const store = createAnnouncementStore(native, () => NOW)
    let calls = 0
    const unsubscribe = store.subscribe(() => calls++)
    expect(calls).toBe(0)
    store.refresh()
    expect(calls).toBe(0)
    native.set([a(1), a(2)])
    store.refresh()
    expect(calls).toBe(1)
    expect(store.getSnapshot().map((item) => item.id)).toEqual(['a1', 'a2'])
    unsubscribe()
    native.set([a(3)])
    store.refresh()
    expect(calls).toBe(1)
    expect(store.getSnapshot()).toEqual([a(3)])
  })

  test('dismiss hides the announcement in native and in the snapshot, and tells the listeners', () => {
    const native = fakeAnnouncementNative([a(1), a(2)])
    const store = createAnnouncementStore(native, () => NOW)
    let calls = 0
    store.subscribe(() => calls++)
    store.getSnapshot()
    store.dismiss('a1')
    expect(native.dismissed).toEqual(['a1'])
    expect(store.getSnapshot()).toEqual([a(2)])
    expect(calls).toBe(1)
  })

  test('a native module that throws on dismiss leaves the list as it was', () => {
    const native = {
      ...fakeAnnouncementNative([a(1)]),
      dismissAnnouncement: () => {
        throw new Error('boom')
      },
    }
    const store = createAnnouncementStore(native, () => NOW)
    expect(() => store.dismiss('a1')).not.toThrow()
    expect(store.getSnapshot()).toEqual([a(1)])
  })

  test('subscribing reads again, so an announcement that ended since the last read is gone', () => {
    let now = NOW
    const native = fakeAnnouncementNative([a(1, { endsAt: '2026-12-05T11:00:00.000Z' }), a(2)])
    const store = createAnnouncementStore(native, () => now)
    expect(store.getSnapshot().map((item) => item.id)).toEqual(['a1', 'a2'])
    now = Date.parse('2026-12-05T11:30:00.000Z')
    store.subscribe(() => {})
    expect(store.getSnapshot().map((item) => item.id)).toEqual(['a2'])
  })
})
