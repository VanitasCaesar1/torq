import type { LucideIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { Icon } from '@/components/icon'
import { cn } from '@/lib/utils'

/**
 * Empty inside a Panel: centred, with 48 24 padding. A 20 px icon in subtle, a title in 14/20 600, one line in 13/20
 * muted (at most 44ch), and a CommandChip or a button where one applies. An error is the same layout with a critical
 * triangle.
 */
export function Empty({
  icon,
  tone = 'subtle',
  title,
  children,
  action,
  className,
}: {
  icon?: LucideIcon
  tone?: 'subtle' | 'crit'
  title: ReactNode
  children?: ReactNode
  action?: ReactNode
  className?: string
}) {
  return (
    <div data-slot="empty" className={cn('flex flex-col items-center px-6 py-12 text-center', className)}>
      {icon ? (
        <span className={tone === 'crit' ? 'text-crit-icon' : 'text-subtle'}>
          <Icon icon={icon} size={20} />
        </span>
      ) : null}
      <h3 className={cn('t-body font-semibold', icon && 'mt-3')}>{title}</h3>
      {children ? <p className="t-cell mt-1 max-w-[44ch] text-muted-foreground">{children}</p> : null}
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  )
}
