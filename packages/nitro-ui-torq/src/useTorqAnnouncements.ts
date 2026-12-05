import { useSyncExternalStore } from 'react'
import { createAnnouncementStore, type AnnouncementStore } from './announcements'
import { Torq as native } from './Torq.nitro'
import type { Announcement } from './types'

let store: AnnouncementStore | undefined

/** The one store of this JavaScript runtime. `TorqProvider` refreshes it when a launch response brings announcements. */
export function announcementStore(): AnnouncementStore {
  return (store ??= createAnnouncementStore(native))
}

export interface TorqAnnouncements {
  /** From the last launch response, newest first: not dismissed and not ended. At most 3. */
  items: Announcement[]
  /** Hides the announcement, now and on later launches, until the server stops sending it. */
  dismiss(id: string): void
}

/** The announcements to show. The SDK draws nothing by itself: use these, or `<TorqAnnouncementBanner />`. */
export function useTorqAnnouncements(): TorqAnnouncements {
  const current = announcementStore()
  const items = useSyncExternalStore(current.subscribe, current.getSnapshot)
  return { items, dismiss: current.dismiss }
}
