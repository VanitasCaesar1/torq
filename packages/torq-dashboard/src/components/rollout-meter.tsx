import { cn } from '@/lib/utils'

/**
 * A 6 px track with a fill and ticks at 25, 50 and 75%. The fill is the accent for a rollout, the warning icon colour
 * for a paused one, and neutral for a stopped one. It stands in for shadcn's `progress`.
 */
export function RolloutMeter({
  percent,
  tone = 'live',
  label,
  className,
}: {
  percent: number
  tone?: 'live' | 'warn' | 'stopped'
  label: string
  className?: string
}) {
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      data-slot="rollout-meter"
      data-tone={tone === 'live' ? undefined : tone}
      className={cn('meter', className)}
    >
      <div className="meter-fill" style={{ width: `${percent}%` }} />
    </div>
  )
}
