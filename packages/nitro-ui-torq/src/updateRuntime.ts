import { announcementStore } from './useTorqAnnouncements'
import { bundleFileOf } from './errorFrames'
import { installErrorCapture } from './errors'
import { createTorqCore } from './core'
import { flushFeedbackAtLaunch } from './feedbackRuntime'
import { Torq as native } from './Torq.nitro'
import { nitroProxy } from './proxy'
import type { TorqNative } from './nitroNative'
import type { TorqNotificationsNative } from './notifications'
import type { TorqRuntime } from './runtime'
import { feedbackRepliesStore } from './useTorqFeedbackReplies'
import { createNitroSocket, hasNitroSocket } from './socket'
import { SDK_VERSION } from './version'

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

/** `<name>` for a `fonts/<name>.<format>` key, or null for any other key. */
export function fontNameOf(key: string): string | null {
  if (!key.startsWith('fonts/')) return null
  const file = key.slice('fonts/'.length)
  const dot = file.lastIndexOf('.')
  return !file.includes('/') && dot > 0 ? file.slice(0, dot) : null
}

/**
 * Registers each font the running update placed, with NitroUI's `Fonts`, so labels find it before the asset catalog or
 * the font resources. An embedded bundle, a release with no asset list and a binary built before update assets place
 * nothing. A throw is not caught: it stops the bundle while it evaluates, so the update rolls back as `not_marked`.
 */
export function registerPlacedFonts(
  loaded: Partial<Pick<typeof native, 'getLoadedAssets' | 'readAssetFile'>>,
  proxy: ReturnType<typeof nitroProxy>,
): void {
  if (typeof loaded.getLoadedAssets !== 'function' || typeof loaded.readAssetFile !== 'function') return
  const text = loaded.getLoadedAssets()
  if (text === '') return
  const placed: Record<string, string> = JSON.parse(text).placed ?? {}
  for (const key of Object.keys(placed)) {
    const name = fontNameOf(key)
    if (name === null) continue
    proxy.getHybridClass('renderer.Fonts').registerFont(name, loaded.readAssetFile!(key))
  }
}

// The runtime module loads before the app registers its root, so before any label renders.
registerPlacedFonts(native, nitroProxy())

/** After the update check: reports that were waiting go out, and replies to open reports are read. Apart from updates. */
async function afterLaunchCheck(): Promise<void> {
  try {
    await flushFeedbackAtLaunch()
    await feedbackRepliesStore().refreshDue()
  } catch {
    // Feedback is optional.
  }
}

/** Opens a link through NitroUI's `Linking` when this build has it. A build without it opens nothing. */
function openUrl(url: string): void {
  const proxy = nitroProxy()
  if (!proxy.hasHybridClass('core.Linking')) return
  void Promise.resolve(proxy.getHybridClass('core.Linking').openURL(url)).catch(() => {})
}

/**
 * NitroUI's runtime around a native module. `onCounted` is passed on only when the native module has it, so a JavaScript
 * bundle on an older binary keeps its behaviour: every load there is counted, and the first window confirms the update.
 * Notifications use `notificationsNative`, the app's module unless a test gives another.
 */
export function createNitroRuntime(
  module: TorqNative,
  notificationsNative: TorqNotificationsNative = native,
): TorqRuntime {
  return {
    framework: 'nitro-ui',
    native: module,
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
    // A load that began without a screen (iOS) gets one: native calls this, and the window that counts starts.
    ...(typeof module.onCounted === 'function'
      ? { onCounted: (restart: () => void) => module.onCounted!(restart) }
      : {}),
    installErrorCapture,
    afterLaunchCheck,
    errorFrames: true,
    bundleFile: () => bundleFileOf(new Error().stack),
    notifications: () => ({
      native: notificationsNative,
      sdkVersion: SDK_VERSION,
      framework: 'nitro-ui',
      createSocket: hasNitroSocket(nitroProxy()) ? (url) => createNitroSocket(url, nitroProxy()) : undefined,
      openUrl,
    }),
  }
}

const runtime = createNitroRuntime(native)

export const {
  updateStore,
  checkForUpdate,
  applyUpdate,
  reload,
  TorqProvider,
  useTorq,
  notifications,
  notificationHooks,
} = createTorqCore(runtime)
