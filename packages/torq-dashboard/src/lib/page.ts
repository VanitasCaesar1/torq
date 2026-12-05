import { useRouterState } from '@tanstack/react-router'
import { useEffect, useRef } from 'react'
import { copy } from '@/copy'

/**
 * Each page sets its `<title>` ("01JG8Q2M · ios production · Torq") and, after a navigation, moves focus to its
 * heading. The first load leaves focus alone.
 */
export function usePage(title?: string, openAlerts = 0): void {
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  const first = useRef(true)
  useEffect(() => {
    const name = copy.documentTitle(title)
    document.title = openAlerts > 0 ? `(${openAlerts}) ${name}` : name
  }, [title, openAlerts])
  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    document.getElementById('page-title')?.focus({ preventScroll: true })
    window.scrollTo(0, 0)
  }, [pathname])
}
