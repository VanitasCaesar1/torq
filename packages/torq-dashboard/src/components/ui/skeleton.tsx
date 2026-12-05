import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'

/** The strip fill with the hatch at half strength, radius 4, no shimmer. Hidden from assistive tech. */
export function Skeleton({ className, ...props }: ComponentProps<'span'>) {
  return <span data-slot="skeleton" aria-hidden="true" className={cn('skel', className)} {...props} />
}
