import { Android, iOS, type HybridObject } from 'nitro-core'

export * from '#nitro/Torq'

/** Native side of Torq: update state, verification and the launch bookkeeping. */
@Android({ language: 'kotlin', implementation: { className: 'HybridTorq' } })
@iOS({ language: 'swift', implementation: { className: 'HybridTorq' } })
export declare class Torq extends HybridObject {
  /** state.json plus the native config, as JSON. */
  static getState(): string
  static markHealthy(ranUpdateId: string | undefined, frameworkId: string): void
  static reportFailure(reason: string): void
  static rejectUpdate(manifest: string, reason: string): void
  /** `{ event, updateId?, reason? }` as JSON. */
  static reportEvent(eventJson: string): void
  static dropEvents(idsJson: string): void
  /** Returns an empty string on success, or the first failing reason. */
  static stageUpdate(manifest: string, signature: string, bundle: ArrayBuffer, frameworkId: string): string
  static resetToEmbedded(): void
  static hasFont(name: string): boolean
}
