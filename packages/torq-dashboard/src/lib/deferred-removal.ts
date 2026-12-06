import { useEffect, useRef, useState } from 'react'
import { copy } from '@/copy'
import { ApiError } from '@/lib/api'
import { reason } from '@/lib/reason'
import { toast } from '@/lib/toast'

/**
 * A row that leaves the list at once, with an Undo toast (docs/designs/dashboard.md, Dialogs and changes). The request is
 * sent when the toast closes, when another removal replaces it, when the member leaves the page, or when the page is
 * hidden. If it fails, the row comes back with an error toast. Undo cancels it: the server has not heard of it.
 */
export function useDeferredRemoval({
  message,
  send,
  gone,
  failed,
}: {
  /** The toast's words: "Target deleted." */
  message: string
  /** The request. */
  send: (id: string) => Promise<void>
  /** The row is already gone (404): fetch the list again. */
  gone: () => void
  /** The error toast's words. */
  failed: (id: string, why: string) => string
}) {
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const waiting = useRef<string | null>(null)
  const dispatch = useRef<(id: string) => void>(() => undefined)
  const show = (id: string) => setHidden((old) => new Set(old).add(id))
  const unhide = (id: string) =>
    setHidden((old) => {
      const next = new Set(old)
      next.delete(id)
      return next
    })

  dispatch.current = (id) => {
    send(id).then(
      () => unhide(id),
      (error: unknown) => {
        // A row that is already gone is what the member wanted.
        if (error instanceof ApiError && error.status === 404) {
          gone()
          return unhide(id)
        }
        unhide(id)
        toast.error(failed(id, reason(error)))
      },
    )
  }
  const flush = () => {
    const id = waiting.current
    if (id === null) return
    waiting.current = null
    dispatch.current(id)
  }

  useEffect(() => {
    const onHide = () => document.visibilityState === 'hidden' && flush()
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', flush)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', flush)
      flush()
    }
    // `flush` reads refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const remove = (id: string) => {
    // Another undo toast replaces the one waiting.
    flush()
    show(id)
    waiting.current = id
    toast.withAction(
      message,
      {
        label: copy.actions.undo,
        onAction: () => {
          if (waiting.current !== id) return
          waiting.current = null
          unhide(id)
        },
      },
      // The toast has gone, by its own timer or a dismissal: Undo did not cancel it, so the change goes out.
      () => waiting.current === id && flush(),
    )
  }
  return { hidden, remove }
}
