import { ChevronLeft } from 'lucide-react'
import type { ReactNode } from 'react'
import { Icon } from '@/components/icon'
import { Link } from '@/components/link'
import { cn } from '@/lib/utils'

/**
 * The title on the left, the actions on the right. The page puts it 24 px below the top bar, and content 24 px below it.
 * Under 640 px the actions' box takes no part in the row (`contents`), so a page whose buttons are hidden there doesn't
 * lose a 16 px gap's width from the title.
 */
export function PageHeader({
  title,
  actions,
  className,
}: {
  title: ReactNode
  actions?: ReactNode
  className?: string
}) {
  return (
    <div data-slot="page-header" className={cn('mb-6 flex items-start justify-between gap-4', className)}>
      <h1
        id="page-title"
        tabIndex={-1}
        className="t-title flex min-h-7 min-w-0 flex-wrap items-center gap-x-3 gap-y-1 outline-none"
      >
        {title}
      </h1>
      {actions ? <div className="flex items-center gap-2 max-sm:contents">{actions}</div> : null}
    </div>
  )
}

/**
 * Under 640 px the trail is hidden and the page starts with a back link, 44 px high, 16 px below the top bar and 8 px
 * above the title.
 */
export function BackLink({ href, label }: { href: string; label: string }) {
  return (
    <Link href={href} className="t-cell -mt-2 mb-2 flex h-11 items-center gap-1 text-muted-foreground sm:hidden">
      <Icon icon={ChevronLeft} />
      {label}
    </Link>
  )
}
