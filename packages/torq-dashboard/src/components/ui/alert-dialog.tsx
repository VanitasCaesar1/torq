import { AlertDialog as AlertDialogPrimitive } from 'radix-ui'
import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'
import { Button } from './button'
import { dialogContentClass, scrimClass } from './dialog'

/** For changes that reach devices: it has no close button, and a click outside doesn't dismiss it. */
export const AlertDialog = AlertDialogPrimitive.Root
export const AlertDialogTrigger = AlertDialogPrimitive.Trigger

export function AlertDialogContent({
  className,
  size = 'md',
  ...props
}: ComponentProps<typeof AlertDialogPrimitive.Content> & { size?: 'md' | 'lg' }) {
  return (
    <AlertDialogPrimitive.Portal>
      <AlertDialogPrimitive.Overlay data-slot="alert-dialog-overlay" className={scrimClass} />
      <AlertDialogPrimitive.Content
        data-slot="alert-dialog-content"
        data-raised=""
        className={cn(dialogContentClass, size === 'lg' && 'w-[560px]', className)}
        {...props}
      />
    </AlertDialogPrimitive.Portal>
  )
}

export function AlertDialogTitle({ className, ...props }: ComponentProps<typeof AlertDialogPrimitive.Title>) {
  return <AlertDialogPrimitive.Title className={cn('t-section', className)} {...props} />
}

export function AlertDialogDescription({
  className,
  ...props
}: ComponentProps<typeof AlertDialogPrimitive.Description>) {
  return <AlertDialogPrimitive.Description className={cn('mt-4 t-body', className)} {...props} />
}

/** Cancel gets the first focus where a mistake is costly. */
export function AlertDialogCancel(props: ComponentProps<typeof Button>) {
  return (
    <AlertDialogPrimitive.Cancel asChild>
      <Button variant="secondary" {...props} />
    </AlertDialogPrimitive.Cancel>
  )
}

export function AlertDialogAction({ variant = 'primary', ...props }: ComponentProps<typeof Button>) {
  return (
    <AlertDialogPrimitive.Action asChild>
      <Button variant={variant} {...props} />
    </AlertDialogPrimitive.Action>
  )
}
