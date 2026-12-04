import { cva, type VariantProps } from 'class-variance-authority'
import type { ComponentProps, ReactNode } from 'react'
import { cn } from '@/lib/utils'

/**
 * A full-width row under the top bar, 40 px high, in the state's tint with a 1 px bottom border in the state's border
 * colour, 13/20 text, a 16 px icon, and its link on the right.
 */
const bannerVariants = cva('t-cell flex min-h-10 items-center gap-2 border-b px-4 sm:px-6', {
  variants: {
    tone: {
      warn: 'border-warn-border bg-warn-tint text-warn-text [&_svg]:text-warn-icon',
      neutral: 'border-neutral-border bg-neutral-tint text-neutral-text [&_svg]:text-muted-foreground',
      crit: 'border-crit-border bg-crit-tint text-crit-text [&_svg]:text-crit-icon',
      info: 'border-info-border bg-info-tint text-info-text [&_svg]:text-info-icon',
    },
  },
  defaultVariants: { tone: 'warn' },
})

export function Alert({
  tone,
  icon,
  action,
  className,
  children,
  ...props
}: ComponentProps<'div'> & VariantProps<typeof bannerVariants> & { icon?: ReactNode; action?: ReactNode }) {
  return (
    <div data-slot="alert" className={cn(bannerVariants({ tone }), className)} {...props}>
      {icon}
      <span className="min-w-0 flex-1 py-2">{children}</span>
      {action ? <span className="ml-auto flex items-center font-medium">{action}</span> : null}
    </div>
  )
}
