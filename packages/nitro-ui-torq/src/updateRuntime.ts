import { announcementStore } from './useTorqAnnouncements'
import { bundleFileOf } from './errorFrames'
import { installErrorCapture } from './errors'
import { createTorqCore } from './core'
import { flushFeedbackAtLaunch } from './feedbackRuntime'
import { Torq as native } from './Torq.nitro'
import { nitroProxy } from './proxy'
import type { TorqRuntime } from './runtime'
import { feedbackRepliesStore } from './useTorqFeedbackReplies'

// NitroUI's `TorqRuntime`, and the one core of this JavaScript runtime. `TorqProvider`, `useTorq` and `index` import
// it, and it imports none of them.

export function isRelease(): boolean {
  return (globalThis as any).NitroModulesProxy?.buildType === 'release'
}

export function frameworkId(): string {
  return globalThis.__nitroUIFramework?.id ?? ''
}

/**
 * Reloads the JavaScript runtime now, so a staged update (or a rollback) loads without a cold launch. The health gate
 * calls this one: it already knows the running bundle's health. App code gets `Torq.reload()` instead.
 */
export function reloadNow(): void {
  nitroProxy().getHybridClass('renderer.Application').reloadRuntime()
}

/** After the update check: reports that were waiting go out, and replies to open reports are read. Apart from updates. */
async function afterLaunchCheck(): Promise<void> {
  try {
    await flushFeedbackAtLaunch()
    await feedbackRepliesStore().refreshDue()
  } catch {
    // Feedback is optional.
  }
}

const runtime: TorqRuntime = {
  framework: 'nitro-ui',
  native,
  isRelease,
  frameworkId,
  // What a launch check runs on in the app: the runtime's `fetch` and the class registry.
  launchOptions: () => ({
    fetch: (url, init) => fetch(url, init),
    hasHybridClass: (key) => nitroProxy().hasHybridClass(key),
    hasImage: (name) => nitroProxy().getHybridClass('renderer.ImageFactory').hasResource(name),
    onAnnouncements: () => announcementStore().refresh(),
  }),
  reloadNow,
  installErrorCapture,
  afterLaunchCheck,
  errorFrames: true,
  bundleFile: () => bundleFileOf(new Error().stack),
}

export const { updateStore, checkForUpdate, applyUpdate, reload, TorqProvider, useTorq } = createTorqCore(runtime)
