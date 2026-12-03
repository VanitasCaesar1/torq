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
>

export type EventType = 'downloaded' | 'applied' | 'active' | 'failed' | 'js_error' | 'hook_not_run'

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

export type LaunchResponse =
  | { action: 'none'; eventsAccepted: boolean }
  | { action: 'rollBackToEmbedded'; eventsAccepted: boolean }
  | { action: 'update'; manifest: string; signature: string; bundleUrl: string; eventsAccepted: boolean }
