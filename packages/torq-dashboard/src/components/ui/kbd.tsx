import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'

/** 18 px high, min width 18, 1 px rule-strong, strip fill, 11/16 500. */
export function Kbd({ className, ...props }: ComponentProps<'kbd'>) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        'inline-flex h-[18px] min-w-[18px] items-center justify-center gap-0.5 rounded-4 border border-rule-strong bg-muted px-1',
        'font-sans text-[11px] leading-4 font-medium tracking-[0.005em] text-foreground',
        className,
      )}
      {...props}
    />
  )
}
