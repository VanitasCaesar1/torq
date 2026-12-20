// Generated from packages/torq-native-core/js/core.ts. Edit it there.
import type { ComponentType } from 'react'
import { runLaunchCheck } from './launch'
import { createNotificationHooks, createTorqNotifications, type TorqNotifications } from './notifications'
import { createReload } from './reload'
import { reportError } from './report'
import { createTorqProvider, type TorqProviderProps } from './provider'
import type { TorqRuntime } from './runtime'
import { createUpdateStore, type CheckResult, type UpdateStore } from './updateStore'
import { createUseTorq, type TorqInfo } from './useTorq'

// The marker `torq publish` looks for in an app's code: this JavaScript can download later releases' files and place
// its own. The shared core sets it when it loads; `runtime.ts` holds only types, which a bundler erases.
globalThis.__torqAssets = 1

export interface TorqCore {
  /** The one update store of this JavaScript runtime. */
  updateStore(): UpdateStore
  /** `Torq.checkForUpdate()`. */
  checkForUpdate(): Promise<CheckResult>
  /** `Torq.applyUpdate()`. */
  applyUpdate(): boolean
  /** `Torq.reload()`: see `createReload`. False when no restart started. */
  reload(): boolean
  /** `Torq.reportError()`. */
  reportError(error: unknown): void
  TorqProvider: ComponentType<TorqProviderProps>
  useTorq(): TorqInfo
  /** `Torq.notifications`: the one notifications core of this JavaScript runtime. Created on first use. */
  notifications(): TorqNotifications
  /** `useTorqInbox`, `useTorqPreferences` and `useTorqNotificationPermission`. */
  notificationHooks: ReturnType<typeof createNotificationHooks>
}

/**
 * The shared update logic of one SDK, wired to that SDK's runtime. The SDK calls this once and exports from the result.
 * `updateStore.ts` and `reload.ts` stay pure; this is where they meet the native module.
 */
export function createTorqCore(runtime: TorqRuntime): TorqCore {
  let store: UpdateStore | undefined
  let restart: (() => boolean) | undefined

  function reload(): boolean {
    restart ??= createReload({
      getState: () => runtime.native.getState(),
      runningUpdateId: globalThis.__torqUpdateId,
      getGate: () => updateStore().getGate(),
      reloadNow: (onNotStarted) => {
        // The native listeners hold this JavaScript runtime's callbacks, so they go before it does. When no reload
        // starts, the runtime stays and listens again.
        const live = notificationsCore
        // Neither call may throw out of here: a throwing `dispose` would skip the reload, and a throwing `start` would
        // leave `createReload` believing a reload is scheduled when none is coming.
        try {
          live?.dispose()
        } catch {
          // The runtime goes on to reload anyway.
        }
        let resumed = false
        const resume = () => {
          if (resumed) return
          resumed = true
          try {
            live?.start()
          } catch {
            // Notifications stay off until the app uses them again; the update logic goes on.
          }
        }
        let started: boolean | void
        try {
          started = runtime.reloadNow(() => {
            resume()
            onNotStarted?.()
          })
        } catch (error) {
          resume()
          throw error
        }
        if (started === false) resume()
        return started
      },
    })
    return restart()
  }

  function updateStore(): UpdateStore {
    return (store ??= createUpdateStore({
      native: runtime.native,
      now: Date.now,
      runningUpdateId: globalThis.__torqUpdateId,
      runLaunchCheck: () =>
        runLaunchCheck({
          ...runtime.launchOptions(),
          native: runtime.native,
          frameworkId: runtime.frameworkId(),
          framework: runtime.framework,
        }),
      reload,
    }))
  }

  let notificationsCore: TorqNotifications | undefined
  function notifications(): TorqNotifications {
    if (notificationsCore) return notificationsCore
    if (runtime.notifications === undefined) throw new Error('Torq: this build has no notifications')
    notificationsCore = createTorqNotifications({
      ...runtime.notifications(),
      fetch: runtime.launchOptions().fetch,
      // The registrations the core makes by itself wait for an update's first-run health window, as the launch check does.
      afterFirstRunWindow: () => updateStore().afterFirstRunWindow(),
    })
    return notificationsCore
  }

  return {
    updateStore,
    notifications,
    notificationHooks: createNotificationHooks(notifications),
    checkForUpdate: () =>
      runtime.isRelease() ? updateStore().check() : Promise.resolve({ status: 'error', reason: 'unavailable' }),
    applyUpdate: () => runtime.isRelease() && updateStore().applyUpdate(),
    reload,
    reportError,
    TorqProvider: createTorqProvider(runtime, { updateStore, notifications }),
    useTorq: createUseTorq({ updateStore }, runtime),
  }
}
