import { X } from 'lucide-react'
import { Dialog as DialogPrimitive } from 'radix-ui'
import { createContext, useContext, useRef, type ComponentProps, type RefObject } from 'react'
import { Icon } from '@/components/icon'
import { copy } from '@/copy'
import { useReducedMotion } from '@/lib/platform'
import { useKeyboardInset } from '@/lib/viewport'
import { cn } from '@/lib/utils'
import { Button } from './button'
import { scrimClass } from './dialog'
import { useSheetDrag } from './sheet-drag'

export const Sheet = DialogPrimitive.Root
export const SheetTrigger = DialogPrimitive.Trigger
export const SheetClose = DialogPrimitive.Close

type SheetState = {
  sheet: RefObject<HTMLDivElement | null>
  scrim: RefObject<HTMLDivElement | null>
  /** False while an action is in flight, or once the sheet's input has text. */
  draggable: boolean
  close: () => void
}
const SheetContext = createContext<SheetState | null>(null)

/**
 * A bottom sheet (under 640 px, in place of a dialog) or a sheet from the right (the phone menu). The bottom sheet
 * rises from the edge with no fade, has top radius 14, a 36 × 4 handle in a 24 px hit area, padding 20 16, and
 * `max(16px, env(safe-area-inset-bottom))` below. Its fill extends 16 px under the screen, so no gap shows when it
 * is dragged up. The right sheet is `100dvh` high, `min(320px, 100vw - 56px)` wide, with square corners and no drag.
 * A bottom sheet follows `visualViewport` (`--kb`, `--vvh`), so an on-screen keyboard doesn't cover its buttons.
 */
export function SheetContent({
  className,
  children,
  side = 'bottom',
  draggable = true,
  onOpenChange,
  ...props
}: ComponentProps<typeof DialogPrimitive.Content> & {
  side?: 'bottom' | 'right'
  draggable?: boolean
  onOpenChange: (open: boolean) => void
}) {
  const sheet = useRef<HTMLDivElement | null>(null)
  const scrim = useRef<HTMLDivElement | null>(null)
  const state: SheetState = { sheet, scrim, draggable, close: () => onOpenChange(false) }
  useKeyboardInset(side === 'bottom')
  return (
    <SheetContext.Provider value={state}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay ref={scrim} data-slot="sheet-overlay" className={scrimClass} />
        <DialogPrimitive.Content
          ref={sheet}
          data-slot="sheet-content"
          data-side={side}
          data-raised=""
          className={cn(
            'fixed z-60 bg-popover text-foreground shadow-dialog outline-none [contain:layout]',
            side === 'bottom' &&
              'motion-sheet-bottom inset-x-0 bottom-[var(--kb,0px)] max-h-[min(85dvh,calc(var(--vvh,100dvh)-16px))] overflow-y-auto overscroll-contain rounded-t-14 px-4 pt-5 pb-[max(16px,env(safe-area-inset-bottom))] after:absolute after:inset-x-0 after:top-full after:h-4 after:bg-popover after:content-[""]',
            side === 'right' &&
              'motion-sheet-right inset-y-0 right-0 flex h-dvh w-[min(320px,calc(100vw-56px))] flex-col overscroll-contain',
            className,
          )}
          {...props}
        >
          {children}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </SheetContext.Provider>
  )
}

/** The drag handle: 36 × 4, radius 2, rule-strong, in a 24 px hit area that takes no scroll. In the track colour, it can't drag. */
export function SheetHandle() {
  const ctx = useContext(SheetContext)
  const reducedMotion = useReducedMotion()
  const handlers = useSheetDrag({
    sheet: ctx?.sheet ?? { current: null },
    scrim: ctx?.scrim ?? { current: null },
    enabled: ctx?.draggable ?? false,
    onClose: () => ctx?.close(),
    reducedMotion,
  })
  return (
    <div
      data-slot="sheet-handle"
      aria-hidden="true"
      className="relative -mt-3 flex h-6 touch-none items-center justify-center"
      {...handlers}
    >
      <span className={cn('block h-1 w-9 rounded-[2px]', ctx?.draggable ? 'bg-rule-strong' : 'bg-track')} />
    </div>
  )
}

export function SheetTitle({ className, ...props }: ComponentProps<typeof DialogPrimitive.Title>) {
  return <DialogPrimitive.Title data-slot="sheet-title" className={cn('t-section', className)} {...props} />
}

export function SheetDescription({ className, ...props }: ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description data-slot="sheet-description" className={cn('mt-4 t-body', className)} {...props} />
  )
}

/** Full-width 48 px buttons, stacked, with the confirm button at the bottom, where the action bar's button was. */
export function SheetFooter({ className, ...props }: ComponentProps<'div'>) {
  return <div data-slot="sheet-footer" className={cn('mt-6 flex flex-col gap-2 [&>*]:w-full', className)} {...props} />
}

export function SheetCloseButton({ className }: { className?: string }) {
  return (
    <DialogPrimitive.Close asChild>
      <Button variant="ghost" size="icon" aria-label={copy.actions.closeMenu} className={cn('size-11', className)}>
        <Icon icon={X} size={20} />
      </Button>
    </DialogPrimitive.Close>
  )
}
