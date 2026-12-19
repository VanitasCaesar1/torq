/// <reference path="./globals.d.ts" />
import { Image, Linking, Platform } from 'react-native'
import type { ResolveAssetSource } from './assets'
import { createTorqCore } from './core/core'
import { readInstallReport } from './core/installReport'
import type { InstallReport } from './core/types'
import { native } from './native'
import type { TorqNotifications } from './core/notifications'
import { createRuntime, type RuntimeDeps } from './runtime'
import { adaptWebSocket, type GlobalWebSocket } from './socket'
import { SDK_VERSION } from './version'

// The native push code is either Torq's own or another library's (`expo-notifications`, React Native Firebase). The
// build decides which; this must say the same, or Torq reports `push_conflict`. Set it with `Torq.notifications.configure`.
let notificationsMode: 'torq' | 'external' = 'torq'
let notificationsMade = false
// An app that called `configure` said which mode it expects, so the build is checked against it at start. An app that
// never touched notifications is not: its provider starts the core, and a mode it never chose is no conflict.
let notificationsConfigured = false

/**
 * React Native's and Hermes's own globals. React Native's types declare both as `const`, which `globalThis` does not
 * list, so an app that type-checks this file (its `types` is this source) would find neither on it.
 */
const host = globalThis as unknown as {
  ErrorUtils?: RuntimeDeps['errorUtils']
  HermesInternal?: RuntimeDeps['hermes'] | null
}

// Importing this module installs error capture and `__torqClient`, so import it first in `index.js`.
const runtime = createRuntime({
  native,
  errorUtils: host.ErrorUtils,
  hermes: host.HermesInternal ?? undefined,
  dev: __DEV__,
  // React Native's types leave out `addCustomSourceTransformer`, which the function has had since 0.43.
  assets: { resolveAssetSource: Image.resolveAssetSource as unknown as ResolveAssetSource, platform: Platform.OS },
  // iOS only: a reload waits until React Native's networking module has handled a request (see `beforeReload`).
  beforeReload: Platform.OS === 'ios' ? () => fetch('data:,') : undefined,
  notifications: () => {
    notificationsMade = true
    return {
      native,
      sdkVersion: SDK_VERSION,
      framework: 'react-native',
      mode: notificationsMode,
      checkModeAtStart: notificationsConfigured,
      createSocket:
        typeof WebSocket === 'function'
          ? (url) => adaptWebSocket((address) => new WebSocket(address) as unknown as GlobalWebSocket, url)
          : undefined,
      openUrl: (url) => {
        void Linking.openURL(url).catch(() => {})
      },
    }
  },
})
const core = createTorqCore(runtime)

export const TorqProvider = core.TorqProvider
export const useTorq = core.useTorq
export type { TorqProviderProps } from './core/provider'
export type { TorqInfo } from './core/useTorq'
export type { CheckResult, PendingUpdate, TorqStatus } from './core/updateStore'
export type { Announcement, InstallErrorCode, InstallReport } from './core/types'

/** `Torq.getLastInstallReport()`: what happened to the last update the server offered, or null. */
function getLastInstallReport(): InstallReport | null {
  return readInstallReport(native)
}

export {
  TorqNotificationsError,
  type InboxItem,
  type InboxSet,
  type InboxStatus,
  type NotificationPermission,
  type Preferences,
  type PushMessage,
  type PushToken,
  type TorqInbox,
  type TorqInboxOptions,
  type TorqNotificationPermissionState,
  type TorqPreferencesState,
} from './core/notifications'

export const { useTorqInbox, useTorqPreferences, useTorqNotificationPermission } = core.notificationHooks

/**
 * `Torq.notifications`: push and the inbox. The core is made on first use. `setDeviceToken` and `opened` are for
 * `external` mode, where `expo-notifications` or React Native Firebase owns the native side.
 */
const notificationsApi: Pick<
  TorqNotifications,
  | 'requestPermission'
  | 'permission'
  | 'registerForPush'
  | 'identify'
  | 'signOut'
  | 'onMessage'
  | 'onOpen'
  | 'preferences'
  | 'setPreferences'
  | 'setDeviceToken'
  | 'opened'
> & {
  /**
   * Says who owns the native push code: `torq` (the default) or `external`. Call it before anything else in
   * `Torq.notifications`, at the top of your entry file.
   */
  configure(options: { native: 'torq' | 'external' }): void
} = {
  configure(options) {
    if (notificationsMade) throw new Error('Torq: call Torq.notifications.configure before using notifications')
    notificationsMode = options.native
    notificationsConfigured = true
  },
  requestPermission: (options) => core.notifications().requestPermission(options),
  permission: () => core.notifications().permission(),
  registerForPush: () => core.notifications().registerForPush(),
  identify: (userId, options) => core.notifications().identify(userId, options),
  signOut: () => core.notifications().signOut(),
  onMessage: (handler) => core.notifications().onMessage(handler),
  onOpen: (handler) => core.notifications().onOpen(handler),
  preferences: () => core.notifications().preferences(),
  setPreferences: (patch) => core.notifications().setPreferences(patch),
  setDeviceToken: (token, options) => core.notifications().setDeviceToken(token, options),
  opened: (response) => core.notifications().opened(response),
}

export const Torq = {
  reload: core.reload,
  reportError: core.reportError,
  checkForUpdate: core.checkForUpdate,
  applyUpdate: core.applyUpdate,
  getLastInstallReport,
  notifications: notificationsApi,
}
