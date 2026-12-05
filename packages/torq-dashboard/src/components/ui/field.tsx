import { TriangleAlert } from 'lucide-react'
import type { ComponentProps, ReactNode } from 'react'
import { Icon } from '@/components/icon'
import { cn } from '@/lib/utils'
import { Label } from './label'

/**
 * A label 6 px above its control, help text 6 px below in muted, and an error with a 12 px icon 6 px below. Fields are
 * 20 px apart (the form's `gap-5`). There are no asterisks: an optional field says "(optional)" in muted.
 */
export function Field({
  label,
  htmlFor,
  optional,
  optionalText = '(optional)',
  help,
  error,
  children,
  className,
}: {
  label: ReactNode
  htmlFor: string
  optional?: boolean
  optionalText?: string
  help?: ReactNode
  error?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <div data-slot="field" className={cn('flex flex-col gap-1.5', className)}>
      <Label htmlFor={htmlFor}>
        {label}
        {optional ? <span className="font-normal text-muted-foreground"> {optionalText}</span> : null}
      </Label>
      {children}
      {error ? (
        <p id={`${htmlFor}-error`} className="flex items-center gap-1.5 text-[12px] leading-4 text-crit-text">
          <span className="text-crit-icon">
            <Icon icon={TriangleAlert} size={12} />
          </span>
          {error}
        </p>
      ) : null}
      {help ? (
        <p id={`${htmlFor}-help`} className="t-secondary">
          {help}
        </p>
      ) : null}
    </div>
  )
}

/** A form: fields 20 px apart. */
export function FieldGroup({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('flex flex-col gap-5', className)} {...props} />
}
