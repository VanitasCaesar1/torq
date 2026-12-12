import { Route } from 'lucide-react'
import type { Ramp } from 'torq-protocol'
import { Icon } from '@/components/icon'
import { rampTag } from '@/lib/ramp-state'
import { cn } from '@/lib/utils'

/**
 * "ramp 2/4" or "ramp held" beside a release's state on the channel page. Nothing once the ramp is done or ended. A
 * held ramp is critical, so it reads even when the row's own badge is the calm Paused.
 */
export function RampTag({ ramp, className }: { ramp: Ramp | null | undefined; className?: string }) {
  const text = rampTag(ramp)
  if (!text) return null
  const held = ramp?.state === 'held'
  return (
    <span
      data-slot="ramp-tag"
      className={cn(
        't-secondary num inline-flex items-center gap-1 whitespace-nowrap',
        held ? 'text-crit-text [&>svg]:text-crit-icon' : '[&>svg]:text-muted-foreground',
        className,
      )}
    >
      <Icon icon={Route} size={12} />
      {text}
    </span>
  )
}
