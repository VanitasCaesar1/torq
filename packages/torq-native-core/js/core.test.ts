import * as React from 'react'
import { afterEach, describe, expect, test } from 'bun:test'
import { createTorqCore } from './core'
import { FRAMEWORK_ID, fakeNative, makeState } from './fakes'
import type { TorqRuntime } from './runtime'

const g = globalThis as { __torqUpdateId?: string }

function fakeRuntime(overrides: Partial<TorqRuntime> = {}) {
  const calls: string[] = []
  const native = fakeNative(makeState())
  const runtime: TorqRuntime = {
    framework: 'nitro-ui',
    native,
    isRelease: () => true,
    frameworkId: () => FRAMEWORK_ID,
    launchOptions: () => ({
      fetch: async () => {
        calls.push('fetch')
        throw new Error('offline')
      },
      hasHybridClass: () => true,
      hasImage: () => true,
    }),
    reloadNow: () => {
      calls.push('reloadNow')
    },
    installErrorCapture: () => {
      calls.push('installErrorCapture')
    },
    errorFrames: true,
    bundleFile: () => null,
    ...overrides,
  }
  return { runtime, calls, native }
}

afterEach(() => {
  delete g.__torqUpdateId
})

describe('createTorqCore', () => {
  test('one store per instance, and the same store on every call', () => {
    const a = createTorqCore(fakeRuntime().runtime)
    const b = createTorqCore(fakeRuntime().runtime)
    expect(a.updateStore()).toBe(a.updateStore())
    expect(a.updateStore()).not.toBe(b.updateStore())
  })

  test('outside Release, checkForUpdate is unavailable and applyUpdate does nothing', async () => {
    const { runtime, calls } = fakeRuntime({ isRelease: () => false })
    const core = createTorqCore(runtime)
    expect(await core.checkForUpdate()).toEqual({ status: 'error', reason: 'unavailable' })
    expect(core.applyUpdate()).toBe(false)
    expect(calls).toEqual([])
  })

  test('reload restarts at once on the embedded bundle, and only once', () => {
    const { runtime, calls } = fakeRuntime()
    const core = createTorqCore(runtime)
    core.reload()
    core.reload()
    expect(calls).toEqual(['reloadNow'])
  })

  test('reload defers an update on its first run: no restart before the health gate says so', () => {
    const state = makeState({
      current: { id: 'u1', frameworkId: FRAMEWORK_ID, confirmed: false, attempts: 1 },
    })
    const { runtime, calls } = fakeRuntime({ native: fakeNative(state) })
    g.__torqUpdateId = 'u1'
    const core = createTorqCore(runtime)
    core.updateStore().setStarted({ whenHealthy: () => {} } as any)
    core.reload()
    expect(calls).toEqual([])
  })

  test("afterLaunchCheck runs after the provider's launch check ends", async () => {
    const { runtime, calls } = fakeRuntime({
      afterLaunchCheck: async () => {
        calls.push('afterLaunchCheck')
      },
    })
    const core = createTorqCore(runtime)
    // Render the provider with a stand-in for React's hooks: its effect runs after the first render.
    const effects: Array<() => void> = []
    const internals = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const previous = internals.H
    internals.H = {
      useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
      useEffect: (effect: () => void) => effects.push(effect),
    }
    try {
      ;(core.TorqProvider as (props: { children: null }) => unknown)({ children: null })
    } finally {
      internals.H = previous
    }
    expect(calls).toContain('installErrorCapture')
    for (const effect of effects) effect()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toContain('afterLaunchCheck')
    expect(calls.indexOf('afterLaunchCheck')).toBeGreaterThan(calls.lastIndexOf('fetch'))
  })

  test('the provider runs assetSelfCheck once the bundle is healthy, and the reason goes out then', () => {
    g.__torqUpdateId = 'u1'
    let checks = 0
    const { runtime, native } = fakeRuntime({
      assetSelfCheck: () => {
        checks++
        return 'assets:resolver'
      },
    })
    const core = createTorqCore(runtime)
    const internals = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const previous = internals.H
    const timers: Array<{ callback: () => void; ms: number }> = []
    const realSetTimeout = globalThis.setTimeout
    try {
      internals.H = { useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(), useEffect: () => {} }
      const tree = (core.TorqProvider as (props: { children: null }) => any)({ children: null })
      // ErrorCatcher > Fragment > [HealthStart, children]
      const HealthStart = tree.props.children.props.children[0].type as () => null
      const effects: Array<() => void> = []
      internals.H = { useEffect: (effect: () => void) => effects.push(effect) }
      HealthStart()
      globalThis.setTimeout = ((callback: () => void, ms: number) => timers.push({ callback, ms })) as any
      for (const effect of effects) effect()
    } finally {
      globalThis.setTimeout = realSetTimeout
      internals.H = previous
    }
    // The walk stays out of the first frames.
    expect(checks).toBe(0)
    const sent = () => native.calls.filter((call) => call.name === 'reportEvent').map((call) => call.args[0])
    expect(sent()).toEqual([])
    timers.find((timer) => timer.ms === 5000)?.callback()
    expect(checks).toBe(1)
    expect(sent()).toEqual([JSON.stringify({ event: 'js_error', reason: 'assets:resolver' })])
  })

  describe('notifications on reload', () => {
    function withNotifications(reloadNow: TorqRuntime['reloadNow']) {
      let listeners = 0
      const fail = { remove: false, add: false }
      const base = fakeRuntime({ reloadNow })
      const native = {
        ...base.native,
        getState: () =>
          JSON.stringify({
            v: 1,
            installId: 'i',
            config: { server: 'https://t.example/', appId: 'a', channel: 'c', platform: 'ios' },
          }),
        notificationPermission: () => 'granted',
        requestNotificationPermission: async () => 'granted',
        registerForPush: async () => '',
        setInstallSecret: () => {},
        resetInstallId: () => 'j',
        addOnPushReceivedListener: () => {
          listeners++
          return () => void listeners--
        },
        addOnPushTokenListener: () => {
          if (fail.add) throw new Error('cannot listen')
          listeners++
          return () => {
            if (fail.remove) throw new Error('cannot remove')
            listeners--
          }
        },
        addOnPushOpenedListener: () => {
          listeners++
          return () => void listeners--
        },
      }
      const runtime: TorqRuntime = {
        ...base.runtime,
        notifications: () => ({ native: native as any, sdkVersion: '1.0.0', framework: 'nitro-ui', openUrl: () => {} }),
      }
      const core = createTorqCore(runtime)
      core.notifications().start()
      return { core, count: () => listeners, fail }
    }

    test('a reload that starts removes the native listeners first', () => {
      const { core, count } = withNotifications(() => {})
      expect(count()).toBe(2)
      core.reload()
      expect(count()).toBe(0)
    })

    test('a reload that did not start leaves the listeners as they were', () => {
      const { core, count } = withNotifications(() => false)
      core.reload()
      expect(count()).toBe(2)
    })

    test('a listener that cannot be removed does not stop the reload', () => {
      let reloads = 0
      const { core, fail } = withNotifications(() => {
        reloads++
      })
      fail.remove = true
      expect(() => core.reload()).not.toThrow()
      expect(reloads).toBe(1)
    })

    test('listening again can fail without leaving the reload scheduled', () => {
      // A restart that waits first (React Native's `beforeReload`) says later that it did not start.
      let notStarted: (() => void) | undefined
      let reloads = 0
      const { core, fail } = withNotifications((onNotStarted) => {
        reloads++
        notStarted = onNotStarted
      })
      core.reload()
      expect(reloads).toBe(1)
      fail.add = true
      expect(() => notStarted!()).not.toThrow()
      // Not scheduled any more: the app can ask again.
      core.reload()
      expect(reloads).toBe(2)
    })
  })

  test('notifications start waits for the health window of an update on its first run', async () => {
    const callbacks: Array<() => void> = []
    const gate = {
      onCommit: () => {},
      onError: () => false,
      reloadNotStarted: () => {},
      whenWindowEnds: (callback: () => void) => callbacks.push(callback),
    }
    const urls: string[] = []
    const state = makeState({
      pushOptIn: true,
      current: { id: 'u1', frameworkId: FRAMEWORK_ID, confirmed: false, attempts: 0 },
    })
    const base = fakeRuntime({
      launchOptions: () => ({
        fetch: (async (url: string) => {
          urls.push(url)
          return { ok: true, status: 200, text: async () => '{}' }
        }) as any,
        hasHybridClass: () => true,
        hasImage: () => true,
      }),
    })
    const native = {
      ...fakeNative(state),
      notificationPermission: () => 'granted',
      requestNotificationPermission: async () => 'granted',
      registerForPush: async () => '',
      setInstallSecret: () => {},
      resetInstallId: () => 'j',
      addOnPushReceivedListener: () => () => {},
      addOnPushTokenListener: () => () => {},
      addOnPushOpenedListener: () => () => {},
    }
    g.__torqUpdateId = 'u1'
    const core = createTorqCore({
      ...base.runtime,
      native: native as any,
      notifications: () => ({ native: native as any, sdkVersion: '1.0.0', framework: 'nitro-ui', openUrl: () => {} }),
    })
    core.updateStore().setStarted(gate as any)
    core.notifications().start()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(urls.filter((url) => url.includes('/v1/notify/installs'))).toHaveLength(0)
    callbacks.splice(0).forEach((callback) => callback())
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(urls.filter((url) => url.includes('/v1/notify/installs'))).toHaveLength(1)
    core.notifications().dispose()
  })

  test('useTorq reads the core store, and reports an idle app outside Release', () => {
    const release = createTorqCore(fakeRuntime().runtime)
    const idle = createTorqCore(fakeRuntime({ isRelease: () => false }).runtime)
    const internals = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const previous = internals.H
    const read: Array<{ subscribe: unknown }> = []
    internals.H = {
      useSyncExternalStore: (subscribe: unknown, getSnapshot: () => unknown) => {
        read.push({ subscribe })
        return getSnapshot()
      },
    }
    try {
      const info = release.useTorq()
      expect(read[0]!.subscribe).toBe(release.updateStore().subscribe)
      expect(info.isEmbedded).toBe(true)
      expect(info.currentUpdateId).toBeNull()
      expect(idle.useTorq().status).toBe('idle')
    } finally {
      internals.H = previous
    }
  })

  describe('the startup check and the health window', () => {
    const hooks = () => (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

    /**
     * Renders the provider with stand-ins for React's hooks and runs its effects, as a mount does: the provider's own
     * check, and the children's first commit that starts the health window. Timers the provider sets are kept.
     */
    function mount(core: ReturnType<typeof createTorqCore>, props: { waitOnLaunch?: number } = {}) {
      const timers: Array<{ callback: () => void; ms: number }> = []
      const realSetTimeout = globalThis.setTimeout
      const internals = hooks()
      const previous = internals.H
      const render = () => {
        const effects: Array<() => void> = []
        internals.H = {
          useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
          useEffect: (effect: () => void) => effects.push(effect),
        }
        const tree = (core.TorqProvider as (props: object) => any)({ children: null, fallback: 'FALLBACK', ...props })
        return { tree, effects }
      }
      try {
        globalThis.setTimeout = ((callback: () => void, ms: number) => timers.push({ callback, ms })) as any
        const { tree, effects } = render()
        const children = tree.props.children
        const commit: Array<() => void> = []
        if (children !== 'FALLBACK') {
          // ErrorCatcher > Fragment > [HealthStart, children]
          const HealthStart = children.props.children[0].type as () => null
          internals.H = { useEffect: (effect: () => void) => commit.push(effect) }
          HealthStart()
        }
        for (const effect of [...commit, ...effects]) effect()
      } finally {
        globalThis.setTimeout = realSetTimeout
        internals.H = previous
      }
      return {
        timers,
        window: () => timers.find((timer) => timer.ms === 5000),
        /** The tree the provider renders now, to tell the fallback from the children. */
        shows: () => {
          try {
            return render().tree.props.children === 'FALLBACK' ? 'fallback' : 'children'
          } finally {
            internals.H = previous
          }
        },
      }
    }

    const firstRun = () =>
      makeState({ current: { id: 'u1', frameworkId: FRAMEWORK_ID, confirmed: false, attempts: 1 } })
    const confirmed = () =>
      makeState({ current: { id: 'u1', frameworkId: FRAMEWORK_ID, confirmed: true, attempts: 1 } })

    test('a first run sends no launch request before its window ends, then sends one', async () => {
      g.__torqUpdateId = 'u1'
      const { runtime, calls } = fakeRuntime({ native: fakeNative(firstRun()) })
      const page = mount(createTorqCore(runtime))
      await tick()
      expect(calls).not.toContain('fetch')
      page.window()?.callback()
      await tick()
      expect(calls).toContain('fetch')
    })

    test('a first run that fails its window makes no launch request', async () => {
      g.__torqUpdateId = 'u1'
      const { runtime, calls, native } = fakeRuntime({ native: fakeNative(firstRun()) })
      const core = createTorqCore(runtime)
      const page = mount(core)
      await tick()
      expect(core.updateStore().getGate()?.onError(new Error('boom'))).toBe(true)
      expect(calls).toContain('reloadNow')
      page.window()?.callback()
      await tick()
      expect(calls).not.toContain('fetch')
      expect(native.calls.map((call) => call.name)).not.toContain('markHealthy')
    })

    test('a first run whose failure native refused sends its launch request', async () => {
      g.__torqUpdateId = 'u1'
      const native = fakeNative(firstRun())
      native.reportFailure = () => false
      const { runtime, calls } = fakeRuntime({ native })
      const core = createTorqCore(runtime)
      mount(core)
      await tick()
      expect(calls).not.toContain('fetch')
      expect(core.updateStore().getGate()?.onError(new Error('boom'))).toBe(false)
      await tick()
      expect(calls).toContain('fetch')
    })

    test('a confirmed update checks at once', async () => {
      g.__torqUpdateId = 'u1'
      const { runtime, calls } = fakeRuntime({ native: fakeNative(confirmed()) })
      mount(createTorqCore(runtime))
      await tick()
      expect(calls).toContain('fetch')
    })

    test('the embedded bundle checks at once', async () => {
      const { runtime, calls } = fakeRuntime()
      mount(createTorqCore(runtime))
      await tick()
      expect(calls).toContain('fetch')
    })

    test('waitOnLaunch still holds a confirmed update, and stops once the check has an outcome', async () => {
      g.__torqUpdateId = 'u1'
      const { runtime, calls } = fakeRuntime({ native: fakeNative(confirmed()) })
      const page = mount(createTorqCore(runtime), { waitOnLaunch: 3000 })
      // The hold is on until the check has an outcome.
      expect(calls).toContain('fetch')
      expect(page.shows()).toBe('fallback')
      await tick()
      expect(page.shows()).toBe('children')
    })

    test('waitOnLaunch does not hold a first run, so the deferred check cannot keep the fallback', async () => {
      g.__torqUpdateId = 'u1'
      const { runtime, calls } = fakeRuntime({ native: fakeNative(firstRun()) })
      const page = mount(createTorqCore(runtime), { waitOnLaunch: 3000 })
      expect(page.shows()).toBe('children')
      await tick()
      expect(calls).not.toContain('fetch')
    })
  })
})
