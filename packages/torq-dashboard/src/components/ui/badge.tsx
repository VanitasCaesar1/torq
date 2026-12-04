import { cva, type VariantProps } from 'class-variance-authority'
import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'

/**
 * A badge is 22 px high, padding 0 8 0 6, radius 4, a 1 px border, 12/16 500, a 12 px icon and a 4 px gap. It has no
 * hover and never wraps. Colour is the state's tint, border and text, and its icon takes the icon colour.
 */
export const badgeVariants = cva(
  't-label num inline-flex h-[22px] shrink-0 items-center gap-1 rounded-4 border pr-2 pl-1.5 whitespace-nowrap',
  {
    variants: {
      tone: {
        good: 'border-good-border bg-good-tint text-good-text [&>svg]:text-good-icon',
        warn: 'border-warn-border bg-warn-tint text-warn-text [&>svg]:text-warn-icon',
        crit: 'border-crit-border bg-crit-tint text-crit-text [&>svg]:text-crit-icon',
        info: 'border-info-border bg-info-tint text-info-text [&>svg]:text-info-icon',
        neutral: 'border-neutral-border bg-neutral-tint text-neutral-text [&>svg]:text-neutral-icon',
      },
    },
    defaultVariants: { tone: 'neutral' },
  },
)

export type Tone = NonNullable<VariantProps<typeof badgeVariants>['tone']>

export function Badge({ className, tone, ...props }: ComponentProps<'span'> & VariantProps<typeof badgeVariants>) {
  return <span data-slot="badge" className={cn(badgeVariants({ tone }), className)} {...props} />
}

/** The 18 px count in the top bar and the switcher: radius 4, 11/16 600, "99+" above 99. Hidden at 0. */
export function CountBadge({
  count,
  tone = 'neutral',
  className,
  label,
}: {
  count: number
  tone?: 'neutral' | 'crit'
  className?: string
  label?: string
}) {
  if (count <= 0) return null
  return (
    <span
      data-slot="count"
      aria-label={label}
      className={cn(
        'num inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-4 border px-[5px] text-[11px] leading-4 font-semibold',
        tone === 'crit'
          ? 'border-crit-border bg-crit-tint text-crit-text'
          : 'border-neutral-border bg-neutral-tint text-neutral-text',
        className,
      )}
    >
      {count > 99 ? '99+' : count}
    </span>
  )
}
