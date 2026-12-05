import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { copy } from '@/copy'
import { motion } from '@/motion.generated'
import { cn } from '@/lib/utils'

/**
 * The sticky action bar. On a phone it holds one primary button, 48 px high, and optionally a second control (a `…`
 * button) beside it. A sheet puts its confirm button in exactly the primary button's box, so the thumb never moves.
 * From 640 px it is hidden until the page's own actions scroll out of view, and then holds `wide`: the same buttons
 * the page header has (docs/designs/dashboard.md is silent on what a desktop bar holds; a lone `Actions…` there had
 * nothing to open).
 *
 * The tap guard: when the primary button changes (`actionKey`), taps on it do nothing for --tap-guard and show no
 * press, so a tap meant for the old action can't land on the new one.
 */
export function ActionBar({
  label,
  actionKey,
  onPress,
  variant = 'primary',
  secondary,
  className,
  actionId,
  disabled,
  reason,
  wide,
  scrolled,
}: {
  label: string
  /** Changes whenever the button's label or action changes. */
  actionKey: string
  onPress: () => void
  variant?: 'primary' | 'secondary'
  secondary?: ReactNode
  className?: string
  /** Names the button for the code that returns focus to the control that opened a dialog (`data-action`). */
  actionId?: string
  /** Stays focusable with `aria-disabled`, as every disabled button does. */
  disabled?: boolean
  /** Why the button is off, for a screen reader: there is no tooltip under a finger. */
  reason?: string
  /** From 640 px the bar holds these (the header's buttons) in place of the button above. */
  wide?: ReactNode
  /** From 640 px the bar shows only once the page's own actions have scrolled out of view. */
  scrolled?: boolean
}) {
  const [guarded, setGuarded] = useState(false)
  const first = useRef(true)
  // A layout effect, so the guard is on in the frame the new label is painted.
  useLayoutEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    setGuarded(true)
    const timer = window.setTimeout(() => setGuarded(false), motion.tapGuard)
    return () => window.clearTimeout(timer)
  }, [actionKey])

  // Toasts sit 12 px above the bar.
  useEffect(() => {
    const root = document.documentElement
    root.style.setProperty('--toast-bottom', 'calc(64px + env(safe-area-inset-bottom))')
    return () => {
      root.style.removeProperty('--toast-bottom')
    }
  }, [])

  return (
    <div
      data-slot="action-bar"
      data-scrolled={scrolled || undefined}
      role="group"
      aria-label={copy.act.actionsBar}
      className={cn('actionbar no-print', className)}
    >
      <div className="contents sm:hidden">
        <Button
          size="lg"
          variant={variant}
          className={cn('flex-1', guarded && 'pointer-events-none')}
          data-box="action"
          data-action={actionId}
          disabled={disabled}
          aria-describedby={disabled && reason ? 'action-bar-reason' : undefined}
          onClick={onPress}
        >
          {label}
        </Button>
        {secondary}
        {disabled && reason ? (
          <span id="action-bar-reason" className="sr-only">
            {reason}
          </span>
        ) : null}
      </div>
      <div className="hidden sm:contents">{wide}</div>
    </div>
  )
}
