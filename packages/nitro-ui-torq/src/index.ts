/// <reference path="./globals.d.ts" />
import { reload } from './reload'
import { sendTorqFeedback } from './feedbackRuntime'
import { reportError } from './report'

export { TorqProvider } from './TorqProvider'
export { TorqAnnouncementBanner, type TorqAnnouncementBannerProps } from './TorqAnnouncementBanner'
export { useTorq, type TorqInfo } from './useTorq'
export { useTorqAnnouncements, type TorqAnnouncements } from './useTorqAnnouncements'
export { TorqFeedbackSheet, type TorqFeedbackSheetProps, type TorqFeedbackLabels } from './TorqFeedbackSheet'
export { useTorqFeedbackReplies, type TorqFeedbackReplies } from './useTorqFeedbackReplies'
export { TorqFeedbackError, type FeedbackInput, type FeedbackResult } from './feedback'
export type { FeedbackMessage, FeedbackThread } from './feedbackReplies'
export type { Announcement } from './types'

export const Torq = { reload, reportError, sendFeedback: sendTorqFeedback }
