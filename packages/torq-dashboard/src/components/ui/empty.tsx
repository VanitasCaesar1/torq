import type { LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { Icon } from '@/components/icon'
import { cn } from '@/lib/utils'

/**
 * Empty inside a Panel: centred, with 48 24 padding. A 20 px icon in subtle, a title in 14/20 600, one line in 13/20
 * muted (at most 44ch), and a CommandChip or a button where one applies. An error is the same layout with a critical
 * triangle. A `picture` takes the icon's place: a preview of the filled state.
 */
export function Empty({
  picture,
  icon,
  tone = 'subtle',
  title,
  children,
  action,
  level = 3,
  className,
}: {
  /** A preview of what will fill the place, built from the page's own rows. Decorative: hidden from assistive tech. */
  picture?: ReactNode
  icon?: LucideIcon
  tone?: 'subtle' | 'crit'
  title: ReactNode
  children?: ReactNode
  action?: ReactNode
  /** The heading level: 1 where the Empty is the whole page, 2 as a page's first content under its h1, 3 inside a section with its own h2. */
  level?: 1 | 2 | 3
  className?: string
}) {
  const Heading = level === 1 ? 'h1' : level === 2 ? 'h2' : 'h3'
  return (
    <div data-slot="empty" className={cn('flex flex-col items-center px-6 py-12 text-center', className)}>
      {picture ? (
        <div aria-hidden="true" inert className="mb-4 w-full max-w-[360px]">
          {picture}
        </div>
      ) : null}
      {icon ? (
        <span className={tone === 'crit' ? 'text-crit-icon' : 'text-subtle'}>
          <Icon icon={icon} size={20} />
        </span>
      ) : null}
      <Heading className={cn('t-body font-semibold', icon && 'mt-3')}>{title}</Heading>
      {children ? <p className="t-cell mt-1 max-w-[44ch] text-balance text-muted-foreground">{children}</p> : null}
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  )
}
