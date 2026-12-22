// The rules of a check, with no clock, process or network of their own (docs/designs/simulators.md, "Results" and "The
// steps of a check"). `check.ts` feeds it what it sees and does what it answers.
import { FAILURE_REASONS, type FailureReason } from 'torq-protocol'
import type { SimResultName } from './types'

export interface Verdict {
  result: SimResultName
  reason: string | null
}

/** How long the app must live after its first request, before any update is published. */
export const BASELINE_MS = 10_000
/** The longest wait for the first request. */
export const FIRST_CONTACT_MS = 60_000
/** A first request later than this means a machine that could blame a good update. */
export const SLOW_MACHINE_MS = 10_000
/** A process that stays away this long is not restarting. */
export const PROCESS_GONE_MS = 10_000
export const LAUNCH_LIMIT_MS = 180_000
export const MAX_LAUNCHES = 4

const HEALTH_WINDOW_MS = 5_000

/**
 * How long nothing may happen before the check closes the app. Closing an update inside its health window makes Torq
 * mark it `not_marked`, as a crash does, so the wait is the window plus six times this machine's own time from opening
 * the app to its first request.
 */
export const quietLimit = (firstContactMs: number): number =>
  Math.max(15_000, HEALTH_WINDOW_MS + 6 * Math.max(0, firstContactMs))

/** `js_error@<frames>` is `js_error`; the frames are kept for the report. */
export function splitReason(reason: string): { reason: string; frames: string | null } {
  const at = reason.indexOf('@')
  return at < 0 ? { reason, frames: null } : { reason: reason.slice(0, at), frames: reason.slice(at + 1) }
}

const DEVICE_REFUSED: Verdict = { result: 'inconclusive', reason: 'device_refused' }

/** Every reason Torq's SDK gives, so a new one does not compile until it has a result. */
const VERDICTS: Record<FailureReason, Verdict> = {
  js_error: { result: 'rolled_back', reason: 'js_error' },
  not_marked: { result: 'rolled_back', reason: 'not_marked' },
  load_error: { result: 'rolled_back', reason: 'load_error' },
  incompatible: { result: 'refused', reason: 'incompatible' },
  bytecode: { result: 'refused', reason: 'bytecode' },
  // The update never ran: Torq chose it and the app loaded its built-in code.
  hook_miss: { result: 'inconclusive', reason: 'hook_miss' },
  // On a local server with a new key these are the transfer's or Torq's fault.
  signature: DEVICE_REFUSED,
  hash: DEVICE_REFUSED,
  invalid: DEVICE_REFUSED,
  failed_before: DEVICE_REFUSED,
}

/** The result of a `failed` event for the update under test. An unknown reason never blames the update. */
export function verdictOf(reason: string): Verdict {
  const name = splitReason(reason).reason
  return (FAILURE_REASONS as readonly string[]).includes(name) ? VERDICTS[name as FailureReason] : DEVICE_REFUSED
}

// ---- step 2: the app as built --------------------------------------------------------------------------------------

export interface BaselineFacts {
  now: number
  openedAt: number
  firstRequestAt: number | null
  /** The app's process id, or null when it has none. */
  pid: number | null
  /** Null until it was asked. */
  inFront: boolean | null
}

export type BaselineStep = { do: 'wait' } | { do: 'ask_front' } | { do: 'pass' } | { do: 'finish'; verdict: Verdict }

export function baselineStep(facts: BaselineFacts): BaselineStep {
  const { now, openedAt, firstRequestAt, pid, inFront } = facts
  const waited = firstRequestAt === null ? now - openedAt >= FIRST_CONTACT_MS : now - firstRequestAt >= BASELINE_MS
  if (!waited) return { do: 'wait' }
  if (pid === null) return { do: 'finish', verdict: { result: 'broken_before_update', reason: null } }
  if (inFront === null) return { do: 'ask_front' }
  if (!inFront) return { do: 'finish', verdict: { result: 'inconclusive', reason: 'not_in_front' } }
  if (firstRequestAt === null) return { do: 'finish', verdict: { result: 'inconclusive', reason: 'no_contact' } }
  if (firstRequestAt - openedAt > SLOW_MACHINE_MS)
    return { do: 'finish', verdict: { result: 'inconclusive', reason: 'slow_machine' } }
  return { do: 'pass' }
}

// ---- step 4: the loop ----------------------------------------------------------------------------------------------

/** One launch of the loop, as seen so far. Times are milliseconds on one clock. */
export interface LaunchFacts {
  now: number
  openedAt: number
  /** 1 for the first launch after the update was published. */
  launch: number
  pid: number | null
  /** When the process went away, while it is away. */
  goneSince: number | null
  /** The last time a process of the app that was not there before was seen. */
  lastNewProcessAt: number
  /** The last request, downloaded byte or new process. */
  lastActivityAt: number
  /** Whether the app asked for updates in this launch. */
  asked: boolean
  /** Whether the update's bundle was downloaded in any launch. */
  downloaded: boolean
  /** The answer to the last `ask_front` of this launch, until something happens after it. */
  inFront: boolean | null
}

