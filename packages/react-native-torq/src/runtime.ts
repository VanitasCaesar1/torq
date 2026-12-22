import { installAssets, type Assets, type ResolveAssetSource } from './assets'
import { bundleFileOf, encodeFrames, framesOf } from './core/errorFrames'
import type { ErrorSink } from './core/errors'
import type { NotificationsDeps } from './core/notifications'
import type { TorqRuntime } from './core/runtime'
import type { TorqLaunchNative } from './core/types'

/** The native module as the runtime uses it: the shared store methods plus the three React Native ones. */
export interface RuntimeNative extends TorqLaunchNative {
  /** The identity resource's text, or "" when the build has none. */
  getBinary(): string
  /** False when no reload started. A binary from before this returned nothing, which counts as started. */
  reload(): boolean | void
  /** Keeps one callback; native calls it when it counts this load, and at once if it already did. */
  onCounted(callback: () => void): void
  /** The loaded release's placement as JSON, or "" for the embedded bundle and for a release with no asset list. */
  getLoadedAssets(): string
}

type Handler = (error: unknown, isFatal?: boolean) => void

export interface RuntimeDeps {
  native: RuntimeNative
  errorUtils: { getGlobalHandler(): Handler; setGlobalHandler(handler: Handler): void } | undefined
  hermes:
    | {
        enablePromiseRejectionTracker?(options: {
          allRejections?: boolean
          onUnhandled?: (id: number, rejection: unknown) => void
          onHandled?: (id: number) => void
        }): void
      }
    | undefined
  /** `__DEV__`. */
  dev: boolean
  /**
   * React Native's `Image.resolveAssetSource` and `Platform.OS`. The runtime installs the asset resolver on them when it
   * is created. Left out, no resolver is installed (the tests that do not touch assets).
   */
  assets?: { resolveAssetSource: ResolveAssetSource; platform: string }
  /**
   * Run before every reload, which waits for it to settle (at most `beforeReloadMs`). iOS passes a `data:` fetch. React
   * Native builds an instance's networking handlers once, on the first request that instance handles, from its module
   * registry; when that first request is handled after the reload has torn the registry down, the app aborts (found by
   * the device proof, react-native.md). A request sent now is handled while the registry is alive, after any the
   * failing bundle sent before it, so the handlers are built in time.
   */
  beforeReload?: () => Promise<unknown>
  /** The longest a reload waits for `beforeReload`. Default 1000 ms. */
  beforeReloadMs?: number
  /**
   * What the notifications code needs besides `fetch`: the native module, version, the socket and the link opener.
   * Read when the notifications core is first used, so an app's `configure` call can still set the mode.
   */
  notifications?: () => Omit<NotificationsDeps, 'fetch'>
}

const BEFORE_RELOAD_MS = 1000

/**
 * The `TorqRuntime` of React Native (react-native.md, section 6). It installs the global error handler, the rejection
 * tracker and `__torqClient` when it is created, so a headless launch, which never mounts the provider, is covered. It
 * imports neither `react-native` nor the native spec, so the tests run under Bun with fakes.
 */
