import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'

/**
 * Inputs, textareas and native selects share one look: 32 px high (44 coarse), padding 0 10, radius 6, raised fill, a
 * 1 px control border. Hover: the border is the text colour at 40%. Focus: an accent border plus the outline.
 * Invalid: a critical border. Disabled: strip fill. Placeholder in subtle. The caret is the accent.
 */
export const controlClass = [
  't-input h-8 coarse:h-11 w-full min-w-0 rounded-6 border border-input bg-popover px-2.5 text-foreground',
  'caret-primary placeholder:text-subtle appearance-none',
  'hover:border-input-hover focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
  'aria-invalid:border-crit-icon',
  'disabled:cursor-not-allowed disabled:border-border disabled:bg-muted disabled:text-disabled disabled:placeholder:text-disabled',
  '[[data-raised]_&]:disabled:bg-track',
].join(' ')

export function Input({ className, type = 'text', ...props }: ComponentProps<'input'>) {
  return <input type={type} data-slot="input" className={cn(controlClass, className)} {...props} />
}
