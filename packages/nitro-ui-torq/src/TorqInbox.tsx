import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import type { BannerScheme } from './banner-style'
import { DEFAULT_INBOX_LABELS, inboxView, type TorqInboxLabels } from './inboxView'
import { subscribeToScheme, systemScheme, tapRecognizer } from './nativeUi'
import type { InboxItem, InboxStatus } from './notifications'
import { notificationHooks } from './updateRuntime'

export type { TorqInboxLabels }

export interface TorqInboxProps {
  /** Which messages: `unread` (the default), `all` or `archived`. */
  status?: InboxStatus
  /** Defaults to the system's light or dark setting. */
  scheme?: BannerScheme
  /** The texts, for another language. Any you leave out keep their English default. */
  labels?: Partial<TorqInboxLabels>
}

/**
 * The default look for the notification inbox: a header with "Mark all read", then the messages, newest first. A tap
 * opens a message (the `onOpen` handler you set with `Torq.notifications.onOpen`, or its link) and marks it read; the
 * × archives it. With none it shows a picture of what will fill the space. To draw your own, use `useTorqInbox`.
 */
export function TorqInbox({ status, scheme, labels }: TorqInboxProps) {
  const inbox = notificationHooks.useTorqInbox({ status })
  const system = useSyncExternalStore(subscribeToScheme, systemScheme)
  const latest = useRef(inbox)
  latest.current = inbox

  // One pair of recognizers for each row, made once for its id and disposed when the row is gone.
  const recognizers = useRef(new Map<string, { open: any; archive: any }>())
  const markAll = useMemo(() => tapRecognizer(() => void latest.current.markAllRead().catch(() => {})), [])
  const byId = useRef(new Map<string, InboxItem>())
  byId.current = new Map(inbox.items.map((item) => [item.id, item]))

  const rowGestures = (item: InboxItem) => {
    let pair = recognizers.current.get(item.id)
    if (pair === undefined) {
      const id = item.id
      pair = {
        open: tapRecognizer(() => {
          const current = byId.current.get(id)
          if (current !== undefined) void latest.current.open(current).catch(() => {})
        }),
        archive: tapRecognizer(() => void latest.current.archive(id).catch(() => {})),
      }
      recognizers.current.set(id, pair)
    }
    return { open: pair.open && [pair.open], archive: pair.archive && [pair.archive] }
  }

  const view = inboxView(
    {
      items: inbox.items,
      unread: inbox.unread,
      loading: inbox.loading,
      error: inbox.error,
      labels: { ...DEFAULT_INBOX_LABELS, ...labels },
      scheme: scheme ?? system,
    },
    { markAll: markAll && [markAll], row: rowGestures },
  )

  // After drawing: drop the recognizers of rows that are no longer in the list.
  useEffect(() => {
    for (const [id, pair] of recognizers.current) {
      if (byId.current.has(id)) continue
      pair.open?.dispose()
      pair.archive?.dispose()
      recognizers.current.delete(id)
    }
  })
  useEffect(
    () => () => {
      markAll?.dispose()
      for (const pair of recognizers.current.values()) {
        pair.open?.dispose()
        pair.archive?.dispose()
      }
      recognizers.current.clear()
    },
    [markAll],
  )

  return view
}
