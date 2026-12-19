// Generated from packages/torq-native-core/js/updateStore.ts. Edit it there.
import type { HealthGate, LaunchOutcome } from './launch'
import { isFirstRun } from './launchWait'
import type { TorqLaunchNative, TorqState } from './types'

export type TorqStatus = 'idle' | 'checking' | 'ready' | 'error'

export interface PendingUpdate {
  id: string
  /** The waiting update's manifest `message`, left out when it has none. */
  message?: string
  /** True when this update, or one it replaced in this runtime, was published with `--critical`. */
  critical: boolean
  /** The manifest's `createdAt`, ISO 8601 text as signed. */
  createdAt: string
  /** The release's label, such as 13 for `v13`, from the answer that offered it. Null when the server gave none. */
  label: number | null
}

export type CheckResult =
  | { status: 'none' }
  | { status: 'ready'; update: PendingUpdate }
  | { status: 'rolled-back' }
  /** `detail` names the internal step that failed, for logs only; its values may change in any release. */
  | { status: 'error'; reason: 'network' | 'unavailable' | 'failed'; detail?: string }

/** What `useTorq()` reads from the store. */
export interface UpdateSnapshot {
  status: TorqStatus
  pendingUpdate: PendingUpdate | null
  pendingRollback: boolean
  /** Epoch milliseconds when the last check finished, or null before the first. */
  lastCheckedAt: number | null
  /**
   * The label of the release this runtime runs, such as 13 for `v13`. Null on the embedded bundle, with a server that
   * has no labels, and until this runtime's first answered check.
   */
  currentLabel: number | null
}

export interface UpdateStore {
  subscribe(listener: () => void): () => void
  /** The same object until a field changes, as `useSyncExternalStore` needs. */
  getSnapshot(): UpdateSnapshot
  /** `Torq.checkForUpdate()`. Never rejects. */
  check(): Promise<CheckResult>
  /**
   * The same check as `check()`, answered with its `LaunchOutcome` for `waitOnLaunch`, which must tell a staged
   * update from a rollback and from nothing. `failed` with detail `unavailable` before `setStarted`. Never rejects.
   */
  checkOutcome(): Promise<LaunchOutcome>
  /** `Torq.applyUpdate()`: restarts and returns true when an update or a rollback is waiting and a restart started or is scheduled. */
  applyUpdate(): boolean
  /** `TorqProvider` has run its once-per-runtime start, so the health gate exists. */
  setStarted(gate: HealthGate): void
  isStarted(): boolean
  /** The gate `setStarted` was given, or null. */
  getGate(): HealthGate | null
  /**
   * Resolves once requests to the server are safe for the health window: at once, unless the provider started on an
   * update's first run; then when its window ends. If the gate's reload replaces the runtime, it never resolves. Never
   * rejects.
   */
  afterFirstRunWindow(): Promise<void>
}

export interface UpdateStoreDeps {
  native: Pick<TorqLaunchNative, 'getState'>
  /** Epoch milliseconds. */
  now: () => number
  /** `globalThis.__torqUpdateId`: the update this runtime runs, undefined for the embedded bundle. */
  runningUpdateId: string | undefined
  runLaunchCheck: () => Promise<LaunchOutcome>
  /** `Torq.reload()`. */
  reload: () => boolean
}

/** After a check that never reached the server, a call may try again. */
export const NETWORK_RETRY_MS = 60 * 1000
/** After a check that got an HTTP response, a call gets that answer again. */
export const CHECK_FLOOR_MS = 60 * 60 * 1000

const UNAVAILABLE: CheckResult = { status: 'error', reason: 'unavailable' }

/**
 * This runtime's update state: what a check found, what is waiting, and when the next check may go out. Pure: the
 * singleton that wires it to the native module is in `updateRuntime.ts`.
 */
