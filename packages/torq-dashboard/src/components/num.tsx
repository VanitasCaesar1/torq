import type { ComponentProps } from 'react'
import { EMPTY } from '@/lib/format'
import { cn } from '@/lib/utils'

/** A figure that can change: tabular numerals, and a `min-width` in `ch` so a new value moves nothing. */
export function Num({ ch, className, style, ...props }: ComponentProps<'span'> & { ch?: number }) {
  return (
    <span
      className={cn('num', ch && 'inline-block', className)}
      style={ch ? { minWidth: `${ch}ch`, ...style } : style}
      {...props}
    />
  )
}

/** Machine facts: ids, hashes, versions, `ios/production`, commands. Never for labels or table numbers. */
export function Mono({ className, small, ...props }: ComponentProps<'span'> & { small?: boolean }) {
  return <span className={cn(small ? 'mono-12' : 'mono', className)} {...props} />
}

/** An empty value: "—" in subtle. */
export function NoValue() {
  return <span className="text-subtle">{EMPTY}</span>
}
