import { useEffect } from 'react'

/**
 * The two favicons (dashboard.md, "Platform details"): the Torq wheel, and the wheel with a critical dot while any alert
 * is open. Each is an SVG with a 32 px PNG for a browser that has no SVG icons. scripts/favicon.ts makes all four from
 * the docs site's own icon.
 */
export const FAVICONS = {
  calm: { svg: '/icon.svg', png: '/icon-32.png' },
  alert: { svg: '/icon-alert.svg', png: '/icon-alert-32.png' },
} as const

export const faviconFor = (alert: boolean): (typeof FAVICONS)[keyof typeof FAVICONS] =>
  alert ? FAVICONS.alert : FAVICONS.calm

/** Points index.html's two icon links at the right pair. A link that is not there is left alone. */
export function setFavicon(doc: Pick<Document, 'querySelector'>, alert: boolean): void {
  const icons = faviconFor(alert)
  doc.querySelector('link[rel="icon"][type="image/svg+xml"]')?.setAttribute('href', icons.svg)
  doc.querySelector('link[rel="icon"][type="image/png"]')?.setAttribute('href', icons.png)
}

/** Shows the alert favicon while `alert` is true, and the plain one again when it ends or the layout goes away. */
export function useFavicon(alert: boolean): void {
  useEffect(() => {
    setFavicon(document, alert)
    return () => setFavicon(document, false)
  }, [alert])
}