export function createRuntime(deps: RuntimeDeps): TorqRuntime {
  const { native, errorUtils, hermes, dev } = deps
  // Installed when the module loads, so an image resolved after this import already goes through it.
  const assets: Assets | null = deps.assets === undefined ? null : installAssets({ native, dev, ...deps.assets })
  const counted: Array<() => void> = []
  let sink: ErrorSink | null = null
  let reloading = false
  let framesOn = true
  /**
   * Errors `handOnFatal` handed to the handler chain. Torq's wrapper lets each one through once, without counting it
   * again, even when a reporter in the chain calls on to Torq's handler later (Sentry and Crashlytics do, after a
   * flush).
   * Objects are told apart by identity; a thrown primitive is kept in `handedPrimitive`.
   */
  const handed = new WeakSet<object>()
  let handedPrimitive: { value: unknown } | null = null

  function takeHanded(error: unknown): boolean {
    if (typeof error === 'object' && error !== null) return handed.delete(error)
    if (handedPrimitive === null || handedPrimitive.value !== error) return false
    handedPrimitive = null
    return true
  }
  let binaryText: string | undefined
  let frameworkIdValue: string | undefined
  let file: string | null | undefined

  function binary(): string {
    if (binaryText === undefined) {
      try {
        binaryText = native.getBinary()
      } catch {
        binaryText = ''
      }
    }
    return binaryText
  }

  function isRelease(): boolean {
    return !dev && binary() !== ''
  }

  function frameworkId(): string {
    if (frameworkIdValue === undefined) {
      try {
        const id = (JSON.parse(binary()) as { frameworkId?: unknown }).frameworkId
        frameworkIdValue = typeof id === 'string' ? id : ''
      } catch {
        frameworkIdValue = ''
      }
    }
    return frameworkIdValue
  }

  /** The running bundle's file, from this code's own first bytecode frame. */
  function bundleFile(): string | null {
    return (file ??= bundleFileOf(new Error().stack))
  }

  /** The error as a `js_error` event, with its frames when it came from an update. It never fails the update. */
  function reportEvent(error: unknown): void {
    try {
      const own = !framesOn || globalThis.__torqUpdateId === undefined ? null : bundleFile()
      const frames = own === null ? [] : framesOf(error, own)
      native.reportEvent(
        JSON.stringify(
          frames.length === 0 ? { event: 'js_error' } : { event: 'js_error', reason: encodeFrames(frames) },
        ),
      )
    } catch {
      // Reporting is best effort.
    }
  }

  globalThis.__torqClient = 'react-native-torq'

  if (errorUtils !== undefined) {
    const previous = errorUtils.getGlobalHandler()
    errorUtils.setGlobalHandler((error, isFatal) => {
      // A render error the health gate already counted: pass it on, so every handler after Torq's sees it once.
      if (takeHanded(error)) return previous(error, isFatal)
      if (isRelease()) {
        // This runtime is being replaced (a rollback, or a reload waiting on `beforeReload`); React Native's handler
        // would crash the app before the new one starts.
        if (reloading) return
        try {
          // With a health gate connected the gate decides; before that (a headless launch) the error is only reported.
          if (sink === null) reportEvent(error)
          else sink(error)
        } catch {
          // Capture must never stop the app's own handler.
        }
        if (reloading) return
      }
      previous(error, isFatal)
    })
  }

  // React Native sets a tracker only in `__DEV__`. An unhandled rejection is reported and never fails an update (R19).
  if (!dev && typeof hermes?.enablePromiseRejectionTracker === 'function') {
    hermes.enablePromiseRejectionTracker({
      allRejections: true,
      onUnhandled: (_id, rejection) => {
        if (isRelease()) reportEvent(rejection)
      },
    })
  }

  try {
    native.onCounted(() => {
      for (const restart of [...counted]) {
        try {
          restart()
        } catch {
          // One window failing to restart must not stop the others.
        }
      }
    })
  } catch {
    // A binary without `onCounted` never counts a load late, so nothing needs restarting.
  }

  return {
    framework: 'react-native',
    native,
    isRelease,
    frameworkId,
    // RN manifests have empty `classes` and `images`, so both probes always pass.
    launchOptions: () => ({
      fetch: (url, init) => fetch(url, init),
      hasHybridClass: () => true,
      hasImage: () => true,
    }),
    reloadNow: (onNotStarted) => {
      if (reloading) return true
      reloading = true
      // Only an explicit false means nothing started: an older binary returns nothing, and that counts as started.
      const reload = (): boolean => {
        try {
          if (native.reload() !== false) return true
        } catch (error) {
          reloading = false
          throw error
        }
        // Nothing started (Android: no activity resumed, or the app is pinned), so this runtime goes on: errors reach the handlers again.
        reloading = false
        return false
      }
      const before = deps.beforeReload
      if (before === undefined) return reload()
      let done = false
      const go = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        try {
          if (!reload()) onNotStarted?.()
        } catch {
          // Nothing called this synchronously, so there is no caller left to fall back; the runtime keeps running.
          onNotStarted?.()
        }
      }
      const timer = setTimeout(go, deps.beforeReloadMs ?? BEFORE_RELOAD_MS)
      try {
        void before().then(go, go)
      } catch {
        go()
      }
      return true
    },
    // The timer wrappers of `errors.ts` stay out: React Native routes timer errors to the global handler already.
    installErrorCapture: (next) => {
      sink = next
    },
    onCounted: (restart) => {
      counted.push(restart)
    },
    errorFrames: true,
    setErrorFrames: (on) => {
      framesOn = on
    },
    handOnFatal: (error) => {
      // A replaced runtime must not crash before the new one starts, as in the global handler.
      if (!isRelease() || reloading) return
      if (typeof error === 'object' && error !== null) handed.add(error)
      else handedPrimitive = { value: error }
      try {
        // The whole chain, so a reporter installed after Torq sees it too; Torq's wrapper only passes it on.
        errorUtils?.getGlobalHandler()(error, true)
      } catch {
        // The app's own handler failing is its business; the error was reported already.
      }
    },
    bundleFile,
    assetSelfCheck: () => assets?.selfCheck() ?? null,
    notifications: deps.notifications,
  }
}
