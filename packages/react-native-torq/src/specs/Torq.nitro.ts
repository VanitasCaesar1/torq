import type { HybridObject } from 'react-native-nitro-modules'

/** Native side of react-native-torq. Store methods as in nitro-ui-torq; no feedback or announcements. */
export interface Torq extends HybridObject<{ ios: 'swift'; android: 'kotlin' }> {
  getState(): string
  markHealthy(ranUpdateId: string | undefined, frameworkId: string): boolean
  reportFailure(reason: string): boolean
  rejectUpdate(manifest: string, reason: string): void
  reportEvent(eventJson: string): void
  dropEvents(idsJson: string): void
  stageUpdate(manifest: string, signature: string, bundle: ArrayBuffer, frameworkId: string): string
  /**
   * Downloads the asset list the manifest names and checks every entry against the binary and the asset store, before
   * the bundle is downloaded (update-assets.md, section 4). Answers '' or a reason; see `launch.ts`.
   */
  fetchAssets(manifest: string, signature: string, frameworkId: string): Promise<string>
  /**
   * The launch request, made in native code: one POST with a deadline, the answer read up to 1 MiB (counted after gzip is
   * undone). Resolves `{"status":n,"body":"…"}` for any status, or `{"error":"timeout"|"network"|"too_large"}`.
   */
  fetchLaunch(url: string, body: string, deadlineMs: number): Promise<string>
  /**
   * Checks the manifest, downloads the bundle to a file in native code, stops past the size the manifest states, and
   * stages it. Resolves `''`, `same`, `missing`, `server:<status>`, `network`, `storage`, or a reason of `stageUpdate`.
   * The framework id is the binary's own, whatever JavaScript passes.
   */
  downloadUpdate(
    manifest: string,
    signature: string,
    url: string,
    frameworkId: string,
    deadlineMs: number,
  ): Promise<string>
  /** The loaded release's placement as JSON, or "" for the embedded bundle and for a release with no asset list. */
  getLoadedAssets(): string
  resetToEmbedded(): void
  newLaunchNonce(): string
  verifyLaunchAnswer(requestBody: string, status: number, responseBody: string): string
  setInstallReport(json: string): void
  getInstallReport(): string
  /** The identity resource's text, or "" when the build has none (a Debug build). */
  getBinary(): string
  /** True when a reload or restart started; false when none could (Android: no activity resumed, or the app is pinned). */
  reload(): boolean
  /** Keeps one callback. Called each time countLaunch() counts this load, and at once if it already did. */
  onCounted(callback: () => void): void
  /** `granted`, `denied`, `provisional` or `undetermined`. Android has no provisional state. */
  notificationPermission(): string
  /**
   * Asks the system once (iOS `requestAuthorization`, Android 13 `POST_NOTIFICATIONS`), remembers that the app opted in
   * and registers for remote notifications, then resolves the permission as `notificationPermission` answers it.
   * `provisional` asks for quiet delivery with no prompt (iOS).
   */
  requestNotificationPermission(provisional: boolean): Promise<string>
  /**
   * Registers for push and resolves a `PushToken` as JSON, `{ provider, kind, token, apnsEnvironment? }`, or `''` when
   * Firebase is not in the build (Android). Remembers that the app opted in. Rejects when the system refuses.
   */
  registerForPush(): Promise<string>
  /** Called with a new `PushToken` as JSON when the provider hands out a different one. Returns the remover. */
  addOnPushTokenListener(callback: (json: string) => void): () => void
  /** Stores the notification server's install secret in `state.json`. `getState()` returns it as `installSecret`. */
  setInstallSecret(secret: string): void
  /** A new install id with no secret, for the recovery of `401 install_secret`. Returns the new id. */
  resetInstallId(): string
  /** A `PushMessage` as JSON while the app is open. Events that came before the first listener wait for it. */
  addOnPushReceivedListener(callback: (json: string) => void): () => void
  /** A tap on a Torq push, as `PushMessage` JSON. Taps before a listener is added are queued for it. */
  addOnPushOpenedListener(callback: (json: string) => void): () => void
  /**
   * `torq` when this build's native code handles push, or `external` when `expo-notifications` or React Native Firebase
   * is in the build and owns it. Decided when the app is built.
   */
  notificationsMode(): string
}
