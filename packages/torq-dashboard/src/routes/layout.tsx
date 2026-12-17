import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Outlet, useNavigate, useParams, useRouterState, useSearch } from '@tanstack/react-router'
import { useCallback, useMemo, useState, type ReactNode } from 'react'
import { AppShell } from '@/components/app-shell'
import { ChecksBanner, OfflineBanner, PanelError } from '@/components/notices'
import { Panel } from '@/components/panel'
import { ShortcutsDialog } from '@/components/shortcuts-dialog'
import { TopBar, type TopBarLink, type TrailPart } from '@/components/top-bar'
import { checksBanner } from '@/lib/checks'
import { api, ApiError, oldestFetch, releaseQuery, useMe, useProjects } from '@/lib/api'
import { shortId } from '@/lib/format'
import type { AnnouncementSearch, NewAnnouncementSearch } from '@/lib/announcements'
import { useInboxCount, type FeedbackSearch, type InboxSearch } from '@/lib/items'
import { useOnline } from '@/lib/online'
import { useFavicon } from '@/lib/favicon'
import { OpenCountContext } from '@/lib/page'
import { useCoarse } from '@/lib/platform'
import { setShortcutsOn, useGlobalShortcuts, useShortcutsOn, type ShortcutAction } from '@/lib/shortcuts'
import { toast } from '@/lib/toast'
import { copy } from '@/copy'

const LINKS: TopBarLink[] = [
  { id: 'inbox', href: '/inbox' },
  { id: 'feedback', href: '/feedback' },
  { id: 'announcements', href: '/announcements' },
  { id: 'settings', href: '/settings' },
]

/**
 * The frame every signed-in screen sits in: the top bar (switcher, trail, links and account menu, from the session and
 * the projects), the offline banner, and the page. A lost session goes to sign-in and comes back afterwards. The 404
 * passes itself as `children`, so it sits in the same frame.
 */
