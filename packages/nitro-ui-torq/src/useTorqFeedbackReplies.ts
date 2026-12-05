import { useEffect, useSyncExternalStore } from 'react'
import { feedbackDeps } from './feedbackRuntime'
import { createFeedbackRepliesStore, type FeedbackRepliesStore, type FeedbackThread } from './feedbackReplies'

let store: FeedbackRepliesStore | undefined

/** The one store of this JavaScript runtime. `TorqProvider` asks it for due replies at launch. */
export function feedbackRepliesStore(): FeedbackRepliesStore {
  return (store ??= createFeedbackRepliesStore(feedbackDeps()))
}

/** Opening the feedback screen again within this time reads nothing new: the server limits how often replies are read. */
const SCREEN_REFRESH_MS = 30000

export interface TorqFeedbackReplies {
  /** Replies to this install's reports, newest report first. Empty until the first read finishes. */
  threads: FeedbackThread[]
  /** Team replies the user has not seen yet, across all reports. */
  unread: number
  /** Reads the replies again. Never rejects. */
  refresh(): Promise<void>
  /** The user has read this report's thread: its replies stop counting as unread, also after a restart. */
  markSeen(number: number): void
}

/**
 * The team's replies to the reports this install sent. The app shows this on its feedback screen: mounting the hook
 * reads the replies from the server. The SDK draws nothing by itself.
 */
export function useTorqFeedbackReplies(): TorqFeedbackReplies {
  const current = feedbackRepliesStore()
  const { threads, unread } = useSyncExternalStore(current.subscribe, current.getSnapshot)
  useEffect(() => {
    void current.refresh({ minIntervalMs: SCREEN_REFRESH_MS })
  }, [current])
  return { threads, unread, refresh: () => current.refresh(), markSeen: current.markSeen }
}
