/// <reference path="./globals.d.ts" />
import { sendTorqFeedback } from './feedbackRuntime'
import type { InstallReport } from './types'
import { readInstallReport } from './installReport'
import { Torq as native } from './Torq.nitro'
import { reportError } from './report'
import type { TorqNotifications } from './notifications'
import { applyUpdate, checkForUpdate, notificationHooks, notifications, reload } from './updateRuntime'

export { TorqProvider } from './TorqProvider'
export { TorqAnnouncementBanner, type TorqAnnouncementBannerProps } from './TorqAnnouncementBanner'
export { useTorq } from './updateRuntime'
export { TorqInbox, type TorqInboxProps } from './TorqInbox'
export {
  TorqNotificationsError,
  type InboxItem,
  type InboxSet,
  type InboxStatus,
  type NotificationPermission,
  type Preferences,
  type PushMessage,
  type PushToken,
  type TorqInbox as TorqInboxState,
  type TorqInboxOptions,
  type TorqNotificationPermissionState,
  type TorqPreferencesState,
} from './notifications'
export type { TorqInfo } from './useTorq'
export type { CheckResult, PendingUpdate, TorqStatus } from './updateStore'
export { useTorqAnnouncements, type TorqAnnouncements } from './useTorqAnnouncements'
export { TorqFeedbackSheet, type TorqFeedbackSheetProps, type TorqFeedbackLabels } from './TorqFeedbackSheet'
export { useTorqFeedbackReplies, type TorqFeedbackReplies } from './useTorqFeedbackReplies'
export { TorqFeedbackError, type FeedbackInput, type FeedbackResult } from './feedback'
export type { FeedbackMessage, FeedbackThread } from './feedbackReplies'
export type { Announcement, InstallErrorCode, InstallReport } from './types'

/** `Torq.getLastInstallReport()`: what happened to the last update the server offered, or null. */
function getLastInstallReport(): InstallReport | null {
  return readInstallReport(native)
}

/**
 * `Torq.notifications`: push and the inbox. The core is made on first use, so an app that never touches notifications
 * pays nothing. The inbox itself is `useTorqInbox` and `<TorqInbox />`.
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
> = {
  requestPermission: (options) => notifications().requestPermission(options),
  permission: () => notifications().permission(),
  registerForPush: () => notifications().registerForPush(),
  identify: (userId, options) => notifications().identify(userId, options),
  signOut: () => notifications().signOut(),
  onMessage: (handler) => notifications().onMessage(handler),
  onOpen: (handler) => notifications().onOpen(handler),
  preferences: () => notifications().preferences(),
  setPreferences: (patch) => notifications().setPreferences(patch),
}

export const { useTorqInbox, useTorqPreferences, useTorqNotificationPermission } = notificationHooks

export const Torq = {
  reload,
  reportError,
  sendFeedback: sendTorqFeedback,
  checkForUpdate,
  applyUpdate,
  getLastInstallReport,
  notifications: notificationsApi,
}
