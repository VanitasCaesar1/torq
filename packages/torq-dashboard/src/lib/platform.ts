import { useSyncExternalStore } from 'react'

/** `⌘` on Apple platforms and `Ctrl` elsewhere. */
export function modKey(): string {
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ?? navigator.platform
  return /mac|iphone|ipad|ipod/i.test(platform) ? '⌘' : 'Ctrl'
}

function subscribeTo(queryText: string) {
  return (listener: () => void) => {
    const media = window.matchMedia(queryText)
    media.addEventListener('change', listener)
    return () => media.removeEventListener('change', listener)
  }
}

/** A CSS media query, live. False on the server and while unknown. */
export function useMedia(queryText: string): boolean {
  return useSyncExternalStore(
    subscribeTo(queryText),
    () => window.matchMedia(queryText).matches,
    () => false,
  )
}

/** "Touch" means `(pointer: coarse)`. */
export const useCoarse = () => useMedia('(pointer: coarse)')

/** Under 640 px: tables become cards, dialogs become sheets, and the top bar folds into a menu. */
export const useIsPhone = () => useMedia('(max-width: 639.98px)')

export const useReducedMotion = () => useMedia('(prefers-reduced-motion: reduce)')
