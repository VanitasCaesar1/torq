// Generated from packages/torq-native-core/js/runtime.ts. Edit it there.
import type { ErrorSink } from './errors'
import type { LaunchCheckOptions } from './launch'
import type { TorqLaunchNative } from './types'

/**
 * What the shared code needs from the framework it runs in. Each SDK builds one of these and passes it to
 * `createTorqCore`.
 */
export interface TorqRuntime {
  framework: 'nitro-ui' | 'react-native'
  /** The store methods `launch.ts`, `updateStore.ts` and `installReport.ts` call. */
  native: TorqLaunchNative
  isRelease(): boolean
  frameworkId(): string
  /** What a launch check needs besides the native module and the framework id: fetch, the class and image probes. */
  launchOptions(): Omit<LaunchCheckOptions, 'native' | 'frameworkId' | 'framework'>
  /**
   * Reloads the JavaScript runtime now, with no health check. Returns false when no reload or restart started; a
   * runtime that returns nothing (NitroUI, an older binary) counts as started. When the reload waits first, `onNotStarted`
   * runs if it then finds it did not start.
   */
  reloadNow(onNotStarted?: () => void): boolean | void
  installErrorCapture(sink: ErrorSink): void
  /** Runs after the launch check ends, whatever its outcome. NitroUI: flush feedback, then read replies. */
  afterLaunchCheck?(): Promise<void>
  /** React Native: called when `countLaunch()` counts this load. */
  onCounted?(restart: () => void): void
  /** The default of `<TorqProvider errorFrames>`. */
  errorFrames: boolean
  /**
   * React Native: checks that the asset resolver still answers with the asset store's files, when the loaded release
   * placed any. Returns the reason to report (`assets:resolver`), or null. It only reports; it never changes an update.
   */
  assetSelfCheck?(): string | null
  /** The running bundle's file, as `bundleFileOf(new Error().stack)` gives it, null when unknown. */
  bundleFile(): string | null
}
