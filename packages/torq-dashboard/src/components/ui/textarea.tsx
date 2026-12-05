import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'
import { controlClass } from './input'

export function Textarea({ className, rows = 4, ...props }: ComponentProps<'textarea'>) {
  return (
    <textarea
      rows={rows}
      data-slot="textarea"
      className={cn(controlClass, 'h-auto min-h-20 resize-y py-1.5', className)}
      {...props}
    />
  )
}
