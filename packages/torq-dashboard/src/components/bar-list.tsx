import type { ReactNode } from 'react'
import { formatInt } from '@/lib/format'

export type BarItem = { label: ReactNode; count: number; share: number }

/**
 * Failure reasons and the like: a label, an 8 px bar on the track, and the count and share on the right, 28 px per
 * row. Bars are neutral: colour means state, and a reason is not one.
 */
export function BarList({ items, label }: { items: BarItem[]; label: string }) {
  // The largest share fills the track and the others scale to it, so a 29% row is not lost beside a 71% one.
  const top = Math.max(...items.map((item) => item.share), Number.EPSILON)
  return (
    <ul aria-label={label} data-slot="bar-list" className="flex flex-col">
      {items.map((item, index) => (
        <li
          key={index}
          className="grid h-7 grid-cols-[minmax(0,160px)_minmax(0,1fr)_auto] items-center gap-3 sm:grid-cols-[160px_minmax(0,480px)_72px]"
        >
          <span className="mono-12 truncate-1">{item.label}</span>
          <span className="h-2 overflow-hidden rounded-4 bg-track">
            <span
              className="block h-full rounded-4 bg-neutral-fill"
              style={{ width: `${Math.round((item.share / top) * 100)}%` }}
            />
          </span>
          <span className="t-cell num text-right whitespace-nowrap">
            {formatInt(item.count)} · {formatInt(item.share * 100)}%
          </span>
        </li>
      ))}
    </ul>
  )
}
