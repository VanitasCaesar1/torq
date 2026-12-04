import { ToggleGroup as ToggleGroupPrimitive } from 'radix-ui'
import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'

/**
 * Ranges and filters: one strip-filled track, 28 px high, radius 6, padding 2. Items are 24 px high, padding 0 10,
 * 12/16 500, radius 4. The active item has a raised fill and a 1 px rule. Exactly one item is always on.
 */
export function ToggleGroup({
  className,
  value,
  onValueChange,
  ...props
}: Omit<ComponentProps<typeof ToggleGroupPrimitive.Root>, 'type' | 'value' | 'defaultValue' | 'onValueChange'> & {
  value: string
  onValueChange: (value: string) => void
}) {
  return (
    <ToggleGroupPrimitive.Root
      type="single"
      data-slot="toggle-group"
      value={value}
      onValueChange={(next) => next && onValueChange(next)}
      className={cn('inline-flex h-7 items-center gap-0 rounded-6 bg-track p-0.5', className)}
      {...props}
    />
  )
}

export function ToggleGroupItem({ className, ...props }: ComponentProps<typeof ToggleGroupPrimitive.Item>) {
  return (
    <ToggleGroupPrimitive.Item
      data-slot="toggle-group-item"
      className={cn(
        'inline-flex h-6 items-center justify-center rounded-4 px-2.5 text-[12px] leading-4 font-medium whitespace-nowrap text-muted-foreground',
        'hover:text-foreground data-[state=on]:bg-popover data-[state=on]:text-foreground data-[state=on]:shadow-[0_0_0_1px_var(--border)]',
        className,
      )}
      {...props}
    />
  )
}
