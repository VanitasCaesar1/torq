import { useRouterState } from '@tanstack/react-router'
import { createContext, useContext, useEffect, useRef } from 'react'
import { copy } from '@/copy'

/**
 * The inbox's open count while an alert is open, and 0 otherwise: the layout provides it, and it leads every page's
 * title ("(3) Inbox · Torq"). The quiet screens have no layout, so they read 0.
 */
export const OpenCountContext = createContext(0)

/**
 * Each page sets its `<title>` ("01JG8Q2M · ios production · Torq") and, after a navigation, moves focus to its
 * heading. The first load leaves focus alone. `moveFocus: false` keeps it where it is: the inbox's split view changes the
 * path as the member moves down the list, and the list must keep the focus.
 */
export function usePage(title?: string, moveFocus = true): void {
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  const open = useContext(OpenCountContext)
  const first = useRef(true)
  useEffect(() => {
    const name = copy.documentTitle(title)
    document.title = open > 0 ? `(${open}) ${name}` : name
  }, [title, open])
  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    if (!moveFocus) return
    document.getElementById('page-title')?.focus({ preventScroll: true })
    window.scrollTo(0, 0)
  }, [pathname, moveFocus])
}
