import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { motion } from '@/motion.generated'
import { cn } from '@/lib/utils'

/**
 * The sticky action bar on phones (hidden from 640 px). One primary button, 48 px high, and optionally a second
 * control (a `…` button) beside it. A sheet puts its confirm button in exactly the primary button's box, so the
 * thumb never moves.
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
}: {
  label: string
  /** Changes whenever the button's label or action changes. */
  actionKey: string
  onPress: () => void
  variant?: 'primary' | 'secondary'
  secondary?: ReactNode
  className?: string
}) {
  const [guarded, setGuarded] = useState(false)
  const first = useRef(true)
  useEffect(() => {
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
    <div data-slot="action-bar" className={cn('actionbar no-print', className)}>
      <Button
        size="lg"
        variant={variant}
        className={cn('flex-1', guarded && 'pointer-events-none')}
        data-box="action"
        onClick={onPress}
      >
        {label}
      </Button>
      {secondary}
    </div>
  )
}
