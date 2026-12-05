import { DropdownMenu as MenuPrimitive } from 'radix-ui'
import { copy } from '@/copy'
import type { ThemePref } from '@/lib/theme'
import { cn } from '@/lib/utils'

const CHOICES: { value: ThemePref; label: string }[] = [
  { value: 'light', label: copy.account.light },
  { value: 'dark', label: copy.account.dark },
  { value: 'system', label: copy.account.system },
]

/**
 * Light, Dark, System as a toggle group inside a menu: three equal items in a row, as radio items, so the arrow keys
 * move between them and the menu stays open while the theme changes.
 */
export function ThemeChoice({
  value,
  onChange,
  className,
}: {
  value: ThemePref
  onChange: (value: ThemePref) => void
  className?: string
}) {
  return (
    <MenuPrimitive.RadioGroup
      value={value}
      onValueChange={(next) => onChange(next as ThemePref)}
      aria-label={copy.account.theme}
      className={cn('flex h-7 gap-0 rounded-6 bg-track p-0.5', className)}
    >
      {CHOICES.map((choice) => (
        <MenuPrimitive.RadioItem
          key={choice.value}
          value={choice.value}
          onSelect={(event) => event.preventDefault()}
          className={cn(
            'flex h-6 flex-1 cursor-default items-center justify-center rounded-4 text-[12px] leading-4 font-medium text-muted-foreground outline-none',
            'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
            'data-[highlighted]:text-foreground data-[state=checked]:bg-popover data-[state=checked]:text-foreground data-[state=checked]:shadow-[0_0_0_1px_var(--border)]',
          )}
        >
          {choice.label}
        </MenuPrimitive.RadioItem>
      ))}
    </MenuPrimitive.RadioGroup>
  )
}
