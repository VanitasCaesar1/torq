import type { ReactNode } from 'react'
import { NoValue } from '@/components/num'
import { Panel } from '@/components/panel'
import { cn } from '@/lib/utils'

/**
 * One headline number: a 12/16 500 muted label, a 28/32 500 value in tabular figures with its unit in muted 400, and a
 * 12/16 muted line of facts. Padding is 16 px, and 12 px under 640 px. The tile is at least 116 px high, in the
 * skeleton and loaded, so nothing moves when the value arrives. An empty value is "—" in subtle.
 */
export function Tile({
  label,
  value,
  unit,
  fact,
  badge,
  children,
  className,
}: {
  label: ReactNode
  value: ReactNode | null
  unit?: ReactNode
  fact?: ReactNode
  badge?: ReactNode
  children?: ReactNode
  className?: string
}) {
  return (
    <Panel data-slot="tile" className={cn('relative min-h-[116px] p-3 sm:p-4', className)}>
      <div className="t-label text-muted-foreground">{label}</div>
      <div className="t-stat num mt-2">
        {value === null ? <NoValue /> : value}
        {unit ? <span className="font-normal text-muted-foreground">{unit}</span> : null}
      </div>
      {fact ? <div className="t-secondary mt-1">{fact}</div> : null}
      {children}
      {badge ? <div className="absolute top-2 right-2 sm:top-3 sm:right-3">{badge}</div> : null}
    </Panel>
  )
}
