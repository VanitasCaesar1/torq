import { Keyboard, KeyRound, LogOut, Terminal } from 'lucide-react'
import { Icon } from '@/components/icon'
import { Initials } from '@/components/initials'
import { Link } from '@/components/link'
import { ThemeChoice } from '@/components/theme-choice'
import { Kbd } from '@/components/ui/kbd'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Switch } from '@/components/ui/switch'
import { Tooltip } from '@/components/ui/tooltip'
import { copy } from '@/copy'
import { useThemePref } from '@/lib/theme'

export type Member = { name: string; role: keyof typeof copy.account.roles }

/** Each item appears in the change that ships its screen, so the console passes only the ones that exist. */
export type AccountItems = { shortcuts?: boolean; passkeys?: boolean; tokens?: boolean }

/**
 * The account menu opens from a 28 px Initials button: 240 px wide, below the button, right-aligned, 8 px offset. The
 * header (name 13/20 500, role 12/16 muted), a separator, the Theme choice, a separator, the items at 32 px each with a
 * 16 px icon, a separator, then Sign out. On touch the two shortcut rows are left out.
 */
export function AccountMenu({
  member,
  shortcuts = true,
  onShortcutsChange,
  onOpenShortcuts,
  onSignOut,
  defaultOpen,
  items = { shortcuts: true, passkeys: true, tokens: true },
  offline,
}: {
  items?: AccountItems
  /** While offline, Sign out is a write that can't be made: it stays focusable, with its tooltip. */
  offline?: boolean
  member: Member
  shortcuts?: boolean
  onShortcutsChange?: (on: boolean) => void
  onOpenShortcuts?: () => void
  onSignOut?: () => void
  defaultOpen?: boolean
}) {
  const [pref, setPref] = useThemePref()
  return (
    <DropdownMenu defaultOpen={defaultOpen}>
      <DropdownMenuTrigger
        aria-label={copy.nav.account}
        className="flex size-7 items-center justify-center rounded-[14px] coarse:size-11 coarse:rounded-6"
      >
        <Initials name={member.name} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={8} className="w-60">
        <div className="px-2 pt-1 pb-2">
          <div className="t-cell font-medium">{member.name}</div>
          <div className="t-secondary">{copy.account.roles[member.role]}</div>
        </div>
        <DropdownMenuSeparator />
        <div className="px-2 py-1">
          <ThemeChoice value={pref} onChange={setPref} />
        </div>
        <DropdownMenuSeparator />
        {items.shortcuts ? (
          <>
            <DropdownMenuItem className="coarse:hidden" onSelect={onOpenShortcuts}>
              <Icon icon={Keyboard} />
              {copy.account.keyboardShortcuts}
              <Kbd className="ml-auto">?</Kbd>
            </DropdownMenuItem>
            <DropdownMenuCheckboxItem
              className="coarse:hidden"
              checked={shortcuts}
              onCheckedChange={onShortcutsChange}
              aria-label={copy.account.shortcuts}
            >
              <span className="text-foreground">{copy.account.shortcuts}</span>
              <Switch tabIndex={-1} checked={shortcuts} aria-hidden="true" className="pointer-events-none" />
            </DropdownMenuCheckboxItem>
          </>
        ) : null}
        {items.passkeys ? (
          <DropdownMenuItem asChild>
            <Link href="/settings/passkeys">
              <Icon icon={KeyRound} />
              {copy.account.passkeys}
            </Link>
          </DropdownMenuItem>
        ) : null}
        {items.tokens ? (
          <DropdownMenuItem asChild>
            <Link href="/settings/tokens">
              <Icon icon={Terminal} />
              {copy.account.tokens}
            </Link>
          </DropdownMenuItem>
        ) : null}
        {items.shortcuts || items.passkeys || items.tokens ? <DropdownMenuSeparator /> : null}
        <Tooltip content={offline ? copy.errors.offlineTooltip : null} side="left">
          <DropdownMenuItem
            aria-disabled={offline || undefined}
            onSelect={(event) => {
              if (offline) return event.preventDefault()
              onSignOut?.()
            }}
            className={offline ? 'text-disabled' : undefined}
          >
            <Icon icon={LogOut} />
            {copy.actions.signOut}
          </DropdownMenuItem>
        </Tooltip>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
