import { Tooltip as TooltipPrimitive } from 'radix-ui'
import type { ComponentProps, ReactElement, ReactNode } from 'react'
import { motion } from '@/motion.generated'
import { useCoarse } from '@/lib/platform'
import { cn } from '@/lib/utils'

/** A short delay, then none while another is open. */
export function TooltipProvider(props: ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <TooltipPrimitive.Provider delayDuration={motion.tooltipDelay} skipDelayDuration={motion.tooltipDelay} {...props} />
  )
}

/**
 * Dark in both themes, 12/16, padding 4 8, radius 6, no arrow, offset 6, no motion. Never on touch, where there is
 * no hover to explain a control.
 */
export function Tooltip({
  content,
  children,
  side = 'top',
}: {
  content: ReactNode
  children: ReactElement
  side?: 'top' | 'bottom' | 'left' | 'right'
}) {
  const coarse = useCoarse()
  if (coarse || !content) return children
  return (
    <TooltipPrimitive.Root>
      <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          side={side}
          sideOffset={6}
          className={cn(
            'z-80 max-w-[280px] rounded-6 bg-tip-bg px-2 py-1 text-[12px] leading-4 text-tip-fg shadow-menu',
          )}
        >
          {content}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  )
}
