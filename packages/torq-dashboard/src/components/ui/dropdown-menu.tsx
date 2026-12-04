import { Check } from 'lucide-react'
import { DropdownMenu as DropdownMenuPrimitive } from 'radix-ui'
import type { ComponentProps, ReactNode } from 'react'
import { Icon } from '@/components/icon'
import { cn } from '@/lib/utils'

export const DropdownMenu = DropdownMenuPrimitive.Root
export const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger
export const DropdownMenuRadioGroup = DropdownMenuPrimitive.RadioGroup

/** Menus and popovers: radius 8, padding 4, the menu shadow, min width 200, growing from their trigger. */
export const floatingClass =
  'motion-menu z-70 min-w-[200px] rounded-8 bg-popover p-1 text-foreground shadow-menu outline-none [contain:layout]'

export function DropdownMenuContent({
  className,
  sideOffset = 6,
  align = 'start',
  ...props
}: ComponentProps<typeof DropdownMenuPrimitive.Content>) {
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Content
        data-slot="dropdown-menu-content"
        data-raised=""
        sideOffset={sideOffset}
        align={align}
        className={cn(
          floatingClass,
          'max-h-(--radix-dropdown-menu-content-available-height) overflow-y-auto',
          className,
        )}
        {...props}
      />
    </DropdownMenuPrimitive.Portal>
  )
}

/** Items are 32 px high (44 coarse), padding 0 8, radius 4, 13/20. The highlight uses the hover-on-raised token. */
export const menuItemClass = [
  't-cell flex h-8 coarse:h-11 cursor-default items-center gap-2 rounded-4 px-2 whitespace-nowrap text-foreground outline-none select-none',
  'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
  'data-[highlighted]:bg-hover-raised data-[disabled]:pointer-events-none data-[disabled]:text-disabled',
  '[&>svg]:text-muted-foreground data-[variant=destructive]:text-crit-text data-[variant=destructive]:[&>svg]:text-crit-icon',
].join(' ')

export function DropdownMenuItem({
  className,
  variant,
  ...props
}: ComponentProps<typeof DropdownMenuPrimitive.Item> & { variant?: 'destructive' }) {
  return (
    <DropdownMenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-variant={variant}
      className={cn(menuItemClass, className)}
      {...props}
    />
  )
}

/** A row with a switch on its right: choosing it toggles and the menu stays open. */
export function DropdownMenuCheckboxItem({
  className,
  children,
  ...props
}: ComponentProps<typeof DropdownMenuPrimitive.CheckboxItem>) {
  return (
    <DropdownMenuPrimitive.CheckboxItem
      data-slot="dropdown-menu-checkbox-item"
      onSelect={(event) => event.preventDefault()}
      className={cn(menuItemClass, 'justify-between', className)}
      {...props}
    >
      {children}
    </DropdownMenuPrimitive.CheckboxItem>
  )
}

/** A choice marked by a 12 px check on the right, left of a `badge` when it has one: the switcher's rows. */
export function DropdownMenuRadioItem({
  className,
  children,
  badge,
  ...props
}: ComponentProps<typeof DropdownMenuPrimitive.RadioItem> & { badge?: ReactNode }) {
  return (
    <DropdownMenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-item"
      className={cn(menuItemClass, className)}
      {...props}
    >
      <span className="min-w-0 flex-1 truncate-1">{children}</span>
      <span className="flex size-3 items-center justify-center">
        <DropdownMenuPrimitive.ItemIndicator>
          <Icon icon={Check} size={12} />
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {badge}
    </DropdownMenuPrimitive.RadioItem>
  )
}

/** A 1 px rule with a 4 px margin. There are no group labels in capitals. */
export function DropdownMenuSeparator({ className, ...props }: ComponentProps<typeof DropdownMenuPrimitive.Separator>) {
  return (
    <DropdownMenuPrimitive.Separator
      data-slot="dropdown-menu-separator"
      className={cn('my-1 h-px bg-border', className)}
      {...props}
    />
  )
}

/** Words that sit in a menu without being an item: a name and role, a label above a group. */
export function DropdownMenuLabel({ className, ...props }: ComponentProps<typeof DropdownMenuPrimitive.Label>) {
  return (
    <DropdownMenuPrimitive.Label
      data-slot="dropdown-menu-label"
      className={cn('px-2 pt-1 pb-2', className)}
      {...props}
    />
  )
}
