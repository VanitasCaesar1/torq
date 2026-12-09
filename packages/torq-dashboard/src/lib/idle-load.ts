import { useEffect } from 'react'

/**
 * Starts loading a module once the page has painted and gone idle. Dialogs load this way: their code isn't part of the
 * page's first load (the console's size budget), and it is there by the time a member clicks. If this load fails, the
 * dialog's own `lazy` load tries again when it opens.
 */
export function useIdleLoad(load: () => Promise<unknown>): void {
  useEffect(() => {
    const run = () => {
      load().catch(() => undefined)
    }
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(run)
      return () => window.cancelIdleCallback(id)
    }
    // WebKit has no requestIdleCallback. An effect runs after paint, so the next task is soon enough.
    const id = window.setTimeout(run)
    return () => window.clearTimeout(id)
  }, [load])
}
