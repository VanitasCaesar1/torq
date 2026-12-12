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
  resetToEmbedded(): void
  newLaunchNonce(): string
  verifyLaunchAnswer(requestBody: string, status: number, responseBody: string): string
  setInstallReport(json: string): void
  getInstallReport(): string
  /** The identity resource's text, or "" when the build has none (a Debug build). */
  getBinary(): string
  reload(): void
  /** Keeps one callback. Called each time countLaunch() counts this load, and at once if it already did. */
  onCounted(callback: () => void): void
}
