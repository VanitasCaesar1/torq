import { Menu, X } from 'lucide-react'
import { useState } from 'react'
import { Icon } from '@/components/icon'
import { Initials } from '@/components/initials'
import { Link } from '@/components/link'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Button } from '@/components/ui/button'
import { CountBadge } from '@/components/ui/badge'
import { Separator } from '@/components/ui/separator'
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { copy } from '@/copy'
import { setPref, useThemePref, type ThemePref } from '@/lib/theme'
import { cn } from '@/lib/utils'
import type { Member } from './account-menu'

export type NavId = 'projects' | 'inbox' | 'feedback' | 'announcements' | 'notifications' | 'settings'

const row =
  't-button-touch relative flex h-12 items-center justify-between px-4 text-muted-foreground hover:no-underline'

/**
 * Under 640 px the top bar folds into a menu: a full-height sheet from the right, `min(320px, 100vw - 56px)` wide, with
 * 48 px rows. The header (56 px) has the member's Initials, name and role, and a 44 × 44 close button. Rows: Projects,
 * Inbox (with its count), Feedback, Announcements, Notifications (only where notifications are on), Settings. The current page is foreground with a 2 px accent line on
 * its left edge. Then a Theme row, then Passkeys, Tokens and Sign out. The foot shows the console's host in mono.
 * Focus moves to the close button. Escape, the scrim, the close button and choosing a row close it. It has no drag.
 */
export function PhoneMenu({
  member,
  active,
  links,
  inboxCount,
  inboxHasAlert = false,
  host,
  defaultOpen,
  items = { passkeys: true, tokens: true },
  onSignOut,
  offline,
}: {
  items?: { passkeys?: boolean; tokens?: boolean }
  onSignOut?: () => void
  offline?: boolean
  member?: Member
  active?: NavId
  links: { id: NavId; label: string; href: string }[]
  inboxCount: number
  /** The Inbox count is critical only when an open item is an alert. */
  inboxHasAlert?: boolean
  host?: string
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen ?? false)
  const [pref] = useThemePref()
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={copy.nav.openMenu} className="size-11 text-muted-foreground">
          <Icon icon={Menu} size={20} />
        </Button>
      </SheetTrigger>
      <SheetContent
        side="right"
        onOpenChange={setOpen}
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          ;(event.currentTarget as HTMLElement).querySelector<HTMLElement>('[data-close]')?.focus()
        }}
      >
        <SheetTitle className="sr-only">{copy.nav.menu}</SheetTitle>
        <SheetDescription className="sr-only">{copy.nav.main}</SheetDescription>
        <div className="mt-[env(safe-area-inset-top)] flex h-14 flex-none items-center gap-2.5 pr-1 pl-4">
          {member ? (
            <>
              <Initials name={member.name} />
              <div className="t-secondary min-w-0 flex-1">
                <div className="t-cell truncate-1 font-medium text-foreground">{member.name}</div>
                {copy.account.roles[member.role]}
              </div>
            </>
          ) : (
            <div className="flex-1" />
          )}
          <SheetClose asChild>
            <Button data-close variant="ghost" size="icon" aria-label={copy.actions.closeMenu} className="size-11">
              <Icon icon={X} size={20} />
            </Button>
          </SheetClose>
        </div>
        <nav aria-label={copy.nav.main} className="flex flex-col">
          {links.map((link) => (
            <SheetClose asChild key={link.id}>
              <Link
                href={link.href}
                aria-current={active === link.id ? 'page' : undefined}
                className={cn(
                  row,
                  active === link.id &&
                    'text-foreground before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-primary before:content-[""]',
                )}
              >
                {link.label}
                {link.id === 'inbox' ? (
                  <CountBadge count={inboxCount} tone={inboxHasAlert ? 'crit' : 'neutral'} />
                ) : null}
              </Link>
            </SheetClose>
          ))}
        </nav>
        <Separator className="my-1" />
        <div className={cn(row, 'text-foreground')}>
          <span className="text-muted-foreground">{copy.account.theme}</span>
          <ToggleGroup
            value={pref}
            onValueChange={(next) => setPref(next as ThemePref)}
            aria-label={copy.account.theme}
            className="h-9"
          >
            <ToggleGroupItem value="light" className="h-8">
              {copy.account.light}
            </ToggleGroupItem>
            <ToggleGroupItem value="dark" className="h-8">
              {copy.account.dark}
            </ToggleGroupItem>
            <ToggleGroupItem value="system" className="h-8">
              {copy.account.system}
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
        <Separator className="my-1" />
        {member ? (
          <>
            {items.passkeys ? (
              <SheetClose asChild>
                <Link href="/settings/passkeys" className={row}>
                  {copy.account.passkeys}
                </Link>
              </SheetClose>
            ) : null}
            {items.tokens ? (
              <SheetClose asChild>
                <Link href="/settings/tokens" className={row}>
                  {copy.account.tokens}
                </Link>
              </SheetClose>
            ) : null}
            <button
              type="button"
              aria-disabled={offline || undefined}
              title={offline ? copy.errors.offlineTooltip : undefined}
              className={cn(row, 'w-full text-left', offline && 'text-disabled')}
              onClick={() => {
                if (!offline) onSignOut?.()
              }}
            >
              {copy.actions.signOut}
            </button>
          </>
        ) : null}
        {host ? (
          <div className="mono-12 mt-auto p-4 pb-[max(16px,env(safe-area-inset-bottom))] text-subtle">{host}</div>
        ) : null}
      </SheetContent>
    </Sheet>
  )
}
