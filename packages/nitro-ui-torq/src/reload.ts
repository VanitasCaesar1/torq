// Generated from packages/torq-native-core/js/reload.ts. Edit it there.
import type { HealthGate } from './launch'
import type { TorqState } from './types'

export interface ReloadDeps {
  /** Native `getState()`: JSON. */
  getState: () => string
  /** `globalThis.__torqUpdateId`: the update this runtime runs, undefined for the embedded bundle. */
  runningUpdateId: string | undefined
  /** The health gate, once `TorqProvider` has started. */
  getGate: () => Pick<HealthGate, 'whenHealthy'> | null
  /**
   * Restarts now. Returns false when no restart started; a runtime that cannot tell returns nothing, which counts as
   * started. A restart that waits first (React Native's `beforeReload`) calls `onNotStarted` if it then finds it did
   * not start.
   */
  reloadNow: (onNotStarted?: () => void) => boolean | void
}

/**
 * `Torq.reload()`: restarts the runtime now, except when the running bundle is an update on its first run. Then it
 * restarts once the health gate marks that update healthy, so a restart never fails a working update (native
 * `beginLaunch()` marks an unconfirmed `current` that is still running as `not_marked`). It schedules at most one
 * restart per runtime: a second restart in a row would make the next `beginLaunch()` mark the new update failed. A
 * restart that did not start (Android with no activity resumed) is not scheduled, so a later call can try again.
 * Returns false only then.
 */
export function createReload(deps: ReloadDeps): () => boolean {
  let scheduled = false

  function onFirstRun(): boolean {
    try {
      const current = (JSON.parse(deps.getState()) as TorqState).current
      return deps.runningUpdateId !== undefined && current?.id === deps.runningUpdateId && current.confirmed !== true
    } catch {
      return false
    }
  }

  return () => {
    if (scheduled) return true
    const gate = deps.getGate()
    const notStarted = () => {
      scheduled = false
    }
    if (gate !== null && onFirstRun()) {
      scheduled = true
      gate.whenHealthy(() => {
        if (deps.reloadNow(notStarted) === false) notStarted()
      })
      return true
    }
    // Mark it scheduled first: `onNotStarted` may fire inside `reloadNow` and must be the last word.
    scheduled = true
    try {
      if (deps.reloadNow(notStarted) === false) {
        scheduled = false
        return false
      }
    } catch (error) {
      scheduled = false
      throw error
    }
    return true
  }
}
