import { Switch as SwitchPrimitive } from 'radix-ui'
import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'

/** A 32 × 18 track with a 14 px thumb that slides over --dur-fast. Off: the control border. On: the accent. */
export function Switch({ className, ...props }: ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        'peer relative inline-flex h-[18px] w-8 shrink-0 items-center rounded-[10px] bg-track',
        'data-[state=checked]:bg-primary',
        'dark:data-[state=unchecked]:shadow-[inset_0_0_0_1px_var(--tq-rule-strong)]',
        'disabled:cursor-not-allowed disabled:opacity-100 aria-disabled:cursor-not-allowed',
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        className={cn(
          'pointer-events-none block size-3.5 translate-x-0.5 rounded-[8px] bg-popover',
          'transition-transform duration-(--dur-fast) ease-(--ease-enter) data-[state=checked]:translate-x-4',
        )}
      />
    </SwitchPrimitive.Root>
  )
}
