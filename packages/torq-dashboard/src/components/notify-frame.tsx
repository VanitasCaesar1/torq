import { useSearch } from '@tanstack/react-router'
import { FolderOpen } from 'lucide-react'
import type { ReactNode } from 'react'
import { Link } from '@/components/link'
import { PanelError } from '@/components/notices'
import { PageHeader } from '@/components/page-header'
import { Panel } from '@/components/panel'
import { Region } from '@/components/region'
import { Bar } from '@/components/skeletons'
import { Empty } from '@/components/ui/empty'
import { copy } from '@/copy'
import { notifyCopy } from '@/copy-notifications'
import { useMe, useProjects } from '@/lib/api'
import { notifyHref, type NotifySearch } from '@/lib/notify'
import { usePage } from '@/lib/page'
import { cn } from '@/lib/utils'
import { NotFound } from '@/routes/not-found'

export type NotifyTab = 'workflows' | 'messages' | 'installs' | 'send' | 'settings'

const TABS: { id: NotifyTab; href: string }[] = [
  { id: 'workflows', href: '/notifications' },
  { id: 'messages', href: '/notifications/messages' },
  { id: 'installs', href: '/notifications/installs' },
  { id: 'send', href: '/notifications/send' },
  { id: 'settings', href: '/notifications/settings' },
]

/** True when this deployment runs notifications and has released them: `GET /v1/dash/me`'s `features.notifications`. */
export const useNotificationsOn = (): boolean => useMe().data?.deployment.features?.notifications === true

/**
 * The app the pages read. The switcher puts its choice in `?appId=`; until it has, the first project is the app. A
 * deployment with no project has none.
 */
export function useNotifyApp() {
  const search = useSearch({ strict: false }) as NotifySearch
  const projects = useProjects()
  const first = projects.data?.projects[0]?.appId
  return { appId: search.appId ?? first, search, projects }
}

/** The role of the signed-in member. The admin token has no member and holds the owner's. */
export function useNotifyRole() {
  const role = useMe().data?.member?.role ?? 'owner'
  return { role, canSend: role !== 'viewer', owner: role === 'owner' }
}

const tabClass =
  't-button relative flex h-9 flex-none items-center text-muted-foreground hover:text-foreground hover:no-underline'

/**
 * The frame every notification page sits in: the title, the five tabs (links, so every tab has its own address and the
 * app and filters travel with it), and the app the pages read. A deployment that doesn't run notifications has none of
 * these pages: the address is a 404. The tabs scroll under 640 px instead of wrapping, so a tab never changes height.
 * `children` is given the app's id once there is one.
 */
export function NotifyFrame({
  tab,
  title,
  actions,
  children,
}: {
  tab: NotifyTab
  /** The page's own title for the tab and the document, when it isn't the tab's name (a workflow's key). */
  title?: string
  actions?: ReactNode
  children: (appId: string) => ReactNode
}) {
  const on = useNotificationsOn()
  const { appId, search, projects } = useNotifyApp()
  const words = notifyCopy
  usePage(title ?? words.tabs[tab])
  if (!on) return <NotFound />

  const ready = !projects.isPending
  const failed = projects.isError && !projects.data
  return (
    <>
      <PageHeader title={words.title} actions={actions} className="mb-4" />
      <nav aria-label={words.tabsLabel} className="mb-6 flex gap-5 overflow-x-auto border-b border-border">
        {TABS.map((t) => (
          <Link
            key={t.id}
            href={notifyHref(t.href, { appId: search.appId })}
            aria-current={t.id === tab ? 'page' : undefined}
            className={cn(
              tabClass,
              t.id === tab &&
                "text-foreground after:absolute after:inset-x-0 after:-bottom-px after:h-0.5 after:bg-primary after:content-['']",
            )}
          >
            {words.tabs[t.id]}
          </Link>
        ))}
      </nav>
      <Region
        ready={ready}
        skeleton={
          <Panel className="p-4">
            <Bar width="40%" />
          </Panel>
        }
        data-stable="notifications"
      >
        {failed ? (
          <Panel>
            <PanelError
              what={copy.errors.what.projects}
              error={projects.error}
              onRetry={() => void projects.refetch()}
              retrying={projects.isFetching}
            />
          </Panel>
        ) : appId ? (
          children(appId)
        ) : (
          <Panel>
            <Empty level={2} icon={FolderOpen} title={words.noProject.title}>
              {words.noProject.line}
            </Empty>
          </Panel>
        )}
      </Region>
    </>
  )
}