export function createUpdateStore(deps: UpdateStoreDeps): UpdateStore {
  const listeners = new Set<() => void>()
  let gate: HealthGate | null = null
  /**
   * The running bundle was an update on its first run when the provider started. It is read then, not at the check: a
   * render error before the check rolls `current` back, and the runtime that failed would then send the queued events
   * at once, just before its restart sends them again.
   */
  let firstRun = false
  let running = false
  let inflight: Promise<CheckResult> | null = null
  // The update this runtime last staged, if native still has it as `pending`.
  let staged: PendingUpdate | null = null
  // Set when any update staged in this runtime was critical. Nothing clears it before the restart, so a newer
  // non-critical update that replaces a critical one still counts as critical.
  let criticalStaged = false
  let pendingUpdate: PendingUpdate | null = null
  let pendingRollback = false
  let lastError = false
  let lastCheckedAt: number | null = null
  let currentLabel: number | null = null
  let last: { result: CheckResult; at: number } | null = null
  let lastOutcome: LaunchOutcome | null = null
  let snapshot: UpdateSnapshot = {
    status: 'idle',
    pendingUpdate: null,
    pendingRollback: false,
    lastCheckedAt: null,
    currentLabel: null,
  }

  function status(): TorqStatus {
    if (running) return 'checking'
    if (pendingUpdate !== null || pendingRollback) return 'ready'
    return lastError ? 'error' : 'idle'
  }

  function publish(): void {
    const next: UpdateSnapshot = { status: status(), pendingUpdate, pendingRollback, lastCheckedAt, currentLabel }
    if (
      next.status === snapshot.status &&
      next.pendingUpdate === snapshot.pendingUpdate &&
      next.pendingRollback === snapshot.pendingRollback &&
      next.lastCheckedAt === snapshot.lastCheckedAt &&
      next.currentLabel === snapshot.currentLabel
    )
      return
    snapshot = next
    for (const listener of [...listeners]) listener()
  }

  /** Reads native `pending` again: only the update this runtime staged counts. */
  function syncPending(): void {
    let pendingId: string | undefined
    try {
      pendingId = (JSON.parse(deps.native.getState()) as TorqState).pending?.id
    } catch {
      pendingId = undefined
    }
    if (staged !== null && staged.id !== pendingId) staged = null
    pendingUpdate = staged
  }

  function apply(outcome: LaunchOutcome): CheckResult {
    switch (outcome.kind) {
      case 'staged': {
        const { id, message, createdAt, critical } = outcome.manifest
        if (critical) criticalStaged = true
        const update: PendingUpdate = {
          id,
          ...(message === undefined ? {} : { message }),
          critical: criticalStaged,
          createdAt,
          label: outcome.label,
        }
        staged = update
        // The next runtime start runs this update, not the embedded bundle a rollback asked for.
        pendingRollback = false
        syncPending()
        return { status: 'ready', update }
      }
      case 'rolledBack':
        staged = null
        if (deps.runningUpdateId !== undefined) pendingRollback = true
        syncPending()
        return { status: 'rolled-back' }
      case 'network':
        return { status: 'error', reason: 'network' }
      case 'failed':
        syncPending()
        return { status: 'error', reason: 'failed', detail: outcome.detail }
      case 'sameAsRunning':
        // Native cleared `pending`.
        syncPending()
        return { status: 'none' }
      case 'none':
        syncPending()
        return pendingUpdate === null ? { status: 'none' } : { status: 'ready', update: pendingUpdate }
    }
  }

  /**
   * `currentLabel` describes the release this runtime runs. An answer names the running release only when the request
   * did: after an update staged in this runtime the request names the staged one, and that answer is ignored. The
   * embedded bundle has no id, so the request's `null` never matches and the label stays null.
   */
  function syncCurrentLabel(outcome: LaunchOutcome): void {
    if (outcome.currentLabel === undefined || outcome.currentUpdateId !== deps.runningUpdateId) return
    currentLabel = outcome.currentLabel
  }

  /** The running bundle is an update on its first run. A state that cannot be read counts as not a first run. */
  function onFirstRun(): boolean {
    try {
      return isFirstRun(JSON.parse(deps.native.getState()) as TorqState, deps.runningUpdateId)
    } catch {
      return false
    }
  }

  function afterFirstRunWindow(): Promise<void> {
    const started = gate
    if (started === null || !firstRun) return Promise.resolve()
    return new Promise<void>((resolve) => started.whenWindowEnds(resolve))
  }

  async function run(): Promise<CheckResult> {
    running = true
    publish()
    let outcome: LaunchOutcome
    try {
      // A first run sends nothing until its health window has ended: a memory kill inside the window would fail a
      // good update. If the gate's reload replaces this runtime, the wait never ends and the new runtime checks.
      if (gate !== null && firstRun) await afterFirstRunWindow()
      outcome = await deps.runLaunchCheck()
    } catch {
      outcome = { kind: 'failed', detail: 'unexpected' }
    }
    syncCurrentLabel(outcome)
    const result = apply(outcome)
    lastOutcome = outcome
    running = false
    lastError = result.status === 'error'
    lastCheckedAt = deps.now()
    last = { result, at: lastCheckedAt }
    publish()
    return result
  }

  /** The answer of the last check, while it is within its floor. */
  function withinFloor(): CheckResult | null {
    if (last === null) return null
    const floor = last.result.status === 'error' && last.result.reason === 'network' ? NETWORK_RETRY_MS : CHECK_FLOOR_MS
    // A clock that went backwards ends the floor.
    const age = deps.now() - last.at
    return age >= 0 && age < floor ? last.result : null
  }

  function check(): Promise<CheckResult> {
    if (gate === null) return Promise.resolve(UNAVAILABLE)
    if (inflight !== null) return inflight
    const cached = withinFloor()
    if (cached !== null) return Promise.resolve(cached)
    const task = run().finally(() => {
      inflight = null
    })
    inflight = task
    return task
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot: () => snapshot,
    check,
    async checkOutcome() {
      await check()
      // `check()` has just resolved with the answer of the check that produced `lastOutcome`.
      return lastOutcome ?? { kind: 'failed', detail: 'unavailable' }
    },
    applyUpdate() {
      if (gate === null || (pendingUpdate === null && !pendingRollback)) return false
      return deps.reload()
    },
    setStarted(next) {
      gate = next
      firstRun = onFirstRun()
    },
    isStarted: () => gate !== null,
    getGate: () => gate,
    afterFirstRunWindow,
  }
}
