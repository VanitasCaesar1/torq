import { TriangleAlert, X } from 'lucide-react'
import { useEffect } from 'react'
import { toast as sonner } from 'sonner'
import { Icon } from '@/components/icon'
import { Button } from '@/components/ui/button'
import { copy } from '@/copy'
import { motion } from '@/motion.generated'

/**
 * Toasts (docs/designs/dashboard.md, Toasts). 356 px wide (`100vw - 32px` on a phone), at least 44 px high, padding
 * 10 12, radius 8, raised fill, the menu shadow, 13/20 text, and the action as a ghost button in the link colour.
 *  - A plain toast has no icon, is `role="status"`, and stays 4 s.
 *  - A toast with an action (Undo, Unpause) stays 8 s.
 *  - An error toast has a 16 px critical triangle and a close button, is `role="alert"`, and stays until dismissed.
 * All of them stay while hovered or focused. Alt+T focuses the newest toast; ⌘Z (Ctrl+Z) triggers its Undo.
 */
const toastClass =
  'pointer-events-auto flex min-h-11 w-[356px] max-w-[calc(100vw-32px)] items-center gap-2 rounded-8 bg-popover px-3 py-2.5 t-cell text-foreground shadow-menu'

type Action = { label: string; onAction: () => void }

/** The newest toast that offers an action, for the keyboard. */
const undoStack: { id: string | number; run: () => void }[] = []

function View({
  id,
  message,
  action,
  error,
}: {
  id: string | number
  message: string
  action?: Action
  error?: boolean
}) {
  return (
    <div role={error ? 'alert' : 'status'} className={toastClass} data-slot="toast">
      {error ? (
        <span className="relative top-px text-crit-icon">
          <Icon icon={TriangleAlert} />
        </span>
      ) : null}
      <span className="min-w-0 flex-1">{message}</span>
      {action ? (
        <Button
          variant="ghost"
          size="sm"
          className="-mr-1 h-6 px-2 font-medium text-link hover:text-link"
          onClick={() => {
            action.onAction()
            sonner.dismiss(id)
          }}
        >
          {action.label}
        </Button>
      ) : null}
      {error ? (
        <Button
          variant="ghost"
          size="icon"
          aria-label={copy.actions.close}
          className="size-6 coarse:size-11"
          onClick={() => sonner.dismiss(id)}
        >
          <Icon icon={X} size={12} />
        </Button>
      ) : null}
    </div>
  )
}

function show(message: string, options: { action?: Action; error?: boolean; onClose?: () => void }) {
  const duration = options.error ? Infinity : options.action ? motion.toastLifeAction : motion.toastLife
  const { onClose, ...view } = options
  const id = sonner.custom((toastId) => <View id={toastId} message={message} {...view} />, {
    duration,
    onDismiss: onClose,
    onAutoClose: onClose,
  })
  // An error's action (Try again) is not an Undo, so ⌘Z must not run it.
  if (options.action && !options.error) {
    const entry = { id, run: options.action.onAction }
    undoStack.push(entry)
    window.setTimeout(() => {
      const index = undoStack.indexOf(entry)
      if (index >= 0) undoStack.splice(index, 1)
    }, duration)
  }
  return id
}

export const toast = {
  /** "Copied". A plain status toast. */
  show: (message: string) => show(message, {}),
  /**
   * "Paused at 10%." with `Unpause…`, or "Resolved #12." with `Undo`. `onClose` runs when the toast has gone, by its own
   * timer or because someone closed it (also after its action ran): a change that waits for the Undo is sent there.
   */
  withAction: (message: string, action: Action, onClose?: () => void) => show(message, { action, onClose }),
  /** A failure. It stays until it is dismissed. */
  error: (message: string) => show(message, { error: true }),
  /** A failure with one action (`Try again`). It stays until it is dismissed; ⌘Z does not run the action. */
  errorWithAction: (message: string, action: Action) => show(message, { error: true, action }),
  dismiss: (id?: string | number) => sonner.dismiss(id),
}

/** ⌘Z (Ctrl+Z) runs the newest toast's Undo, except while focus is in a text field. */
export function ToastKeys() {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'z' || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return
      const latest = undoStack.pop()
      if (!latest) return
      event.preventDefault()
      latest.run()
      sonner.dismiss(latest.id)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  return null
}
