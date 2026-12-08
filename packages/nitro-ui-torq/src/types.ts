import type { Torq } from './Torq.nitro'

/** The native module, passed in so the logic can run against a fake. */
export type TorqNative = Pick<
  typeof Torq,
  | 'getState'
  | 'markHealthy'
  | 'reportFailure'
  | 'rejectUpdate'
  | 'reportEvent'
  | 'dropEvents'
  | 'stageUpdate'
  | 'resetToEmbedded'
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
> &
  /** Protocol v2. A binary built with an older SDK has neither, so they are optional (see `runLaunchCheck`). */
  Partial<Pick<typeof Torq, 'newLaunchNonce' | 'verifyLaunchAnswer'>>

export type EventType = 'downloaded' | 'applied' | 'active' | 'failed' | 'js_error' | 'hook_not_run' | 'answer_rejected'

export interface TorqEvent {
  id: string
  type: EventType
  updateId: string
  reason?: string
  day: string
}

export interface TorqConfig {
  server: string
  appId: string
  channel: string
  platform: 'ios' | 'android'
  binaryVersion: string
  /** The binary accepts only launch answers its server signed. Absent on a binary built with an older SDK. */
  signedAnswers?: boolean
  /** The higher of the highest statement `seq` this device accepted and the native config's `MinStatementSeq`. */
  statementSeq?: number
}

interface BundleRef {
  id: string
  frameworkId: string
}

/** What `getState()` returns: state.json plus the native config. */
export interface TorqState {
  v: 1
  installId: string
  binaryKey: string
  binaryFrameworkId: string | null
  current: (BundleRef & { confirmed: boolean; attempts: number }) | null
  previous: BundleRef | null
  pending: BundleRef | null
  failed: string[]
  /** Hash mismatches only: skipped for 24 hours (see `failedUpdateIdsFor`), then served again. */
  rejected: Array<{ id: string; at: number }>
  events: TorqEvent[]
  lastActiveDay: string | null
  config: TorqConfig
}

/** A message for the app's users, sent with the launch response. */
export interface Announcement {
  id: string
  title: string
  body: string
  /** An `https:` link; left out when there is none. */
  url?: string
  /** When it stops showing, as ISO 8601 text; left out when it has no end. */
  endsAt?: string
}

interface LaunchAnswer {
  eventsAccepted: boolean
  /** Left out when no announcement matches the device, and by servers older than announcements. */
  announcements?: Announcement[]
  /**
   * The label of the release the request named in `currentUpdateId`. Left out for the embedded bundle, an unknown id,
   * and by servers older than labels. Read only when it is a positive whole number.
   */
  currentLabel?: number
}

export type LaunchResponse =
  | ({ action: 'none' } & LaunchAnswer)
  | ({ action: 'rollBackToEmbedded' } & LaunchAnswer)
  | ({
      action: 'update'
      manifest: string
      signature: string
      bundleUrl: string
      /** The offered release's label. Left out by servers older than labels. */
      label?: number
    } & LaunchAnswer)
