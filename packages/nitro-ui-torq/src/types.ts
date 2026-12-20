// Generated from packages/torq-native-core/js/types.ts. Edit it there.
/** The store methods the shared launch code calls. Each SDK's native module satisfies it. */
export interface TorqLaunchNative {
  getState(): string
  /**
   * React Native returns whether the state was saved (false during a load that shows no screen, too). NitroUI returns
   * nothing, which reads as saved.
   */
  markHealthy(ranUpdateId: string | undefined, frameworkId: string): boolean | void
  /** As `markHealthy`: `false` means the update was not failed, so there is nothing to reload for. */
  reportFailure(reason: string): boolean | void
  rejectUpdate(manifest: string, reason: string): void
  reportEvent(eventJson: string): void
  dropEvents(idsJson: string): void
  stageUpdate(manifest: string, signature: string, bundle: ArrayBuffer, frameworkId: string): string
  /**
   * Downloads the asset list the manifest names and checks every entry against the binary and the asset store, before
   * the bundle is downloaded. Answers `''` or a reason (see `assetsOutcome` in `launch.ts`). A binary built before
   * update assets has none: the download step is skipped.
   */
  fetchAssets?(manifest: string, signature: string, frameworkId: string): Promise<string>
  /**
   * Makes the launch request in native code: one POST with a deadline, the body read up to 1 MiB (counted after gzip is
   * undone). Resolves `{"status":n,"body":"…"}` for any status, or `{"error":"timeout"|"network"|"too_large"}`. A binary
   * built with an older SDK has none: the request goes through `fetch`.
   */
  fetchLaunch?(url: string, body: string, deadlineMs: number): Promise<string>
  /**
   * Checks the manifest, downloads the bundle to a file in native code, stops past the size the manifest states, and
   * stages it. Resolves `''` (staged), `same`, `missing`, `server:<status>`, `network`, `storage`, or the reasons
   * `stageUpdate` gives. A binary built with an older SDK has none: the bundle goes through `fetch` and `stageUpdate`.
   */
  downloadUpdate?(
    manifest: string,
    signature: string,
    url: string,
    frameworkId: string,
    deadlineMs: number,
  ): Promise<string>
  resetToEmbedded(): void
  /** NitroUI only: React Native v1 has no announcements. */
  setAnnouncements?(json: string): void
  /** Protocol v2. A binary built with an older SDK has none of these (see `runLaunchCheck`). */
  newLaunchNonce?(): string
  verifyLaunchAnswer?(requestBody: string, status: number, responseBody: string): string
  setInstallReport?(json: string): void
  getInstallReport?(): string
}

/**
 * Why an install ended. `network`, `invalid`, `incompatible`, `signature`, `hash`, `bytecode` and `failed_before` are the
 * reasons the device sends to the server; `server`, `storage` and `unknown` exist only in reports.
 */
export type InstallErrorCode =
  | 'network'
  | 'server'
  | 'invalid'
  | 'incompatible'
  | 'signature'
  | 'hash'
  | 'bytecode'
  | 'failed_before'
  | 'storage'
  | 'unknown'

/** What happened to the last update the server offered this device: see `Torq.getLastInstallReport()`. */
export interface InstallReport {
  /** Null only when the offered manifest did not parse (code `invalid`). */
  releaseId: string | null
  label: number | null
  /** Epoch milliseconds when the install ended. */
  at: number
  install: { outcome: 'staged' } | { outcome: 'failed'; step: 'download' | 'verify' | 'stage'; code: InstallErrorCode }
  /** Read from the device's state: null when not known yet (not started, inside its first 5 seconds, or replaced). */
  launch: { outcome: 'healthy' } | { outcome: 'failed' } | null
}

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
  /**
   * The embedded bundle's Hermes bytecode version, from native (reported-bytecode.md). Absent on a binary built with an
   * older SDK and on a Debug build, which embeds no Hermes bundle.
   */
  bytecodeVersion?: number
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
  /** Refusals, hash mismatches and missing files: skipped for 24 hours (see `failedUpdateIdsFor`), then checked again. */
  rejected: Array<{ id: string; at: number }>
  events: TorqEvent[]
  lastActiveDay: string | null
  /** The notification server's secret for this install. Left out until the first registration. */
  installSecret?: string
  /** True once the app asked for permission or a push token. Left out until then. */
  pushOptIn?: boolean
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
