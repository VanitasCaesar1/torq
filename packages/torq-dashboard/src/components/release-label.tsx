import { labelText } from '@/lib/format'
import { cn } from '@/lib/utils'

/** The type each place sets its release id in: the label takes the same mono, so the two read as one name. */
const SIZE = { 12: 'mono-12', 13: 'mono', title: 'mono-title font-normal' } as const

/**
 * The label beside a release id (`v13`). It stays quiet: muted, in the id's own mono, with tabular figures. It is
 * left out when the server sends no label and for the embedded bundle.
 */
export function ReleaseLabel({
  label,
  size = 12,
  className,
}: {
  label: number | null | undefined
  size?: keyof typeof SIZE
  className?: string
}) {
  const text = labelText(label)
  if (text === null) return null
  return (
    <span data-slot="release-label" className={cn(SIZE[size], 'num text-muted-foreground', className)}>
      {text}
    </span>
  )
}
