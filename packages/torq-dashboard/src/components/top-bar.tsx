import { Inbox } from 'lucide-react'
import { Fragment } from 'react'
import { AccountMenu, type AccountItems, type Member } from '@/components/account-menu'
import { Icon } from '@/components/icon'
import { Link } from '@/components/link'
import { Logo } from '@/components/logo'
import { PhoneMenu, type NavId } from '@/components/phone-menu'
import { ProjectSwitcher, type ProjectOption } from '@/components/project-switcher'
import { CountBadge } from '@/components/ui/badge'
import { copy } from '@/copy'
import { cn } from '@/lib/utils'

export type TrailPart = { label: string; href: string; mono?: boolean }
export type TopBarLink = { id: Exclude<NavId, 'projects'>; href: string }

const LABELS: Record<NavId, string> = {
  projects: copy.nav.projects,
  inbox: copy.nav.inbox,
  feedback: copy.nav.feedback,
  announcements: copy.nav.announcements,
  notifications: copy.nav.notifications,
  settings: copy.nav.settings,
}

/**
 * The top bar is 48 px high and sticky below the safe area, with a 1 px bottom rule and the blurred page fill. The
 * column inside is 1,280 px wide with padding 0 24 (0 16 under 640 px).
 *  - Left: the real wordmark (20 px high, a link to `/`, labelled "Projects"), a 12° separator, the project switcher,
 *    and the trail: `TORQ / my-app ⌄ / ios/production / 01JG8Q2M…`, each part a link, the id in mono.
 *  - Right: text links in 13/20 500 muted, each in a 48 px hit area, 20 px apart. The active link is foreground, with a
 *    2 px accent line on the bar's bottom rule. Each link appears in the PR that ships its screen. Then the account
 *    menu.
 *  - Under 640 px: the wordmark, the switcher, an Inbox icon button (44 × 44, the count at its top right) and a menu
 *    button. The trail is hidden: the page starts with a back link instead.
 * With no member, the bar is the wordmark alone (the quiet screens, and the console before sign-in ships).
 */
export function TopBar({
  switcher,
  trail = [],
  links = [],
  active,
  inboxCount = 0,
  inboxHasAlert = false,
  member,
  host,
  preview,
  accountItems,
  shortcuts,
  onShortcutsChange,
  onOpenShortcuts,
  onSignOut,
  offline,
}: {
  /** The account menu's shortcut rows: whether single-key shortcuts are on, turning them off, and opening the list. */
  shortcuts?: boolean
  onShortcutsChange?: (on: boolean) => void
  onOpenShortcuts?: () => void
  /** The account menu's optional items. The kit shows them all; the console passes the ones that exist. */
  accountItems?: AccountItems
  onSignOut?: () => void
  offline?: boolean
  switcher?: { current: string | null; projects: ProjectOption[]; onSelect?: (id: string | null) => void }
  trail?: TrailPart[]
  links?: TopBarLink[]
  active?: NavId
  inboxCount?: number
  inboxHasAlert?: boolean
  member?: Member
  host?: string
  /** Draws the bar in flow (not sticky), for the kit. */
  preview?: boolean
}) {
  const nav = [
    { id: 'projects' as const, label: LABELS.projects, href: '/' },
    ...links.map((l) => ({ ...l, label: LABELS[l.id] })),
  ]
  const inbox = links.find((l) => l.id === 'inbox')
  return (
    <header data-slot="top-bar" className={cn('topbar no-print', preview && 'static')}>
      <div className="topbar-in">
        <Link href="/" className="mark-link" aria-label={copy.nav.projects}>
          <Logo />
        </Link>
        {switcher ? (
          <>
            <span className="sep-lean" aria-hidden="true" />
            <ProjectSwitcher {...switcher} />
          </>
        ) : null}
        {trail.length > 0 ? (
          <nav
            aria-label="Breadcrumb"
            className="t-button hidden min-w-0 items-center whitespace-nowrap text-muted-foreground sm:flex"
          >
            {trail.map((part, index) => (
              <Fragment key={part.href}>
                <span className={cn('sep-lean !mx-2', index === 0 && '!ml-0')} aria-hidden="true" />
                <Link
                  href={part.href}
                  aria-current={index === trail.length - 1 ? 'page' : undefined}
                  className={cn(
                    'truncate-1 hover:text-foreground',
                    part.mono && 'mono-12',
                    index === trail.length - 1 ? 'text-foreground' : 'font-normal',
                  )}
                >
                  {part.label}
                </Link>
              </Fragment>
            ))}
          </nav>
        ) : null}
        {links.length > 0 ? (
          <nav aria-label={copy.nav.main} className="toplinks">
            {links.map((link) => (
              <Link
                key={link.id}
                href={link.href}
                className="toplink"
                aria-current={active === link.id ? 'page' : undefined}
              >
                {LABELS[link.id]}
                {link.id === 'inbox' ? (
                  <CountBadge count={inboxCount} tone={inboxHasAlert ? 'crit' : 'neutral'} />
                ) : null}
              </Link>
            ))}
          </nav>
        ) : null}
        {member ? (
          <div className={cn('flex items-center', links.length === 0 ? 'ml-auto' : 'ml-5', 'max-sm:hidden')}>
            <AccountMenu
              member={member}
              items={accountItems}
              shortcuts={shortcuts}
              onShortcutsChange={onShortcutsChange}
              onOpenShortcuts={onOpenShortcuts}
              onSignOut={onSignOut}
              offline={offline}
            />
          </div>
        ) : null}
        {links.length > 0 || member ? (
          <div className="topbar-phone">
            {inbox ? (
              <Link
                href={inbox.href}
                aria-label={copy.nav.inboxOpen(inboxCount)}
                className="relative flex size-11 items-center justify-center rounded-6 text-muted-foreground"
              >
                <Icon icon={Inbox} size={20} />
                <CountBadge
                  count={inboxCount}
                  tone={inboxHasAlert ? 'crit' : 'neutral'}
                  className="absolute top-1 right-0.5"
                />
              </Link>
            ) : null}
            <PhoneMenu
              member={member}
              active={active}
              links={nav}
              inboxCount={inboxCount}
              inboxHasAlert={inboxHasAlert}
              host={host}
              items={accountItems ?? { passkeys: true, tokens: true }}
              onSignOut={onSignOut}
              offline={offline}
            />
          </div>
        ) : null}
      </div>
    </header>
  )
}
