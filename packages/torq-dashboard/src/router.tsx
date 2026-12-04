import { createRootRoute, createRoute, createRouter, lazyRouteComponent, Outlet } from '@tanstack/react-router'
import { AppShell } from '@/components/app-shell'
import { TopBar } from '@/components/top-bar'
import { NotFound } from '@/routes/not-found'
import { Shell } from '@/routes/shell'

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

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: () => (
    <Plain>
      <Shell />
    </Plain>
  ),
})

// The kit shows every component and state. Only the dev build has it: `import.meta.env.DEV` is false in a build, so
// this branch, and the kit's whole module, are dropped from it.
const routes = [indexRoute]
if (import.meta.env.DEV || import.meta.env.VITE_KIT === '1') {
  routes.push(
    createRoute({
      getParentRoute: () => rootRoute,
      path: '/_kit',
      component: lazyRouteComponent(() => import('@/routes/kit/kit')),
    }) as unknown as typeof indexRoute,
  )
}

export const router = createRouter({ routeTree: rootRoute.addChildren(routes), defaultPreload: 'intent' })

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}
