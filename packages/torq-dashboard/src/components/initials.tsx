import { cn } from '@/lib/utils'

const TINTS = ['bg-ini-1', 'bg-ini-2', 'bg-ini-3', 'bg-ini-4', 'bg-ini-5']

/** A name's tint, picked by a hash of the name: one of five navy-to-blue tints, never a state hue. */
export function tintFor(name: string): number {
  let hash = 0
  for (const char of name) hash = (hash * 31 + char.codePointAt(0)!) >>> 0
  return hash % TINTS.length
}

export function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return '?'
  const first = words[0]![0]!
  const last = words.length > 1 ? words[words.length - 1]![0]! : (words[0]![1] ?? '')
  return `${first}${last}`.toUpperCase()
}

/** A 28 px circle (24 in tables, 20 in the inbox), 11/16 600. Never a remote avatar. */
export function Initials({ name, size = 28, className }: { name: string; size?: 20 | 24 | 28; className?: string }) {
  return (
    <span
      data-slot="initials"
      aria-hidden="true"
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-[14px] text-[11px] leading-4 font-semibold text-ini-fg',
        size === 28 && 'size-7',
        size === 24 && 'size-6',
        size === 20 && 'size-5',
        TINTS[tintFor(name)],
        className,
      )}
    >
      {initialsOf(name)}
    </span>
  )
}
