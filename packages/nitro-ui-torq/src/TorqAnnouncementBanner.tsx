import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { BannerScheme } from './banner-style'
import { bannerLinkHost } from './banner-style'
import { bannerView } from './bannerView'
import { nitroProxy } from './proxy'
import { subscribeToScheme, systemScheme, tapRecognizer } from './nativeUi'
import { useTorqAnnouncements } from './useTorqAnnouncements'

function openLink(url: string): void {
  // The server only sends `https:` links; check again before handing one to the system.
  if (bannerLinkHost(url) === null) return
  try {
    void Promise.resolve(nitroProxy().getHybridClass('core.Linking').openURL(url)).catch(() => {})
  } catch {
    // No browser to open it with.
  }
}

export interface TorqAnnouncementBannerProps {
  /** Defaults to the system's light or dark setting. */
  scheme?: BannerScheme
}

/**
 * The default look for announcements: shows the newest one that is not dismissed, nothing when there is none. Tapping
 * the card opens its link; the close button dismisses it, and the next one (if any) takes its place. Put it where you
 * want it in your layout. To draw your own, use `useTorqAnnouncements`.
 */
export function TorqAnnouncementBanner({ scheme }: TorqAnnouncementBannerProps) {
  const { items, dismiss } = useTorqAnnouncements()
  const system = useSyncExternalStore(subscribeToScheme, systemScheme)
  const item = items[0]
  const id = item?.id
  const url = item?.url

  const gestures = useMemo(() => {
    const close = id === undefined ? undefined : tapRecognizer(() => dismiss(id))
    const card = url === undefined ? undefined : tapRecognizer(() => openLink(url))
    return { close, card }
  }, [id, url, dismiss])
  useEffect(
    () => () => {
      gestures.close?.dispose()
      gestures.card?.dispose()
    },
    [gestures],
  )

  if (item === undefined) return null
  return bannerView(item, scheme ?? system, gestures.card && [gestures.card], gestures.close && [gestures.close])
}
