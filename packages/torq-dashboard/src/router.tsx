import {
  createRootRoute,
  type AnyRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Outlet,
} from '@tanstack/react-router'
import { AppShell } from '@/components/app-shell'
import { TopBar } from '@/components/top-bar'
import { safeNext, setUnauthorizedHandler } from '@/lib/api'
import { Layout } from '@/routes/layout'
import { NotFound } from '@/routes/not-found'
import { Project } from '@/routes/project'
import { Projects } from '@/routes/projects'

/** The 404 sits in the same frame as every other page, with a bare top bar: it cannot know who is signed in. */
function Plain({ children }: { children: React.ReactNode }) {
  return <AppShell topBar={<TopBar />}>{children}</AppShell>
}

const rootRoute = createRootRoute({
  component: Outlet,
  notFoundComponent: () => (
    <Plain>
      <NotFound />
    </Plain>
  ),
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
const settingsRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/settings',
  component: lazyRouteComponent(() => import('@/routes/settings'), 'Settings'),
})
const settingsSectionRoute = createRoute({
  getParentRoute: () => layoutRoute,
  path: '/settings/$section',
  component: lazyRouteComponent(() => import('@/routes/settings'), 'Settings'),
})

// The kit shows every component and state. Only the dev build has it: `import.meta.env.DEV` is false in a build, so
// this branch, and the kit's whole module, are dropped from it.
const routes: AnyRoute[] = [
  signInRoute,
  claimRoute,
  recoverRoute,
  layoutRoute.addChildren([
    projectsRoute,
    projectRoute,
    channelRoute,
    releaseRoute,
    settingsRoute,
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
  defaultNotFoundComponent: () => (
    <Plain>
      <NotFound />
    </Plain>
  ),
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
