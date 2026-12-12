import type { Announcement } from './types'
import type { TorqNative } from './nitroNative'

type AnnouncementNative = Pick<TorqNative, 'getAnnouncements' | 'dismissAnnouncement'>

/** What `useTorqAnnouncements` reads: the announcements to show, kept in step with native. */
export interface AnnouncementStore {
  subscribe(listener: () => void): () => void
  /** The same array until the list changes, as `useSyncExternalStore` needs. */
  getSnapshot(): Announcement[]
  /** Reads native again. Listeners run only when the list changed. */
  refresh(): void
  dismiss(id: string): void
}

function isAnnouncement(value: unknown): value is Announcement {
  const item = value as Partial<Announcement> | null
  return (
    typeof item === 'object' &&
    item !== null &&
    typeof item.id === 'string' &&
    typeof item.title === 'string' &&
    typeof item.body === 'string'
  )
}

/** True when the announcement's `endsAt` is a time that has passed. Text that is not a time never ends it. */
export function hasEnded(announcement: Announcement, now: number): boolean {
  if (announcement.endsAt === undefined) return false
  const end = Date.parse(announcement.endsAt)
  return !Number.isNaN(end) && end <= now
}

/**
 * The announcements to show: native's stored ones, minus dismissed (native does that) and minus those that ended.
 * Newest first, as the server sent them. Never throws: unreadable data is no announcements.
 */
export function readAnnouncements(native: AnnouncementNative, now: number): Announcement[] {
  try {
    const list: unknown = JSON.parse(native.getAnnouncements())
    if (!Array.isArray(list)) return []
    return list.filter(isAnnouncement).filter((item) => !hasEnded(item, now))
  } catch {
    return []
  }
}

export function createAnnouncementStore(native: AnnouncementNative, now: () => number = Date.now): AnnouncementStore {
  const listeners = new Set<() => void>()
  let items: Announcement[] | null = null

  function refresh(): void {
    const next = readAnnouncements(native, now())
    const previous = items
    if (previous !== null && JSON.stringify(next) === JSON.stringify(previous)) return
    items = next
    // Nobody has read a snapshot yet, so there is nothing to tell.
    if (previous !== null) for (const listener of [...listeners]) listener()
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      // A banner that mounts later sees what ended since the last read.
      refresh()
      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot() {
      return (items ??= readAnnouncements(native, now()))
    },
    refresh,
    dismiss(id) {
      try {
        native.dismissAnnouncement(id)
      } catch {
        // The banner still hides this launch: the next refresh simply shows it again.
      }
      refresh()
    },
  }
}
