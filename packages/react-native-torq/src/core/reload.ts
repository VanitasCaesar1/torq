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
  reloadNow: () => void
}

/**
 * `Torq.reload()`: restarts the runtime now, except when the running bundle is an update on its first run. Then it
 * restarts once the health gate marks that update healthy, so a restart never fails a working update (native
 * `beginLaunch()` marks an unconfirmed `current` that is still running as `not_marked`). It schedules at most one
 * restart per runtime: a second restart in a row would make the next `beginLaunch()` mark the new update failed.
 */
export function createReload(deps: ReloadDeps): () => void {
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
    if (scheduled) return
    const gate = deps.getGate()
    if (gate !== null && onFirstRun()) {
      scheduled = true
      gate.whenHealthy(deps.reloadNow)
      return
    }
    deps.reloadNow()
    scheduled = true
  }
}
