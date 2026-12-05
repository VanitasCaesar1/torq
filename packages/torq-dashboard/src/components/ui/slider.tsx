import { Slider as SliderPrimitive } from 'radix-ui'
import type { ComponentProps } from 'react'
import { cn } from '@/lib/utils'

/**
 * A 6 px track with a 20 px thumb. `floor` is the part that can't be chosen (a rollout never goes down): its share of
 * the track is hatched, and the value can't go below it, with the keyboard or by dragging. The thumb presses like a
 * button.
 */
export function Slider({
  className,
  floor = 0,
  min = 0,
  max = 100,
  value,
  onValueChange,
  'aria-label': ariaLabel,
  valueText,
  ...props
}: Omit<ComponentProps<typeof SliderPrimitive.Root>, 'value' | 'onValueChange'> & {
  floor?: number
  value: number
  onValueChange: (value: number) => void
  /** What a screen reader says for the value, such as "50%, about 2,300 more devices". */
  valueText?: string
}) {
  const share = ((floor - min) / (max - min)) * 100
  return (
    <SliderPrimitive.Root
      data-slot="slider"
      min={min}
      max={max}
      value={[value]}
      onValueChange={([next]) => onValueChange(Math.max(floor, next ?? floor))}
      className={cn('relative flex h-5 w-full touch-none items-center select-none', className)}
      {...props}
    >
      <SliderPrimitive.Track className="relative h-1.5 grow overflow-hidden rounded-[3px] bg-track">
        <span aria-hidden="true" className="hatch absolute inset-y-0 left-0" style={{ width: `${share}%` }} />
        <span
          aria-hidden="true"
          className="absolute inset-y-0 bg-primary"
          style={{ left: `${share}%`, width: `${((value - floor) / (max - min)) * 100}%` }}
        />
      </SliderPrimitive.Track>
      <SliderPrimitive.Thumb
        aria-label={ariaLabel}
        aria-valuemin={floor}
        aria-valuetext={valueText}
        className={cn(
          'block size-5 rounded-[10px] border border-rule-strong bg-popover shadow-menu',
          'transition-transform duration-(--dur-base) ease-(--ease-enter) active:scale-(--press-scale) active:duration-(--dur-fast) motion-reduce:active:scale-100',
        )}
      />
    </SliderPrimitive.Root>
  )
}
