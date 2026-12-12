import type { Torq } from './Torq.nitro'
import type { TorqLaunchNative } from './types'

/** NitroUI's native module: the store methods the shared code calls, plus the feedback, font and announcement ones. */
export type TorqNative = TorqLaunchNative &
  Pick<
    typeof Torq,
    | 'hasFont'
    | 'getAnnouncements'
    | 'setAnnouncements'
    | 'dismissAnnouncement'
    | 'getDeviceInfo'
    | 'captureScreenshot'
    | 'queueFeedback'
    | 'getQueuedFeedback'
    | 'dropQueuedFeedback'
    | 'readQueuedScreenshot'
    | 'getSentFeedback'
    | 'recordFeedbackReplies'
  >

// A type check that NitroUI's module still fits the core.
export const _fits = (native: typeof Torq): TorqLaunchNative => native
