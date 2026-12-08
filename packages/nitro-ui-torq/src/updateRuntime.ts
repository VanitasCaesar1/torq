import { announcementStore } from './useTorqAnnouncements'
import { runLaunchCheck, type LaunchCheckOptions } from './launch'
import { Torq as native } from './Torq.nitro'
import { nitroProxy } from './proxy'
import { createReload, reloadNow } from './reload'
import { createUpdateStore, type CheckResult, type UpdateStore } from './updateStore'

// The runtime singletons of the update logic. `updateStore.ts` and `reload.ts` stay pure; this file wires them to the
// native module. `TorqProvider`, `useTorq` and `index` import it, and it imports none of them.

export function isRelease(): boolean {
  return (globalThis as any).NitroModulesProxy?.buildType === 'release'
}

export function frameworkId(): string {
  return globalThis.__nitroUIFramework?.id ?? ''
}

/** What a launch check runs on in the app: the native module, the runtime's `fetch` and the class registry. */
export function launchOptions(): LaunchCheckOptions {
  return {
    native,
    fetch: (url, init) => fetch(url, init),
    frameworkId: frameworkId(),
    hasHybridClass: (key) => nitroProxy().hasHybridClass(key),
    hasImage: (name) => nitroProxy().getHybridClass('renderer.ImageFactory').hasResource(name),
    onAnnouncements: () => announcementStore().refresh(),
  }
}

let store: UpdateStore | undefined
let restart: (() => void) | undefined

/** `Torq.reload()`: see `createReload`. */
export function reload(): void {
  restart ??= createReload({
    getState: () => native.getState(),
    runningUpdateId: globalThis.__torqUpdateId,
    getGate: () => updateStore().getGate(),
    reloadNow,
  })
  restart()
}

/** The one update store of this JavaScript runtime. */
export function updateStore(): UpdateStore {
  return (store ??= createUpdateStore({
    native,
    now: Date.now,
    runningUpdateId: globalThis.__torqUpdateId,
    runLaunchCheck: () => runLaunchCheck(launchOptions()),
    reload,
  }))
}

/** `Torq.checkForUpdate()`. */
export function checkForUpdate(): Promise<CheckResult> {
  return isRelease() ? updateStore().check() : Promise.resolve({ status: 'error', reason: 'unavailable' })
}

/** `Torq.applyUpdate()`. */
export function applyUpdate(): boolean {
  return isRelease() && updateStore().applyUpdate()
}