export function Layout({ children }: { children?: ReactNode }) {
  const me = useMe()
  const projects = useProjects()
  const online = useOnline()
  const client = useQueryClient()
  const navigate = useNavigate()
  const params = useParams({ strict: false }) as {
    appId?: string
    platform?: string
    channel?: string
    releaseId?: string
  }
  const path = useRouterState({ select: (state) => state.location.pathname })
  const search = useSearch({ strict: false }) as InboxSearch &
    FeedbackSearch &
    AnnouncementSearch &
    NewAnnouncementSearch
  const coarse = useCoarse()
  const shortcutsOn = useShortcutsOn()
  const [help, setHelp] = useState(false)
  const onInbox = path.startsWith('/inbox')
  const onFeedback = path.startsWith('/feedback')
  const onAnnouncements = path.startsWith('/announcements')
  // The list is a view, so the switcher filters it in place. The form and one announcement are pages inside it.
  const announcementPage = onAnnouncements && path !== '/announcements'
  const inbox = useInboxCount(me.data !== undefined)
  useFavicon(inbox.alert)
  // The release page's trail needs its project and channel, which only the release knows. Its page asks for the same
  // query, so this shares the answer.
  const release = useQuery({ ...releaseQuery(params.releaseId ?? ''), enabled: Boolean(params.releaseId) })

  // On the inbox, Feedback and Announcements the switcher is a filter: `/inbox/:appId/:number` names an item's project,
  // not the filtered one.
  const appId = onInbox || onFeedback || onAnnouncements ? search.appId : (params.appId ?? release.data?.release.appId)
  const projectList = projects.data?.projects ?? []
  const options = useMemo(
    () =>
      projectList.map((p) => ({
        id: p.appId,
        name: p.name ?? p.appId,
        alerts: p.channels.reduce((sum, c) => sum + (c.openAlerts ?? 0), 0),
      })),
    [projectList],
  )

  const trail: TrailPart[] = []
  const channelOf = params.platform
    ? { appId: params.appId, platform: params.platform, channel: params.channel }
    : release.data
      ? release.data.release
      : null
  if (channelOf?.appId) {
    const name = `${channelOf.platform}/${channelOf.channel}`
    trail.push({ label: name, href: `/p/${channelOf.appId}/${channelOf.platform}/${channelOf.channel}`, mono: true })
  }
  if (params.releaseId) trail.push({ label: shortId(params.releaseId), href: `/r/${params.releaseId}`, mono: true })
  if (announcementPage) trail.push({ label: copy.announcements.back, href: '/announcements' })

  const member = me.data?.member
  const onKey = useCallback(
    (action: ShortcutAction) => {
      if (coarse) return
      if (action === 'help') setHelp(true)
      else if (action === 'go-inbox') void navigate({ to: '/inbox' as never })
      else if (action === 'go-projects') void navigate({ to: '/' as never })
    },
    [coarse, navigate],
  )
  useGlobalShortcuts(onKey)
  const signOut = async () => {
    try {
      await api('/v1/auth/signout', { method: 'POST', body: {} })
    } catch (error) {
      // A 401 says the session is already gone, which is what signing out is for. Any other failure left the cookie in
      // place, so the member stays signed in and is told, rather than being sent to a sign-in card that signs them back in.
      if (!(error instanceof ApiError && error.status === 401)) {
        toast.error(copy.errors.signOutFailed)
        return
      }
    }
    client.clear()
    void navigate({ to: '/sign-in' as never })
  }

  const banner = !online ? (
    <OfflineBanner
      since={oldestFetch(
        client
          .getQueryCache()
          .findAll({ type: 'active' })
          .map((q) => q.state),
      )}
    />
  ) : undefined

  // The checks banner waits for `me`: a fresh deployment has no run until the first cron pass, and it must not flash
  // while the session loads. Offline replaces it: the console can't know the checks' state.
  const checks = me.data ? checksBanner(me.data.checks) : null
  const shownBanner = banner ?? (checks ? <ChecksBanner state={checks} now={new Date()} /> : undefined)

  return (
    <AppShell
      banner={shownBanner}
      topBar={
        <TopBar
          switcher={
            member
              ? {
                  current: appId ?? null,
                  projects: options,
                  onSelect: (id) =>
                    void navigate(
                      onAnnouncements
                        ? ({
                            // The form keeps its own project and the duplicate it came from; one announcement goes to
                            // the list, filtered.
                            to: path === '/announcements/new' ? path : '/announcements',
                            search:
                              path === '/announcements/new'
                                ? { ...search, appId: id ?? undefined }
                                : { ...(search.show ? { show: search.show } : {}), appId: id ?? undefined },
                          } as never)
                        : onInbox || onFeedback
                          ? ({
                              to: onInbox ? '/inbox' : '/feedback',
                              search: { ...search, appId: id ?? undefined, confirm: undefined },
                            } as never)
                          : { to: (id === null ? '/' : `/p/${id}`) as never },
                    ),
                }
              : undefined
          }
          trail={trail}
          links={member ? LINKS : []}
          active={
            path.startsWith('/settings')
              ? 'settings'
              : onInbox
                ? 'inbox'
                : onFeedback
                  ? 'feedback'
                  : onAnnouncements
                    ? 'announcements'
                    : undefined
          }
          inboxCount={inbox.count}
          inboxHasAlert={inbox.alert}
          member={member ? { name: member.name, role: member.role } : undefined}
          host={window.location.host}
          accountItems={{ passkeys: true, tokens: true, shortcuts: true }}
          shortcuts={shortcutsOn}
          onShortcutsChange={setShortcutsOn}
          onOpenShortcuts={() => setHelp(true)}
          onSignOut={() => void signOut()}
          offline={!online}
        />
      }
    >
      {me.isError && me.error.status !== 401 && !me.data ? (
        <Panel>
          <PanelError
            what={copy.errors.what.session}
            error={me.error}
            onRetry={() => void me.refetch()}
            retrying={me.isFetching}
          />
        </Panel>
      ) : me.data ? (
        <OpenCountContext.Provider value={inbox.alert ? inbox.count : 0}>
          {children ?? <Outlet />}
        </OpenCountContext.Provider>
      ) : null}
      {member && !coarse ? <ShortcutsDialog open={help} onOpenChange={setHelp} /> : null}
    </AppShell>
  )
}
