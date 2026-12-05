import { TriangleAlert } from 'lucide-react'
import { useEffect, useRef, type ReactNode } from 'react'
import { Icon } from '@/components/icon'
import { AlertDialog, AlertDialogContent, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogTarget, DialogTitle } from '@/components/ui/dialog'
import { Sheet, SheetContent, SheetFooter, SheetHandle, SheetTitle } from '@/components/ui/sheet'
import { Tooltip } from '@/components/ui/tooltip'
import { copy } from '@/copy'
import { useIsPhone } from '@/lib/platform'

/** The estimate sentence's id: what a layer's `aria-describedby` points at. */
const ESTIMATE_ID = 'action-estimate'

export interface Confirm {
  label: string
  busyLabel: string
  /** `danger-solid` for Stop and Roll back; `primary` (blue) for every other action. */
  variant?: 'primary' | 'danger-solid'
  onClick: () => void
  /** Disabled stays focusable, with `aria-disabled`, and keeps its tooltip. */
  disabled?: boolean
  tooltip?: string
  className?: string
}

/**
 * One change's confirmation: a dialog from 640 px and a bottom sheet under it, the same words in both
 * (docs/designs/dashboard.md, Dialogs and changes).
 *
 *  - Raise and the larger ones are 560 px wide (`size="lg"`), the others 480. Both kinds have the 28 px close button;
 *    an `alert` dialog also ignores a click outside.
 *  - `focus` is the first thing focused: Pause starts on its confirm button so Enter confirms, every other layer on
 *    `Cancel`.
 *  - In flight nothing can dismiss the layer. On a phone, once the sheet's input has text (`typed`), only Cancel closes
 *    it: dragging, Escape and a click outside do nothing.
 *  - A screen reader reads the estimate sentence as the layer's description (`described`), not the controls around it.
 *  - A sheet stacks its buttons full width, 12 px apart, with the button that sat in the ActionBar's box at the bottom:
 *    the confirm for Pause, Unpause, Raise and Re-enable, and `Cancel` for Stop and Roll back.
 */
export function ActionLayer({
  open,
  onOpenChange,
  title,
  target,
  size = 'md',
  kind = 'alert',
  focus = 'cancel',
  cancelBottom = false,
  busy,
  typed = false,
  failure,
  confirm,
  cancelLabel = copy.actions.cancel,
  described = true,
  onCloseAutoFocus,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  target: ReactNode[]
  size?: 'md' | 'lg'
  kind?: 'dialog' | 'alert'
  focus?: 'cancel' | 'confirm'
  cancelBottom?: boolean
  busy: boolean
  typed?: boolean
  /** "Couldn't pause. The server answered with 503." in a critical row above the buttons. */
  failure?: string | null
  confirm: Confirm
  cancelLabel?: string
  /** False when the layer holds no `<Estimate>` to describe it. */
  described?: boolean
  onCloseAutoFocus?: (event: Event) => void
  children: ReactNode
}) {
  const phone = useIsPhone()
  const cancel = useRef<HTMLButtonElement | null>(null)
  const confirmRef = useRef<HTMLButtonElement | null>(null)
  const sheetLocked = phone && typed
  const locked = busy || sheetLocked

  const change = (next: boolean) => {
    if (!next && busy) return
    onOpenChange(next)
  }
  const keep = (event: Event) => {
    if (locked) event.preventDefault()
  }
  const focusFirst = (event: Event) => {
    event.preventDefault()
    ;(focus === 'confirm' ? confirmRef : cancel).current?.focus({ preventScroll: true })
  }
  const content = {
    'aria-describedby': described ? ESTIMATE_ID : undefined,
    onOpenAutoFocus: focusFirst,
    onCloseAutoFocus,
    onEscapeKeyDown: keep,
    onPointerDownOutside: keep,
    onInteractOutside: keep,
  }

  // Under a sheet the page's ActionBar keeps only its primary box: the sheet's button lands exactly there.
  useEffect(() => {
    if (!open || !phone) return
    document.documentElement.setAttribute('data-layer', '')
    return () => document.documentElement.removeAttribute('data-layer')
  }, [open, phone])

  const cancelButton = (
    <Button
      ref={cancel}
      variant={phone ? 'ghost' : 'secondary'}
      size={phone ? 'lg' : 'default'}
      disabled={busy}
      onClick={() => change(false)}
    >
      {cancelLabel}
    </Button>
  )
  const confirmButton = (
    <Tooltip content={confirm.tooltip}>
      <Button
        ref={confirmRef}
        variant={confirm.variant ?? 'primary'}
        size={phone ? 'lg' : 'default'}
        disabled={confirm.disabled}
        busy={busy}
        busyLabel={confirm.busyLabel}
        onClick={confirm.onClick}
        className={confirm.className}
        data-slot="confirm"
        data-box="action"
      >
        {confirm.label}
      </Button>
    </Tooltip>
  )

  const failureRow = failure ? (
    <p
      role="alert"
      className="t-cell mt-4 flex items-start gap-2 rounded-6 border border-crit-border bg-crit-tint px-3 py-2 text-crit-text"
    >
      <span className="mt-0.5 flex-none text-crit-icon">
        <Icon icon={TriangleAlert} />
      </span>
      <span className="min-w-0">{failure}</span>
    </p>
  ) : null

  if (phone) {
    return (
      <Sheet open={open} onOpenChange={change}>
        <SheetContent
          side="bottom"
          draggable={!locked}
          onOpenChange={change}
          className="pb-[max(8px,env(safe-area-inset-bottom))]"
          {...content}
        >
          <SheetHandle />
          <SheetTitle>{title}</SheetTitle>
          <DialogTarget parts={target} />
          <div className="mt-4 t-body">{children}</div>
          {failureRow}
          <SheetFooter className="sticky bottom-0 mt-4 gap-3 bg-popover shadow-[0_max(8px,env(safe-area-inset-bottom))_0_0_var(--popover)]">
            {cancelBottom ? (
              <>
                {confirmButton}
                {cancelButton}
              </>
            ) : (
              <>
                {cancelButton}
                {confirmButton}
              </>
            )}
          </SheetFooter>
        </SheetContent>
      </Sheet>
    )
  }

  const footer = (
    <DialogFooter>
      {cancelButton}
      {confirmButton}
    </DialogFooter>
  )

  if (kind === 'dialog') {
    return (
      <Dialog open={open} onOpenChange={change}>
        <DialogContent size={size} closeButton={!busy} {...content}>
          <DialogTitle>{title}</DialogTitle>
          <DialogTarget parts={target} />
          <div className="mt-4 t-body">{children}</div>
          {failureRow}
          {footer}
        </DialogContent>
      </Dialog>
    )
  }
  return (
    <AlertDialog open={open} onOpenChange={change}>
      <AlertDialogContent size={size} closeButton={!busy} {...content}>
        <AlertDialogTitle className="pr-8">{title}</AlertDialogTitle>
        <DialogTarget parts={target} />
        <div className="mt-4 t-body">{children}</div>
        {failureRow}
        {footer}
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** The estimate and its footnote: the sentence in 14/20, the footnote 8 px under it in 12/16 muted. */
export function Estimate({ children, footnote }: { children: ReactNode; footnote?: ReactNode }) {
  return (
    <div data-slot="estimate">
      <p id={ESTIMATE_ID} className="t-body">
        {children}
      </p>
      {footnote ? <p className="t-secondary mt-2">{footnote}</p> : null}
    </div>
  )
}
