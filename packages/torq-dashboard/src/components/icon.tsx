import type { LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

/** Icon sizes and strokes from the spec: 16 px at 1.5, 12 px in badges at 1.75, 20 px in empty states at 1.5. */
const STROKE = { 12: 1.75, 14: 1.5, 16: 1.5, 20: 1.5 } as const

export function Icon({
  icon: Glyph,
  size = 16,
  className,
}: {
  icon: LucideIcon
  size?: keyof typeof STROKE
  className?: string
}) {
  return (
    <Glyph size={size} strokeWidth={STROKE[size]} absoluteStrokeWidth aria-hidden="true" className={cn(className)} />
  )
}
