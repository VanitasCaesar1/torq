// The sheet of a narrow window, on the browser's own dialog: it holds the focus, closes with Escape and by a swipe of
// its handle, and needs no inline style, which the page's policy refuses.
import { useEffect, useRef, type ReactNode } from 'react'
import { useSheetDrag } from '@/components/ui/sheet-drag'
import { useReducedMotion } from '@/lib/platform'

export function Sheet({
  open,
  label,
  onClose,
  children,
}: {
  open: boolean
  label: string
  onClose: () => void
  children: ReactNode
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const reducedMotion = useReducedMotion()
  const drag = useSheetDrag({ sheet: dialog, scrim: { current: null }, enabled: true, onClose, reducedMotion })

  useEffect(() => {
    const element = dialog.current
    if (element === null) return
    if (open) {
      element.dataset.state = 'open'
      if (!element.open) {
        element.showModal()
        // Not the first field in it, which would bring a phone's keyboard up.
        element.focus()
      }
      return
    }
    if (!element.open) return
    element.dataset.state = 'closed'
    // It leaves, and then it is closed.
    let gone = false
    void Promise.allSettled(element.getAnimations().map((animation) => animation.finished)).then(() => {
      if (gone) return
      element.close()
      element.removeAttribute('style')
    })
    return () => {
      gone = true
    }
  }, [open])

  return (
    <dialog
      ref={dialog}
      className="sim-sheet motion-sheet-bottom"
      aria-label={label}
      data-raised=""
      tabIndex={-1}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      // A press on the backdrop lands on the dialog itself.
      onClick={(event) => event.target === event.currentTarget && onClose()}
    >
      <div className="handle" aria-hidden="true" {...drag}>
        <span />
      </div>
      <div className="inside">{children}</div>
    </dialog>
  )
}
