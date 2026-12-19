import { Android, iOS, type HybridObject } from 'nitro-core'

export * from '#nitro/Torq'

/** Native side of Torq: update state, verification and the launch bookkeeping. */
@Android({ language: 'kotlin', implementation: { className: 'HybridTorq' } })
@iOS({ language: 'swift', implementation: { className: 'HybridTorq' } })
export declare class Torq extends HybridObject {
  /** state.json plus the native config (with `signedAnswers` and `statementSeq`), as JSON. */
  static getState(): string
  static markHealthy(ranUpdateId: string | undefined, frameworkId: string): void
  static reportFailure(reason: string): void
  static rejectUpdate(manifest: string, reason: string): void
  /** `{ event, updateId?, reason? }` as JSON. */
  static reportEvent(eventJson: string): void
  static dropEvents(idsJson: string): void
  /** Returns an empty string on success, or the first failing reason. */
  static stageUpdate(manifest: string, signature: string, bundle: ArrayBuffer, frameworkId: string): string
  /**
   * Downloads the asset list the manifest names and checks every entry against the binary and the asset store, before
   * the bundle is downloaded. Resolves `''` or a reason (see `assetsOutcome` in `launch.ts`).
   */
  static fetchAssets(manifest: string, signature: string, frameworkId: string): Promise<string>
  /**
   * The launch request, made in native code: one POST with a deadline, the answer read up to 1 MiB (counted after gzip is
   * undone). Resolves `{"status":n,"body":"…"}` for any status, or `{"error":"timeout"|"network"|"too_large"}`.
   */
  static fetchLaunch(url: string, body: string, deadlineMs: number): Promise<string>
  /**
   * Checks the manifest, downloads the bundle to a file in native code, stops past the size the manifest states, and
   * stages it. Resolves `''`, `same`, `missing`, `server:<status>`, `network`, `storage`, or a reason of `stageUpdate`.
   */
  static downloadUpdate(
    manifest: string,
    signature: string,
    url: string,
    frameworkId: string,
    deadlineMs: number,
  ): Promise<string>
  /** The loaded release's placement as JSON, or "" for the embedded bundle and for a release with no asset list. */
  static getLoadedAssets(): string
  /** The bytes of the loaded release's placed file for `key`. Throws when the key is not placed or cannot be read. */
  static readAssetFile(key: string): ArrayBuffer
  static resetToEmbedded(): void
  /** 16 fresh random bytes from the OS, as 22 base64url characters. Native keeps nothing. */
  static newLaunchNonce(): string
  /**
   * Checks a launch answer (protocol v2). `requestBody` is the exact body that was sent, `status` the HTTP status (200 or
   * 400), `responseBody` the body received. Returns `{"ok":true,"answer":"<string>"}` or `{"ok":false,"reason":"<reason>"}`.
   * A binary without signed answers checks nothing: the answer is the envelope's `answer`, or the whole body. On a
   * rejection native queues an `answer_rejected` event.
   */
  static verifyLaunchAnswer(requestBody: string, status: number, responseBody: string): string
  static hasFont(name: string): boolean
  /** The stored announcements that are not dismissed, as a JSON array of `{ id, title, body, url?, endsAt? }`. */
  static getAnnouncements(): string
  /** Replaces the stored announcements with those of a launch response (a JSON array; at most 3 are kept). */
  static setAnnouncements(json: string): void
  /** Hides one announcement until the server stops sending it. */
  static dismissAnnouncement(id: string): void
  /**
   * Stores the install report JavaScript wrote, as JSON text native never parses. An empty string clears it.
   * `beginLaunch()` clears it when the binary changed.
   */
  static setInstallReport(json: string): void
  /** The stored install report, or an empty string when there is none. */
  static getInstallReport(): string
  /** `{ os, model, locale }` as JSON, for a feedback report. Empty strings when unknown. */
  static getDeviceInfo(): string
  /**
   * Writes a JPEG of the key window (iOS) or the activity window (Android), at most `maxEdge` px on its long edge and
   * under 1.5 MB, to a file only `queueFeedback` accepts. `quality` is 0 to 1. Returns the path, or "" on failure.
   */
  static captureScreenshot(maxEdge: number, quality: number): string
  /** Queues a report: JSON fields plus an optional screenshot path. Returns the queue id, or "" when it was refused. */
  static queueFeedback(reportJson: string, screenshotPath: string): string
  /** Queued reports as JSON, oldest first: `[{ id, report, screenshot }]`. */
  static getQueuedFeedback(): string
  /** Removes a queued report and its screenshot. A positive `number` and a `replyToken` also record it as sent. */
  static dropQueuedFeedback(id: string, number: number, replyToken: string): void
  /** The queued screenshot's bytes, or an empty buffer when there is none. */
  static readQueuedScreenshot(id: string): ArrayBuffer
  /** Sent reports as JSON, oldest first: `[{ number, replyToken, state, seen, checkedAt }]`. */
  static getSentFeedback(): string
  /** Stores what the app learned about a sent report: its state, how many team replies the user has seen, and when. */
  static recordFeedbackReplies(replyToken: string, state: string, seen: number, checkedAt: number): void
}
