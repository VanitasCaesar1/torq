import { useEffect, useRef, useState, type ComponentProps } from 'react'
import { cn } from '@/lib/utils'

/**
 * Radius 10, overflow clipped, no zebra stripes, no rule after the last row. The header has no fill: a 1 px bottom
 * rule and 12/16 500 muted text, sticky below the top bar, and it gains its shadow once the body scrolls under it (a
 * sentinel and an IntersectionObserver). Numbers and their headers are right-aligned (`align="right"`).
 *
 * The rules belong to the cells, in the separate border model. With collapsed borders WebKit keeps only half of the
 * sticky header's rule, so every rule below it lands half a pixel off and draws two pixels thick at 1x.
 */
export function Table({
  className,
  children,
  framed = true,
  ...props
}: ComponentProps<'table'> & {
  /** Its own border and radius. Off when the table sits inside a Panel that draws them. */
  framed?: boolean
}) {
  const sentinel = useRef<HTMLDivElement | null>(null)
  const [scrolled, setScrolled] = useState(false)
  useEffect(() => {
    const el = sentinel.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    // The top bar is 48 px high, so the header is "stuck" once the sentinel has gone under it.
    const observer = new IntersectionObserver(([entry]) => setScrolled(!entry?.isIntersecting), {
      rootMargin: '-48px 0px 0px 0px',
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  return (
    <div
      data-slot="table-container"
      data-scrolled={scrolled || undefined}
      className={cn('relative overflow-clip bg-card', framed && 'rounded-10 border border-border')}
    >
      <div ref={sentinel} aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-px" />
      <table
        data-slot="table"
        className={cn('w-full border-separate border-spacing-0 text-left', className)}
        {...props}
      >
        {children}
      </table>
    </div>
  )
}

export function TableHeader({ className, ...props }: ComponentProps<'thead'>) {
  return (
    <thead
      data-slot="table-header"
      className={cn(
        'sticky top-[calc(48px+env(safe-area-inset-top))] z-10 bg-card [[data-scrolled]_&]:shadow-header',
        className,
      )}
      {...props}
    />
  )
}

export function TableBody({ className, ...props }: ComponentProps<'tbody'>) {
  return <tbody data-slot="table-body" className={className} {...props} />
}

/** Rows are 40 px high (44 coarse). The selected row has a 2 px accent marker on its left edge. */
export function TableRow({ className, ...props }: ComponentProps<'tr'>) {
  return (
    <tr
      data-slot="table-row"
      className={cn(
        'group/row h-10 coarse:h-11 hover:bg-accent',
        'data-[state=selected]:bg-selected data-[state=selected]:shadow-[inset_2px_0_0_var(--primary)]',
        className,
      )}
      {...props}
    />
  )
}

export function TableHead({ className, align, ...props }: ComponentProps<'th'> & { align?: 'right' }) {
  return (
    <th
      data-slot="table-head"
      className={cn(
        't-label h-8 border-b border-border px-3 text-muted-foreground first:pl-4 last:pr-4',
        align === 'right' ? 'text-right' : 'text-left',
        className,
      )}
      {...props}
    />
  )
}

export function TableCell({ className, align, ...props }: ComponentProps<'td'> & { align?: 'right' }) {
  return (
    <td
      data-slot="table-cell"
      className={cn(
        't-cell border-b border-border px-3 first:pl-4 last:pr-4 [tr:last-child>&]:border-b-0',
        align === 'right' ? 'num text-right' : 'text-left',
        className,
      )}
      {...props}
    />
  )
}