/** The first event that decides: `applied` or `failed` for the update under test, or `hook_not_run`. */
export type Deciding = { type: 'applied' } | { type: 'failed'; reason: string } | { type: 'hook_not_run' }

export type LoopStep =
  | { do: 'wait' }
  /** Ask Android whether the app's screen is in front and the display is on, then call again. */
  | { do: 'ask_front' }
  /** Close the app and open it again. `hung`: it asked for nothing in this launch although it was in front. */
  | { do: 'relaunch'; hung: boolean }
  | { do: 'finish'; verdict: Verdict }

export function loopStep(facts: LaunchFacts, event: Deciding | null, quietMs: number): LoopStep {
  if (event !== null) {
    if (event.type === 'applied') return { do: 'finish', verdict: { result: 'healthy', reason: null } }
    if (event.type === 'failed') return { do: 'finish', verdict: verdictOf(event.reason) }
    return { do: 'finish', verdict: { result: 'inconclusive', reason: 'hook_not_run' } }
  }
  const { now } = facts
  if (facts.goneSince !== null) {
    // No process: nothing is in front, and there is nothing to close too early.
    return now - facts.goneSince >= PROCESS_GONE_MS ? next(facts, false) : { do: 'wait' }
  }
  const quiet = now - facts.lastActivityAt >= quietMs
  const tooLong = now - facts.openedAt >= LAUNCH_LIMIT_MS && now - facts.lastNewProcessAt >= quietMs
  if (!quiet && !tooLong) return { do: 'wait' }
  if (facts.inFront === null) return { do: 'ask_front' }
  if (!facts.inFront) return { do: 'finish', verdict: { result: 'inconclusive', reason: 'not_in_front' } }
  return next(facts, !facts.asked)
}

function next(facts: LaunchFacts, hung: boolean): LoopStep {
  if (facts.launch < MAX_LAUNCHES) return { do: 'relaunch', hung }
  return {
    do: 'finish',
    verdict: { result: 'inconclusive', reason: facts.downloaded ? 'timeout' : 'not_staged' },
  }
}

// ---- step 5: doubt -------------------------------------------------------------------------------------------------

export interface Attempt extends Verdict {
  /** The update's own JavaScript threw: the error names places in its code. */
  threw: boolean
  /** Torq's own reason, before it was mapped to a cause. */
  deviceReason: string | null
}

export const MAX_ATTEMPTS = 3

/**
 * Whether one run is not enough to go by: the transfer went wrong, the app as built did not stay open, or the update
 * failed without an error from its own JavaScript. A React Native app can die in its framework's own start: Fresco,
 * its image library, may not be ready when the first image is drawn. That happened in 2 of 400 checks of a good update,
 * once before the update was there and once while it ran, where Torq reports it as `js_error`.
 */
export function inDoubt(attempt: Attempt): boolean {
  if (attempt.result === 'broken_before_update') return attempt.reason === null
  if (attempt.result === 'rolled_back') return !attempt.threw
  if (attempt.result !== 'inconclusive') return false
  if (attempt.reason === 'device_refused') return attempt.deviceReason === 'hash'
  return ['install_failed', 'not_staged', 'timeout'].includes(attempt.reason ?? '')
}

/**
 * The check's verdict from its runs so far, or null to run once more. A rollback in doubt counts only when a second run
 * rolls back too, whatever the reason: the same crash is `js_error` or `not_marked` by which of them Torq saw first.
 */
export function settle(attempts: readonly Attempt[]): Verdict | null {
  const last = attempts.at(-1) as Attempt
  const verdict: Verdict = { result: last.result, reason: last.reason }
  const failedBefore = attempts.slice(0, -1).some((attempt) => attempt.result === 'rolled_back')
  if (last.result === 'rolled_back') {
    if (!inDoubt(last) || failedBefore) return verdict
    return attempts.length < MAX_ATTEMPTS ? null : { result: 'inconclusive', reason: 'unstable' }
  }
  if (failedBefore) {
    // An app that died as built never ran the update, so that run says nothing about it.
    const updateRan = last.result !== 'broken_before_update'
    return updateRan || attempts.length >= MAX_ATTEMPTS ? { result: 'inconclusive', reason: 'unstable' } : null
  }
  return inDoubt(last) && attempts.length === 1 ? null : verdict
}

/**
 * A NitroUI app whose built-in first screen throws still runs and asks for updates, so it passes the baseline. An update
 * that then fails the same way did not break it. A React Native app needs no such rule: an error that would fail an
 * update ends the app as built too, and the errors it goes on to report, such as a rejected promise, fail nothing.
 */
export function brokenBefore(verdict: Verdict, embeddedJsError: boolean): Verdict {
  return embeddedJsError && verdict.result === 'rolled_back' && verdict.reason === 'js_error'
    ? { result: 'broken_before_update', reason: 'js_error' }
    : verdict
}
