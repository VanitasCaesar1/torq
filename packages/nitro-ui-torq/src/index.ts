/// <reference path="./globals.d.ts" />
import { sendTorqFeedback } from './feedbackRuntime'
import { reportError } from './report'
import { applyUpdate, checkForUpdate, reload } from './updateRuntime'

export { TorqProvider } from './TorqProvider'
export { TorqAnnouncementBanner, type TorqAnnouncementBannerProps } from './TorqAnnouncementBanner'
export { useTorq, type TorqInfo } from './useTorq'
export type { CheckResult, PendingUpdate, TorqStatus } from './updateStore'
export { useTorqAnnouncements, type TorqAnnouncements } from './useTorqAnnouncements'
export { TorqFeedbackSheet, type TorqFeedbackSheetProps, type TorqFeedbackLabels } from './TorqFeedbackSheet'
export { useTorqFeedbackReplies, type TorqFeedbackReplies } from './useTorqFeedbackReplies'
export { TorqFeedbackError, type FeedbackInput, type FeedbackResult } from './feedback'
export type { FeedbackMessage, FeedbackThread } from './feedbackReplies'
export type { Announcement } from './types'

export const Torq = { reload, reportError, sendFeedback: sendTorqFeedback, checkForUpdate, applyUpdate }
