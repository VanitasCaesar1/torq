import { Slot } from 'radix-ui'
import { cva, type VariantProps } from 'class-variance-authority'
import type { ComponentProps, MouseEvent } from 'react'
import { cn } from '@/lib/utils'
import { Spinner } from './spinner'

/**
 * 32 px high, 44 under a coarse pointer. Padding 0 12, or 0 12 0 10 with an icon first. Pressed sinks to 0.97 over
 * --dur-fast and returns over --dur-base; under reduced motion it becomes a tint. A disabled button stays focusable
 * with aria-disabled, so it can keep its tooltip. Inside a raised layer (dialog, sheet, menu) its fill is the track.
 */
export const buttonVariants = cva(
  [
    't-button coarse:t-button-touch inline-flex h-8 coarse:h-11 shrink-0 items-center justify-center gap-1.5',
    'rounded-6 border border-transparent px-3 whitespace-nowrap select-none no-underline hover:no-underline',
    'has-[>svg:first-child]:pl-2.5 [&>svg]:translate-y-[0.5px]',
    'transition-transform duration-(--dur-base) ease-(--ease-enter)',
    'active:scale-(--press-scale) active:duration-(--dur-fast) motion-reduce:active:scale-100',
    'aria-disabled:cursor-not-allowed aria-disabled:border-transparent aria-disabled:bg-muted aria-disabled:text-disabled',
    'aria-disabled:scale-100 [[data-raised]_&]:aria-disabled:bg-track',
    'aria-busy:cursor-progress',
  ],
  {
    variants: {
      variant: {
        primary: [
          'bg-primary text-primary-foreground hover:bg-primary-hover active:bg-primary-pressed',
          'focus-visible:shadow-[0_0_0_2px_var(--background)]',
        ],
        secondary: 'border-rule-strong bg-card text-foreground hover:bg-accent active:bg-muted',
        ghost: 'text-muted-foreground hover:bg-accent hover:text-foreground active:bg-muted active:text-foreground',
        link: 'text-link',
        danger: 'border-crit-icon bg-card text-crit-text hover:bg-crit-tint active:bg-crit-tint',
        'danger-solid':
          'bg-destructive text-destructive-foreground hover:bg-destructive-hover active:bg-destructive-pressed',
      },
      size: {
        default: '',
        sm: 'h-7 coarse:h-11 px-2.5 text-[12px] leading-4',
        icon: 'w-8 coarse:w-11 px-0 has-[>svg:first-child]:pl-0',
        lg: 'h-12 coarse:h-12 t-button-touch px-4',
      },
    },
    defaultVariants: { variant: 'secondary', size: 'default' },
  },
)

type ButtonProps = ComponentProps<'button'> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
    /** Keeps the button focusable, with `aria-disabled`, and stops its click. */
    disabled?: boolean
    /** In flight: a spinner replaces the icon, the label becomes `busyLabel` ("Pausing…"), and the width holds. */
    busy?: boolean
    busyLabel?: string
  }

export function Button({
  className,
  variant,
  size,
  asChild,
  disabled,
  busy,
  busyLabel,
  onClick,
  children,
  ...props
}: ButtonProps) {
  const Comp = asChild ? Slot.Root : 'button'
  const inert = disabled || busy
  const guard = (event: MouseEvent<HTMLButtonElement>) => {
    if (inert) event.preventDefault()
    else onClick?.(event)
  }
  // The two labels share one grid cell, so the button is as wide as the longer of them, with nothing measured.
  const content =
    busyLabel === undefined || asChild ? (
      children
    ) : (
      <span className="inline-grid justify-items-center">
        <span className={cn('col-start-1 row-start-1', busy && 'invisible')}>{children}</span>
        <span className={cn('col-start-1 row-start-1', !busy && 'invisible')} aria-hidden={!busy}>
          {busyLabel}
        </span>
      </span>
    )
  return (
    <Comp
      data-slot="button"
      type={asChild ? undefined : 'button'}
      className={cn(buttonVariants({ variant, size }), className)}
      aria-disabled={disabled || undefined}
      aria-busy={busy || undefined}
      onClick={guard}
      {...props}
    >
      {asChild ? (
        content
      ) : (
        <>
          {busy ? <Spinner /> : null}
          {content}
        </>
      )}
    </Comp>
  )
}
