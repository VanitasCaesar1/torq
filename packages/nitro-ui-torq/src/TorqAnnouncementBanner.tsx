import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { BannerScheme } from './banner-style'
import { bannerLinkHost } from './banner-style'
import { bannerView } from './bannerView'
import { nitroProxy } from './proxy'
import { useTorqAnnouncements } from './useTorqAnnouncements'

let appearance: any

function systemScheme(): BannerScheme {
  try {
    appearance ??= new (nitroProxy().getHybridClass('renderer.Appearance'))()
    return appearance.getColorScheme() === 'dark' ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

function subscribeToScheme(onChange: () => void): () => void {
  try {
    systemScheme()
    const subscription = appearance.addOnColorSchemeChangedListener(onChange)
    return () => subscription.remove()
  } catch {
    return () => {}
  }
}

/** A tap recognizer, or undefined when this NitroUI has none. `dispose()` it when it is no longer used. */
function tapRecognizer(onTap: () => void): any {
  try {
    const recognizer = new (nitroProxy().getHybridClass('renderer.TapGestureRecognizer'))()
    recognizer.onTap = onTap
    return recognizer
  } catch {
    return undefined
  }
}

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
