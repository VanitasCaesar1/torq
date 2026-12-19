// Generated from packages/torq-native-core/js/launchWait.ts. Edit it there.
import type { LaunchOutcome } from './launch'
import type { TorqState } from './types'

/** The longest the app can be held at startup, in milliseconds. */
export const MAX_WAIT_MS = 10_000

/** The `waitOnLaunch` prop as a number of milliseconds: 0 turns the wait off, and the wait never exceeds 10 seconds. */
export function waitMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.min(value, MAX_WAIT_MS)
}

/**
 * Whether the running bundle is an update on its first run: the running update id is set, `current` names it, and
 * `current` is not confirmed yet. The embedded bundle and a confirmed update are not a first run.
 */
export function isFirstRun(state: Pick<TorqState, 'current'>, runningUpdateId: string | undefined): boolean {
  const { current } = state
  return runningUpdateId !== undefined && current?.id === runningUpdateId && current.confirmed !== true
}

/**
 * Whether this runtime start may hold the app. It may not when the running bundle is an update on its first run (the
 * restart the wait itself made lands here), or when native `pending` is already set: `beginLaunch()` did not run, so a
 * restart would not promote anything and the wait could loop.
 */
export function shouldWait(
  state: Pick<TorqState, 'current' | 'pending'>,
  runningUpdateId: string | undefined,
): boolean {
  if (state.pending !== null) return false
  return !isFirstRun(state, runningUpdateId)
}

/**
 * What the provider does when the check ends or the timer fires, whichever comes first. `outcome` is null when the
 * timer fired before the check ended. It restarts only when this runtime's own check staged an update, or rolled back
 * a running update, before the timer. The embedded bundle has nothing to roll back to.
 */
export function onCheckEnd(
  outcome: LaunchOutcome | null,
  timedOut: boolean,
  updateRunning: boolean,
): 'reload' | 'render' {
  if (timedOut || outcome === null) return 'render'
  if (outcome.kind === 'staged') return 'reload'
  if (outcome.kind === 'rolledBack' && updateRunning) return 'reload'
  return 'render'
}
