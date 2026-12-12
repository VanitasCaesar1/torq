import { installAssets, type Assets, type ResolveAssetSource } from './assets'
import { bundleFileOf, encodeFrames, framesOf } from './core/errorFrames'
import type { ErrorSink } from './core/errors'
import type { TorqRuntime } from './core/runtime'
import type { TorqLaunchNative } from './core/types'

/** The native module as the runtime uses it: the shared store methods plus the three React Native ones. */
export interface RuntimeNative extends TorqLaunchNative {
  /** The identity resource's text, or "" when the build has none. */
  getBinary(): string
  reload(): void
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
}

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
  let rollingBack = false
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
      const own = globalThis.__torqUpdateId === undefined ? null : bundleFile()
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
      if (isRelease()) {
        rollingBack = false
        try {
          // With a health gate connected the gate decides; before that (a headless launch) the error is only reported.
          if (sink === null) reportEvent(error)
          else sink(error)
        } catch {
          // Capture must never stop the app's own handler.
        }
        // A rollback is reloading the runtime; React Native's handler would crash the app during it.
        if (rollingBack) return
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
    reloadNow: () => {
      rollingBack = true
      native.reload()
    },
    // The timer wrappers of `errors.ts` stay out: React Native routes timer errors to the global handler already.
    installErrorCapture: (next) => {
      sink = next
    },
    onCounted: (restart) => {
      counted.push(restart)
    },
    errorFrames: true,
    bundleFile,
    assetSelfCheck: () => assets?.selfCheck() ?? null,
  }
}
