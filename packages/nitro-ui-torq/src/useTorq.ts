import { useSyncExternalStore } from 'react'
import { isRelease, updateStore } from './updateRuntime'
import type { UpdateSnapshot } from './updateStore'

export interface TorqInfo extends UpdateSnapshot {
  currentUpdateId: string | null
  isEmbedded: boolean
}

// Outside Release builds there is no update logic: the hook reports an idle app.
const IDLE: UpdateSnapshot = { status: 'idle', pendingUpdate: null, pendingRollback: false, lastCheckedAt: null }
const subscribeNothing = () => () => {}
const readIdle = () => IDLE

/**
 * The update this runtime runs (`currentUpdateId` is null on the embedded bundle), and the state of updates: whether a
 * check is under way, and whether a restart would run something new. It re-renders when any of that changes.
 */
export function useTorq(): TorqInfo {
  const currentUpdateId = globalThis.__torqUpdateId ?? null
  const store = isRelease() ? updateStore() : null
  const snapshot = useSyncExternalStore(store?.subscribe ?? subscribeNothing, store?.getSnapshot ?? readIdle)
  return { currentUpdateId, isEmbedded: currentUpdateId === null, ...snapshot }
}
