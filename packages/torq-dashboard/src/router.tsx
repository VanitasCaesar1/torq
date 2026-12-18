import {
  createRootRoute,
  redirect,
  type AnyRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Outlet,
} from '@tanstack/react-router'
import { safeNext, setUnauthorizedHandler } from '@/lib/api'
import { validateAnnouncementSearch, validateNewAnnouncementSearch } from '@/lib/announcements'
import { validateFeedbackSearch, validateInboxSearch } from '@/lib/items'
import { validateNotifySearch } from '@/lib/notify-search'
import { Layout } from '@/routes/layout'
import { NotFound } from '@/routes/not-found'
import { Project } from '@/routes/project'
import { Projects } from '@/routes/projects'

/** The 404 sits in the same frame as every other page: the layout asks for the session, so a member sees the full bar. */
const notFound = () => (
  <Layout>
    <NotFound />
  </Layout>
)

const rootRoute = createRootRoute({
  component: Outlet,
  notFoundComponent: notFound,
})

// The quiet screens (sign-in, claim, recover) are not in the first screen's closure of the signed-in console, and the
// signed-in screens are not in theirs: each loads on its own.
const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/sign-in',
  validateSearch: (search: Record<string, unknown>): { next?: string } => {
    const next = safeNext(typeof search.next === 'string' ? search.next : null)
    return next ? { next } : {}
  },
  component: lazyRouteComponent(() => import('@/routes/sign-in'), 'SignIn'),
})

const claimRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/claim/$token',
  component: lazyRouteComponent(() => import('@/routes/claim'), 'ClaimPage'),
})

const recoverRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/recover/$token',
  component: lazyRouteComponent(() => import('@/routes/claim'), 'Recover'),
})

const inviteRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/invite/$token',
  component: lazyRouteComponent(() => import('@/routes/claim'), 'Invite'),
})

// Everything else sits in the layout: the top bar, the offline banner and the session.
const layoutRoute = createRoute({ getParentRoute: () => rootRoute, id: 'layout', component: Layout })

