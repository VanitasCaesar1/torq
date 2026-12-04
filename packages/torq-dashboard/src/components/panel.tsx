import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'

/** Surface fill, a 1 px rule, radius 10, no shadow. Panels are 16 px apart (`gap-4` in a stack). */
export function Panel({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="panel" className={cn('rounded-10 border border-border bg-card', className)} {...props} />
}

/** A panel header: 44 px high, padding 0 16, the name in 14/20 600. */
export function PanelHeader({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      data-slot="panel-header"
      className={cn('t-body flex h-11 items-center justify-between gap-3 px-4 font-semibold', className)}
      {...props}
    />
  )
}
