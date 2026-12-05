import { ChevronDown } from 'lucide-react'
import type { ComponentProps } from 'react'
import { Icon } from '@/components/icon'
import { cn } from '@/lib/utils'
import { controlClass } from './input'

/** The browser's own select, with the console's control look and a 12 px chevron 8 px from the right. */
export function NativeSelect({ className, children, ...props }: ComponentProps<'select'>) {
  return (
    <span data-slot="native-select" className={cn('relative block', className)}>
      <select className={cn(controlClass, 'pr-7')} {...props}>
        {children}
      </select>
      <span className="pointer-events-none absolute top-0 right-2 flex h-8 coarse:h-11 items-center text-muted-foreground">
        <Icon icon={ChevronDown} size={12} />
      </span>
    </span>
  )
}