const projectsRoute = createRoute({ getParentRoute: () => layoutRoute, path: '/', component: Projects })
const projectRoute = createRoute({ getParentRoute: () => layoutRoute, path: '/p/$appId', component: Project })
const channelRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/p/$appId/$platform/$channel',
  validateSearch: (search: Record<string, unknown>): { days?: number } => {
    const days = Number(search.days)
    return [7, 14, 30, 90].includes(days) ? { days } : {}
  },
  component: lazyRouteComponent(() => import('@/routes/channel'), 'Channel'),
})
const releaseRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/r/$releaseId',
  validateSearch: (search: Record<string, unknown>): { days?: number } => {
    const days = Number(search.days)
    return [7, 14, 30, 90].includes(days) ? { days } : {}
  },
  component: lazyRouteComponent(() => import('@/routes/release'), 'Release'),
})
const compareRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/compare/$a/$b',
  validateSearch: (search: Record<string, unknown>): { days?: number } => {
    const days = Number(search.days)
    return [7, 14, 30, 90].includes(days) ? { days } : {}
  },
  component: lazyRouteComponent(() => import('@/routes/compare'), 'Compare'),
})
const experimentRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/x/$experimentId',
  component: lazyRouteComponent(() => import('@/routes/experiment'), 'Experiment'),
})
const inboxRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/inbox',
  validateSearch: validateInboxSearch,
  component: lazyRouteComponent(() => import('@/routes/inbox'), 'Inbox'),
})
const inboxItemRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/inbox/$appId/$number',
  validateSearch: validateInboxSearch,
  component: lazyRouteComponent(() => import('@/routes/inbox'), 'Inbox'),
})
const feedbackRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/feedback',
  validateSearch: validateFeedbackSearch,
  component: lazyRouteComponent(() => import('@/routes/inbox'), 'Feedback'),
})
const feedbackItemRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/feedback/$appId/$number',
  validateSearch: validateFeedbackSearch,
  component: lazyRouteComponent(() => import('@/routes/inbox'), 'Feedback'),
})
const announcementsRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/announcements',
  validateSearch: validateAnnouncementSearch,
  component: lazyRouteComponent(() => import('@/routes/announcements'), 'Announcements'),
})
const newAnnouncementRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/announcements/new',
  validateSearch: validateNewAnnouncementSearch,
  component: lazyRouteComponent(() => import('@/routes/announcements'), 'NewAnnouncement'),
})
const announcementRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/announcements/$announcementId',
  validateSearch: validateAnnouncementSearch,
  component: lazyRouteComponent(() => import('@/routes/announcements'), 'AnnouncementPage'),
})
// Notifications exists only on a deployment that runs and has released it; each page checks that and is a 404 otherwise.
const notificationsRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/notifications',
  validateSearch: validateNotifySearch,
  component: lazyRouteComponent(() => import('@/routes/notifications'), 'Notifications'),
})
const notificationsWorkflowRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/notifications/workflows/$key',
  validateSearch: validateNotifySearch,
  component: lazyRouteComponent(() => import('@/routes/notifications-workflow'), 'NotificationsWorkflow'),
})
const notificationsMessagesRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/notifications/messages',
  validateSearch: validateNotifySearch,
  component: lazyRouteComponent(() => import('@/routes/notifications-messages'), 'NotificationsMessages'),
})
const notificationsMessageRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/notifications/messages/$id',
  validateSearch: validateNotifySearch,
  component: lazyRouteComponent(() => import('@/routes/notifications-message'), 'NotificationsMessage'),
})
const notificationsInstallsRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/notifications/installs',
  validateSearch: validateNotifySearch,
  component: lazyRouteComponent(() => import('@/routes/notifications-installs'), 'NotificationsInstalls'),
})
const notificationsSendRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/notifications/send',
  validateSearch: validateNotifySearch,
  component: lazyRouteComponent(() => import('@/routes/notifications-send'), 'NotificationsSend'),
})
const notificationsSettingsRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/notifications/settings',
  validateSearch: validateNotifySearch,
  component: lazyRouteComponent(() => import('@/routes/notifications-settings'), 'NotificationsSettings'),
})
const settingsRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/settings',
  component: lazyRouteComponent(() => import('@/routes/settings'), 'Settings'),
})
// Settings → Notifications is now Alerts: the old address leads to the new one.
const settingsNotificationsRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/settings/notifications',
  beforeLoad: () => {
    throw redirect({ to: '/settings/alerts', replace: true })
  },
})
const settingsSectionRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/settings/$section',
  // Audit's one filter: a release's id.
  validateSearch: (search: Record<string, unknown>): { target?: string } =>
    typeof search.target === 'string' && search.target ? { target: search.target } : {},
  component: lazyRouteComponent(() => import('@/routes/settings'), 'Settings'),
})

// The kit shows every component and state. Only the dev build has it: `import.meta.env.DEV` is false in a build, so
// this branch, and the kit's whole module, are dropped from it.
const routes: AnyRoute[] = [
  signInRoute,
  claimRoute,
  recoverRoute,
  inviteRoute,
  layoutRoute.addChildren([
    projectsRoute,
    projectRoute,
    channelRoute,
    releaseRoute,
    compareRoute,
    experimentRoute,
    inboxRoute,
    inboxItemRoute,
    feedbackRoute,
    feedbackItemRoute,
    announcementsRoute,
    newAnnouncementRoute,
    announcementRoute,
    notificationsRoute,
    notificationsWorkflowRoute,
    notificationsMessagesRoute,
    notificationsMessageRoute,
    notificationsInstallsRoute,
    notificationsSendRoute,
    notificationsSettingsRoute,
    settingsRoute,
    settingsNotificationsRoute,
    settingsSectionRoute,
  ]),
]
if (import.meta.env.DEV || import.meta.env.VITE_KIT === '1') {
  routes.push(
    createRoute({
      getParentRoute: () => rootRoute,
      path: '/_kit',
      component: lazyRouteComponent(() => import('@/routes/kit/kit')),
    }) as AnyRoute,
  )
}

export const router = createRouter({
  routeTree: rootRoute.addChildren(routes),
  defaultPreload: 'intent',
  defaultNotFoundComponent: notFound,
})

// A lost session goes to sign-in, and comes back to the same place afterwards.
setUnauthorizedHandler(() => {
  const here = window.location.pathname + window.location.search
  if (window.location.pathname.startsWith('/sign-in')) return
  void router.navigate({ to: '/sign-in', search: { next: safeNext(here) ?? undefined }, replace: true })
})

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}
