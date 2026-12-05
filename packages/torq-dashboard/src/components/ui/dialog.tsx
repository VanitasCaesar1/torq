import { X } from 'lucide-react'
import { Dialog as DialogPrimitive } from 'radix-ui'
import type { ComponentProps, ReactNode } from 'react'
import { Icon } from '@/components/icon'
import { copy } from '@/copy'
import { cn } from '@/lib/utils'
import { Button } from './button'

export const Dialog = DialogPrimitive.Root
export const DialogTrigger = DialogPrimitive.Trigger
export const DialogClose = DialogPrimitive.Close
export const DialogPortal = DialogPrimitive.Portal

/** The scrim has no blur. It fades with its dialog or sheet. */
export const scrimClass = 'motion-scrim fixed inset-0 z-60 bg-scrim'

/**
 * 480 px wide, or 560 for Raise, Stop and Roll back. Radius 14, padding 24, raised fill, the dialog shadow. It grows
 * from 0.96 while fading in, and leaves by shrinking while fading out. The centring uses `translate`, which composes
 * with the keyframes' `transform`.
 */
export const dialogContentClass = [
  'motion-dialog fixed top-1/2 left-1/2 z-60 w-[480px] max-w-[calc(100vw-32px)] -translate-x-1/2 -translate-y-1/2',
  'rounded-14 bg-popover p-6 text-foreground shadow-dialog outline-none',
].join(' ')

export function DialogOverlay({ className, ...props }: ComponentProps<typeof DialogPrimitive.Overlay>) {
  return <DialogPrimitive.Overlay data-slot="dialog-overlay" className={cn(scrimClass, className)} {...props} />
}

/** A 28 × 28 ghost button, 12 px from the top and right. */
export function CloseButton({ className, label = copy.actions.close }: { className?: string; label?: string }) {
  return (
    <DialogPrimitive.Close asChild>
      <Button
        variant="ghost"
        size="icon"
        aria-label={label}
        className={cn('absolute top-3 right-3 size-7 coarse:size-11', className)}
      >
        <Icon icon={X} />
      </Button>
    </DialogPrimitive.Close>
  )
}

export function DialogContent({
  className,
  children,
  size = 'md',
  closeButton = true,
  ...props
}: ComponentProps<typeof DialogPrimitive.Content> & { size?: 'md' | 'lg'; closeButton?: boolean }) {
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        data-raised=""
        className={cn(dialogContentClass, size === 'lg' && 'w-[560px]', className)}
        {...props}
      >
        {children}
        {closeButton ? <CloseButton /> : null}
      </DialogPrimitive.Content>
    </DialogPortal>
  )
}

export function DialogTitle({ className, ...props }: ComponentProps<typeof DialogPrimitive.Title>) {
  return <DialogPrimitive.Title data-slot="dialog-title" className={cn('t-section pr-8', className)} {...props} />
}

export function DialogDescription({ className, ...props }: ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description data-slot="dialog-description" className={cn('mt-4 t-body', className)} {...props} />
  )
}

/** The target line, 4 px under the title: mono 13/20 muted, `01JG8Q2M… · ios/production`. */
export function DialogTarget({ parts, className }: { parts: ReactNode[]; className?: string }) {
  return (
    <p data-slot="dialog-target" className={cn('mono mt-1 text-muted-foreground', className)}>
      {parts.map((part, index) => (
        <span key={index}>
          {index > 0 ? <span className="mx-1.5 font-sans">·</span> : null}
          {part}
        </span>
      ))}
    </p>
  )
}

export function DialogBody({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="dialog-body" className={cn('mt-4 t-body', className)} {...props} />
}

/** The footer is 24 px below, right-aligned, with a gap of 8 and the confirm button on the right. */
export function DialogFooter({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="dialog-footer" className={cn('mt-6 flex justify-end gap-2', className)} {...props} />
}
