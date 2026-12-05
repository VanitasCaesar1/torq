import type { CSSProperties } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

/** A 12 px bar of a given width: the skeleton of one value. */
export function Bar({
  width,
  className,
  style,
}: {
  width: string | number
  className?: string
  style?: CSSProperties
}) {
  return <Skeleton className={cn('h-3', className)} style={{ width, ...style }} />
}

const WIDTHS = ['40%', '60%', '30%']

/** Table rows are 12 px bars at 40%, 60% and 30% widths, five rows deep, each as high as a real row. */
export function SkeletonRows({ rows = 5, height = 44 }: { rows?: number; height?: number }) {
  return (
    <div className="flex flex-col divide-y divide-border">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="flex items-center gap-6 px-4" style={{ height }}>
          {WIDTHS.map((width) => (
            <Bar key={width} width={width} style={{ flex: `0 0 calc(${width} - 16px)` }} />
          ))}
        </div>
      ))}
    </div>
  )
}
