/// <reference path="./globals.d.ts" />
import { sendTorqFeedback } from './feedbackRuntime'
import type { InstallReport } from './types'
import { readInstallReport } from './installReport'
import { Torq as native } from './Torq.nitro'
import { reportError } from './report'
import { applyUpdate, checkForUpdate, reload } from './updateRuntime'

export { TorqProvider } from './TorqProvider'
export { TorqAnnouncementBanner, type TorqAnnouncementBannerProps } from './TorqAnnouncementBanner'
export { useTorq } from './updateRuntime'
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

export const Torq = {
  reload,
  reportError,
  sendFeedback: sendTorqFeedback,
  checkForUpdate,
  applyUpdate,
  getLastInstallReport,
}
