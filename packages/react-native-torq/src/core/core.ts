// Generated from packages/torq-native-core/js/core.ts. Edit it there.
import type { ComponentType } from 'react'
import { runLaunchCheck } from './launch'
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
      reloadNow: (onNotStarted) => runtime.reloadNow(onNotStarted),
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

  return {
    updateStore,
    checkForUpdate: () =>
      runtime.isRelease() ? updateStore().check() : Promise.resolve({ status: 'error', reason: 'unavailable' }),
    applyUpdate: () => runtime.isRelease() && updateStore().applyUpdate(),
    reload,
    reportError,
    TorqProvider: createTorqProvider(runtime, { updateStore }),
    useTorq: createUseTorq({ updateStore }, runtime),
  }
}
