import type { ComponentProps, ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { Input } from './input'

/** An input with something inside its right edge: a state icon, a unit, a copy button. */
export function InputGroup({
  adornment,
  className,
  inputClassName,
  ...props
}: ComponentProps<'input'> & { adornment: ReactNode; inputClassName?: string }) {
  return (
    <div data-slot="input-group" className={cn('relative', className)}>
      <Input className={cn('pr-8', inputClassName)} {...props} />
      <span className="absolute inset-y-0 right-2.5 flex items-center text-good-icon">{adornment}</span>
    </div>
  )
}
