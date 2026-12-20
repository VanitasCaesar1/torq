// Generated from packages/torq-native-core/js/launch.ts. Edit it there.
import {
  installForStageReason,
  installForThrow,
  failedInstall,
  writeInstallReport,
  type InstallEnding,
} from './installReport'
import { encodeFrames, framesOf } from './errorFrames'
import type { LaunchResponse, TorqEvent, TorqLaunchNative, TorqState } from './types'

export const HEALTHY_AFTER_MS = 5000
export const LAUNCH_TIMEOUT_MS = 10000
const MAX_EVENTS_PER_LAUNCH = 40
const MAX_FAILED_UPDATE_IDS = 50
/** What a manifest without `framework` means: the protocol default. */
const DEFAULT_FRAMEWORK = 'nitro-ui'
export const REJECTED_WINDOW_MS = 24 * 60 * 60 * 1000

/**
 * `failedUpdateIds` for the launch request: `failed`, plus the `rejected` ids younger than 24 hours.
 * An entry with a negative age (the clock went backwards) counts as expired. At most 50, newest kept.
 */
export function failedUpdateIdsFor(state: Pick<TorqState, 'failed' | 'rejected'>, now: number): string[] {
  const ids = [...state.failed]
  for (const { id, at } of state.rejected ?? []) {
    const age = now - at
    if (age >= 0 && age < REJECTED_WINDOW_MS && !ids.includes(id)) ids.push(id)
  }
  return ids.slice(-MAX_FAILED_UPDATE_IDS)
}

export interface HealthGateOptions {
  native: TorqLaunchNative
  /** `globalThis.__torqUpdateId`: the update this runtime runs, undefined for the embedded bundle. */
  runningUpdateId: string | undefined
  frameworkId: string
  /** The framework this SDK runs. */
  framework: 'nitro-ui' | 'react-native'
  /** Returns false when no reload started (`TorqRuntime.reloadNow`); nothing, or true, counts as started. */
  reload: () => boolean | void
  schedule: (callback: () => void, ms: number) => unknown
  /** `<TorqProvider errorFrames>`: record where an update's errors were thrown. */
  errorFrames: boolean
  /** The file this update's bytecode runs from (`bundleFileOf` on the provider's own stack), null when unknown. */
  bundleFile: string | null
  /**
   * The runtime can count a load late (React Native: `onCounted` restarts the window). Then a `markHealthy` or a
   * `reportFailure` that native refused does not end the window for `whenWindowEnds`, because a counted window may
   * still follow. NitroUI leaves it false: a refusal there is a failed save and final.
   */
  countsLate?: boolean
}

export interface HealthGate {
  /** The root component committed: start the 5 second window. */
  onCommit(): void
  /**
   * An uncaught JavaScript error reached Torq. Returns true when the gate has asked for a reload, so the runtime is
   * about to be replaced; false when the error stays with this runtime (healthy, the embedded bundle, a refused
   * failure, or a reload that did not start).
   */
  onError(error: unknown): boolean
  /** The reload the gate asked for did not start (it waited first, then found nothing to restart): the app stays. */
  reloadNotStarted(): void
  /**
   * Runs `callback` once the gate has marked the running bundle healthy, or at once if it already has. If the bundle
   * fails its window instead, the callback never runs: the gate's own reload does.
   */
  whenHealthy(callback: () => void): void
  /**
   * Runs `callback` once, when the health window has ended and this runtime stays: the gate marked the bundle healthy,
   * or a failure was reported and its reload did not start. Without `countsLate` it also runs when native did not mark
   * the bundle (`windowOver`) or refused the failure. With `countsLate` (React Native) those refusals do not end it,
   * since the load may be counted later and start a new window: a first run whose load is never counted, or whose
   * counted save fails, never runs the callback in this runtime, and the next launch does. Runs at once if the window
   * already ended. If the gate's reload replaces the runtime, the callback never runs.
   */
  whenWindowEnds(callback: () => void): void
  /**
   * The load became counted (React Native, `countLaunch()`): start the window again, so it runs while the load is
   * counted. Does nothing before the first commit, or once the window has marked the bundle healthy. Returns true when
   * it cleared an error that was refused while the load was uncounted, or one that arrived after an uncounted window
   * had ended, so the caller can render the screen again.
   */
  restart(): boolean
  /**
   * Keeps a reason to report once the bundle is healthy (the asset self-check's `assets:resolver`): one `js_error`
   * event with that reason, sent once, after `markHealthy`. It never goes through `onError`, so it never fails the
   * bundle, and only the first reason is kept.
   */
  reportWhenHealthy(reason: string): void
}

/** Decides when a launch counts as healthy, and what an early error does. */
export function createHealthGate(options: HealthGateOptions): HealthGate {
  const { native, runningUpdateId, frameworkId, reload, schedule, errorFrames, bundleFile } = options
  const countsLate = options.countsLate === true
  let errored = false
  let healthy = false
  let confirmed = false
  let failureHandled = false
  let started = false
  let heldReason: string | null = null
  let reasonSent = false
  /**
   * Native refused a failure (`false`) before the load was counted. Only `restart()`, which native calls when the load
   * becomes counted, clears it. A failure refused in a counted load (its save failed) keeps the gate errored, so the
   * window never confirms that update.
   */
  let refusedUncounted = false
  /**
   * The window's timer fired and native did not mark the bundle healthy. In a counted load that is a failed save, and
   * the window is over all the same: a later error is not an early one. `restart()` clears it for the counted window.
   */
  let windowOver = false
  /** An error arrived after the window ended without a mark: the counted window has not seen it yet. */
  let lateError = false
  /** The gate asked for a reload for the error it failed on. */
  let reloadAsked = false
  /** Each window takes the next number, and only the newest one acts. */
  let window = 0
  const waiting: Array<() => void> = []
  /** The window has ended and this runtime stays, so `whenWindowEnds` callbacks run. */
  let windowEnded = false
  const endedWaiting: Array<() => void> = []

  const endWindow = () => {
    windowEnded = true
    for (const callback of endedWaiting.splice(0)) callback()
  }

  /** `js_error@<frames>` for an update's own error, else null. The embedded bundle has no map, so it sends none. */
  const reasonFor = (error: unknown): string | null => {
    if (!errorFrames || bundleFile === null || runningUpdateId === undefined) return null
    const frames = framesOf(error, bundleFile)
    return frames.length > 0 ? encodeFrames(frames) : null
  }

  const sendHeldReason = () => {
    if (heldReason === null || reasonSent || !healthy) return
    reasonSent = true
    try {
      native.reportEvent(JSON.stringify({ event: 'js_error', reason: heldReason }))
    } catch {
      // The report is optional.
    }
  }

  const startWindow = () => {
    const mine = ++window
    schedule(() => {
      if (mine !== window || errored || healthy) return
      // Nitro's optional converter accepts undefined and rejects null.
      // `false`: native did not mark it (the load shows no screen yet, or the save failed), so it is not healthy.
      // A throw (a native storage failure) counts as `false`: it must never reach React Native's fatal error handler.
      let marked: boolean | void
      try {
        marked = native.markHealthy(runningUpdateId ?? undefined, frameworkId)
      } catch {
        marked = false
      }
      if (marked === false) {
        windowOver = true
        if (!countsLate) endWindow()
        return
      }
      healthy = true
      confirmed = true
      for (const callback of waiting.splice(0)) callback()
      sendHeldReason()
      endWindow()
    }, HEALTHY_AFTER_MS)
  }

  return {
    onCommit() {
      started = true
      startWindow()
    },
    restart() {
      if (!started || healthy) return false
      windowOver = false
      // The load is counted now (R9, R11). An error before this was refused while uncounted, so it neither failed nor
      // confirmed the update: the counted window starts clean, and an error in it fails the update as usual.
      const cleared = refusedUncounted || lateError
      lateError = false
      if (refusedUncounted) {
        refusedUncounted = false
        errored = false
        failureHandled = false
      }
      startWindow()
      return cleared
    },
    reportWhenHealthy(reason) {
      heldReason ??= reason
      sendHeldReason()
    },
    whenHealthy(callback) {
      if (confirmed) callback()
      else waiting.push(callback)
    },
    whenWindowEnds(callback) {
      if (windowEnded) callback()
      else endedWaiting.push(callback)
    },
    reloadNotStarted() {
      reloadAsked = false
      // The failure was reported and nothing restarts: the window is over for this runtime.
      endWindow()
    },
    onError(error) {
      if (healthy || windowOver) {
        if (!healthy) lateError = true
        const reason = reasonFor(error)
        native.reportEvent(JSON.stringify(reason === null ? { event: 'js_error' } : { event: 'js_error', reason }))
        return false
      }
      errored = true
      if (runningUpdateId === undefined) {
        // Reloading would run the same embedded bundle again and loop.
        native.reportEvent(JSON.stringify({ event: 'js_error' }))
        return false
      }
      if (failureHandled) return reloadAsked
      failureHandled = true
      const reason = reasonFor(error)
      if (native.reportFailure(reason ?? 'js_error') === false) {
        // Nothing was rolled back (the load shows no screen, or the save failed), so there is nothing to reload for.
        // The `failed` event that would carry the reason does not exist, so the error goes as an event of its own.
        native.reportEvent(JSON.stringify(reason === null ? { event: 'js_error' } : { event: 'js_error', reason }))
        refusedUncounted = true
        if (!countsLate) endWindow()
        return false
      }
      reloadAsked = reload() !== false
      if (!reloadAsked) endWindow()
      return reloadAsked
    },
  }
}

export interface LaunchCheckOptions {
  native: TorqLaunchNative
  fetch: (url: string, init?: any) => Promise<any>
  frameworkId: string
  /** The framework this SDK runs: sent in the launch request, and a manifest's `framework` must equal it. */
  framework: 'nitro-ui' | 'react-native'
  hasHybridClass: (key: string) => boolean
  hasImage: (name: string) => boolean
  setTimeout?: (callback: () => void, ms: number) => unknown
  clearTimeout?: (handle: any) => void
  /** Epoch milliseconds; defaults to `Date.now`. */
  now?: () => number
  /** Called after the launch response's announcements were stored, so a mounted banner can read them. */
  onAnnouncements?: () => void
}

export interface ParsedManifest {
  id: string
  frameworkId: string
  /** The manifest's `message`, kept only when it is a non-empty string. */
  message?: string
  /** The manifest's `createdAt` as signed, `''` when missing. */
  createdAt: string
  /** The manifest's `framework`; a NitroUI release leaves it out. Any other kind of value is kept as `'?'`. */
  framework: string
  /** True only when the manifest has `critical: true`; any other value reads as false. */
  critical: boolean
  requires: { classes: string[]; images: string[] }
}

function parseManifest(text: string): ParsedManifest | null {
  try {
    const value = JSON.parse(text)
    if (typeof value?.id !== 'string' || typeof value.frameworkId !== 'string') return null
    const requires = value.requires ?? {}
    return {
      id: value.id,
      frameworkId: value.frameworkId,
      ...(typeof value.message === 'string' && value.message !== '' ? { message: value.message } : {}),
      createdAt: typeof value.createdAt === 'string' ? value.createdAt : '',
      critical: value.critical === true,
      framework:
        value.framework === undefined ? DEFAULT_FRAMEWORK : typeof value.framework === 'string' ? value.framework : '?',
      requires: {
        classes: Array.isArray(requires.classes) ? requires.classes : [],
        images: Array.isArray(requires.images) ? requires.images : [],
      },
    }
  } catch {
    return null
  }
}

function eventForRequest(event: TorqEvent): TorqEvent {
  const { id, type, updateId, reason, day } = event
  return reason === undefined || reason === null ? { id, type, updateId, day } : { id, type, updateId, reason, day }
}

/** A failure of `fetch`, or of reading a body: offline, a timeout, a body that stalled. */
class NetworkFailure extends Error {}

/**
 * Sends the request and runs `read` on the response, all inside one 10-second timer: a body that stalls counts too. Any
 * failure of the request or of `read` rejects with `NetworkFailure`, so `read` must only read, never judge.
 */
async function fetchWithTimeout<T>(
  options: LaunchCheckOptions,
  url: string,
  init: any,
  read: (response: any) => Promise<T>,
): Promise<T> {
  const set: (callback: () => void, ms: number) => unknown = options.setTimeout ?? globalThis.setTimeout
  const clear: (handle: any) => void = options.clearTimeout ?? globalThis.clearTimeout
  const controller = new AbortController()
  let expire: (error: Error) => void = () => {}
  const expired = new Promise<never>((_, reject) => {
    expire = reject
  })
  const timer = set(() => {
    controller.abort()
    // A body that ignores the abort must still end the check.
    expire(new NetworkFailure('timeout'))
  }, LAUNCH_TIMEOUT_MS)
  try {
    return await Promise.race([
      (async () => read(await options.fetch(url, { ...init, signal: controller.signal })))(),
      expired,
    ])
  } catch {
    throw new NetworkFailure('network')
  } finally {
    clear(timer)
  }
}

/**
 * Whether the native half can sign-check launch answers (protocol v2). JavaScript ships inside updates, so this code can
 * run on a binary built with an older SDK. Reading an unknown property of a native module may throw or give
 * `undefined`: both mean v1.
 */
function hasSignedLaunch(native: TorqLaunchNative): boolean {
  try {
    return typeof native.newLaunchNonce === 'function' && typeof native.verifyLaunchAnswer === 'function'
  } catch {
    return false
  }
}

/** Whether the native half can download assets. Reading an unknown property of a native module may throw: that means no. */
function hasFetchAssets(native: TorqLaunchNative): boolean {
  try {
    return typeof native.fetchAssets === 'function'
  } catch {
    return false
  }
}

/** Whether the native half can make the launch request itself (1 MiB cap, native deadline). Property access may throw. */
function hasFetchLaunch(native: TorqLaunchNative): boolean {
  try {
    return typeof native.fetchLaunch === 'function'
  } catch {
    return false
  }
}

/** Whether the native half can download the bundle to disk, capped at its signed size. Property access may throw. */
function hasDownloadUpdate(native: TorqLaunchNative): boolean {
  try {
    return typeof native.downloadUpdate === 'function'
  } catch {
    return false
  }
}

/** What the launch request gave: the status, whether it was a success, and the body when the device reads it. */
interface LaunchReply {
  status: number
  ok: boolean
  text: string
}

/** The launch answer was longer than 1 MiB: the check ends as it does for an answer that is not JSON. */
class AnswerTooLarge extends Error {}

/**
 * `native.fetchLaunch`: one POST, read in native code with a deadline and a cap. It answers `{"status","body"}`, or
 * `{"error":"timeout"|"network"|"too_large"}`. A timeout, a network error, a throw and a result nobody knows are all
 * `NetworkFailure`, as with `fetch`.
 */
async function launchNatively(native: TorqLaunchNative, url: string, body: string, v2: boolean): Promise<LaunchReply> {
  let result: any
  try {
    result = JSON.parse(await native.fetchLaunch!(url, body, LAUNCH_TIMEOUT_MS))
  } catch {
    throw new NetworkFailure('network')
  }
  if (typeof result !== 'object' || result === null) throw new NetworkFailure('network')
  if (result.error === 'too_large') throw new AnswerTooLarge('too_large')
  const { status, body: text } = result
  if (typeof status !== 'number' || !Number.isInteger(status) || typeof text !== 'string') {
    throw new NetworkFailure('network')
  }
  const ok = status >= 200 && status < 300
  // Only an answer the device will read is read: v2 reads 200 and 400, v1 any success.
  const readable = v2 ? status === 200 || status === 400 : ok
  return { status, ok, text: readable ? text : '' }
}

/** Whether the manifest names an asset list. Native checks the field itself: this only decides whether to ask. */
function namesAssets(manifest: string): boolean {
  try {
    const assets = JSON.parse(manifest)?.assets
    return typeof assets === 'object' && assets !== null
  } catch {
    return false
  }
}

/**
 * What an outcome that has an answer says about the running release. `currentUpdateId` is the id the request named,
 * `pending ?? current`, so it is the running release only when nothing was staged in this runtime.
 */
export interface AnswerInfo {
  /** The answer's `currentLabel` when it is a positive whole number, else null. */
  currentLabel: number | null
  /** The `currentUpdateId` the request carried. */
  currentUpdateId: string | null
}

/** What one launch check did. The update store turns it into the app's `CheckResult`. */
export type LaunchOutcome =
  | ({ kind: 'none' } & AnswerInfo)
  /** `update` for the running id: native cleared `pending`. */
  | ({ kind: 'sameAsRunning' } & AnswerInfo)
  /** This check's `stageUpdate` returned ''. `label` is the offered release's label, or null. */
  | ({ kind: 'staged'; manifest: ParsedManifest; label: number | null } & AnswerInfo)
  | ({ kind: 'rolledBack' } & AnswerInfo)
  /**
   * The request or a download did not complete, or the download got an error status (kept in `status`). A failed
   * download came after an answer, so it carries the answer's fields; a failed request has none.
   */
  | ({ kind: 'network'; label?: number | null; status?: number } & Partial<AnswerInfo>)
  /**
   * Anything else that went wrong. `detail` names the step, for logs only. A failure after the answer was read also
   * carries the answer's fields, and `label` when the answer offered an update.
   */
  | ({ kind: 'failed'; detail: string; label?: number | null } & Partial<AnswerInfo>)

const failed = (detail: string) => ({ kind: 'failed' as const, detail })

/** A label as the SDK keeps it: a positive whole number, else null. A value of another kind is never an error. */
function readLabel(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null
}

/**
 * Queues `active`, sends the launch request and applies its answer. It never rejects and never blocks a launch: what
 * went wrong comes back as the outcome.
 */
export async function runLaunchCheck(options: LaunchCheckOptions): Promise<LaunchOutcome> {
  const { native } = options
  try {
    native.reportEvent(JSON.stringify({ event: 'active' }))
    let state: TorqState
    try {
      state = JSON.parse(native.getState()) as TorqState
      if (typeof state.config?.server !== 'string') return failed('state')
    } catch {
      return failed('state')
    }
    const { config } = state
    const server = config.server.replace(/\/+$/, '')
    const sent = state.events.slice(0, MAX_EVENTS_PER_LAUNCH)
    const v2 = hasSignedLaunch(native)

    const fields: Record<string, unknown> = {
      appId: config.appId,
      platform: config.platform,
      channel: config.channel,
      installId: state.installId,
      binaryVersion: config.binaryVersion,
      frameworkId: options.frameworkId,
      currentUpdateId: state.pending?.id ?? state.current?.id ?? null,
      failedUpdateIds: failedUpdateIdsFor(state, (options.now ?? Date.now)()),
      events: sent.map(eventForRequest),
    }
    if (v2) {
      fields.nonce = native.newLaunchNonce!()
      fields.framework = options.framework
      if (config.signedAnswers) fields.statementSeq = config.statementSeq ?? 0
    }
    // Native reads it from the store build, so an update cannot change what its build reports.
    if (Number.isInteger(config.bytecodeVersion)) fields.bytecodeVersion = config.bytecodeVersion
    // The exact bytes sent: the native check hashes them.
    const requestBody = JSON.stringify(fields)

    let response: LaunchReply
    if (hasFetchLaunch(native)) {
      try {
        response = await launchNatively(native, `${server}/v1/launch`, requestBody, v2)
      } catch (error) {
        // An answer over the cap is read like one that is not JSON: nothing is dropped, nothing is installed.
        if (error instanceof AnswerTooLarge) return failed('answer')
        throw error
      }
    } else {
      response = await fetchWithTimeout(
        options,
        `${server}/v1/launch`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: requestBody },
        async (reply) => {
          const status: number = reply.status
          // Only an answer the device will read is read: v2 reads 200 and 400, v1 any success.
          const ok = reply.ok === true
          const readable = v2 ? status === 200 || status === 400 : ok
          return { status, ok, text: readable ? ((await reply.text()) as string) : '' }
        },
      )
    }
    const dropSent = () => {
      if (sent.length > 0) native.dropEvents(JSON.stringify(sent.map((event) => event.id)))
    }

    let answer: LaunchResponse
    if (v2) {
      const { status } = response
      if (status !== 200 && status !== 400) {
        // Not an answer the server signs. A 413 comes from the platform: with signed answers a forged one must not
        // drop the events, so they stay. Without, it is today's behaviour.
        if (status === 413 && !config.signedAnswers) dropSent()
        return failed('server')
      }
      let checked: { ok?: unknown; answer?: string }
      try {
        checked = JSON.parse(native.verifyLaunchAnswer!(requestBody, status, response.text))
      } catch {
        return failed('answer')
      }
      // A rejected answer is ignored whole: no events dropped, no announcements changed, nothing rolled back or staged.
      if (checked?.ok !== true) return failed('answer')
      if (status === 400) {
        dropSent()
        return failed('server')
      }
      try {
        answer = JSON.parse(checked.answer as string) as LaunchResponse
      } catch {
        return failed('answer')
      }
    } else {
      if (!response.ok) {
        // The server refused the request (400) or the body (413): resending the same events cannot help.
        // Network errors and 5xx keep them for the next launch.
        if (response.status === 400 || response.status === 413) dropSent()
        return failed('server')
      }
      try {
        answer = JSON.parse(response.text) as LaunchResponse
      } catch {
        return failed('answer')
      }
    }
    if (typeof answer !== 'object' || answer === null) return failed('answer')

    // From here on the answer is read, and every outcome says what it told about the running release.
    const info: AnswerInfo = {
      currentLabel: readLabel(answer.currentLabel),
      currentUpdateId: fields.currentUpdateId as string | null,
    }
    const label = answer.action === 'update' ? readLabel(answer.label) : null
    try {
      if (answer.eventsAccepted) dropSent()
      storeAnnouncements(options, answer)
      if (answer.action === 'rollBackToEmbedded') {
        native.resetToEmbedded()
        return { kind: 'rolledBack', ...info }
      }
      if (answer.action === 'update') return { ...(await offer(options, state, server, answer, label)), ...info }
      return { kind: 'none', ...info }
    } catch (error) {
      return {
        ...(error instanceof NetworkFailure ? { kind: 'network' as const } : failed('unexpected')),
        label,
        ...info,
      }
    }
  } catch (error) {
    // Network and server errors never block a launch.
    return error instanceof NetworkFailure ? { kind: 'network' } : failed('unexpected')
  }
}

/**
 * Hands the response's announcements to native, an empty list when it has none. A failed launch never reaches this, so
 * the stored ones stay. It has its own try/catch and runs before the update is applied: an announcement problem can
 * neither stop nor change what happens to the update.
 */
function storeAnnouncements(options: LaunchCheckOptions, answer: LaunchResponse): void {
  try {
    const list = answer.announcements
    if (list !== undefined && !Array.isArray(list)) return
    options.native.setAnnouncements?.(JSON.stringify(list ?? []))
    options.onAnnouncements?.()
  } catch {
    // Announcements are optional.
  }
}

/** What `stageOffered` decides: a `LaunchOutcome` without the answer's own fields, which the caller adds. */
type StagingOutcome =
  | { kind: 'sameAsRunning' }
  | { kind: 'staged'; manifest: ParsedManifest; label: number | null }
  | { kind: 'network'; label: number | null; status?: number }
  | { kind: 'failed'; detail: string; label: number | null }

/** What `stageOffered` returns: the outcome, and what the install report says (null when nothing was installed). */
interface Offered {
  outcome: StagingOutcome
  install: InstallEnding['install'] | null
}

/** Where `stageOffered` is, so a throw can still be reported. */
interface Progress {
  step: 'download' | 'verify' | 'stage'
  releaseId: string | null
}

/**
 * Runs `stageOffered` and writes the install report: one for every return or throw, except a successful
 * `sameAsRunning`. A throw is rethrown after the write, so `runLaunchCheck` handles it as it always did.
 */
async function offer(
  options: LaunchCheckOptions,
  state: TorqState,
  server: string,
  answer: Extract<LaunchResponse, { action: 'update' }>,
  label: number | null,
): Promise<StagingOutcome> {
  const progress: Progress = { step: 'verify', releaseId: null }
  const at = () => (options.now ?? Date.now)()
  let offered: Offered
  try {
    offered = await stageOffered(options, state, server, answer, label, progress)
  } catch (error) {
    const install = installForThrow(progress.step, error instanceof NetworkFailure)
    writeInstallReport(options.native, { releaseId: progress.releaseId, label, install }, at())
    throw error
  }
  if (offered.install !== null) {
    writeInstallReport(options.native, { releaseId: progress.releaseId, label, install: offered.install }, at())
  }
  return offered.outcome
}

async function stageOffered(
  options: LaunchCheckOptions,
  state: TorqState,
  server: string,
  answer: Extract<LaunchResponse, { action: 'update' }>,
  label: number | null,
  progress: Progress,
): Promise<Offered> {
  const { native } = options
  const manifest = parseManifest(answer.manifest)
  if (manifest === null) {
    native.rejectUpdate(answer.manifest, 'invalid')
    return { outcome: { ...failed('invalid'), label }, install: failedInstall('verify', 'invalid') }
  }
  progress.releaseId = manifest.id
  if (manifest.id === state.current?.id) {
    progress.step = 'stage'
    if (hasDownloadUpdate(native)) {
      // Native answers `same` for the running release before any request.
      return downloadedNatively(await downloadNatively(options, server, answer), manifest, label)
    }
    const reason = stage(options, answer, new ArrayBuffer(0))
    if (reason === '') return { outcome: { kind: 'sameAsRunning' }, install: null }
    return { outcome: { ...failed(`staging:${reason}`), label }, install: installForStageReason(reason) }
  }
  const compatible =
    manifest.frameworkId === options.frameworkId &&
    manifest.framework === options.framework &&
    manifest.requires.classes.every(options.hasHybridClass) &&
    manifest.requires.images.every(options.hasImage)
  if (!compatible) {
    native.rejectUpdate(answer.manifest, 'incompatible')
    return { outcome: { ...failed('incompatible'), label }, install: failedInstall('verify', 'incompatible') }
  }
  if (namesAssets(answer.manifest) && hasFetchAssets(native)) {
    progress.step = 'download'
    const ended = await fetchAssetFiles(native, answer, options.frameworkId, label)
    if (ended !== null) return ended
  }
  progress.step = 'download'
  if (hasDownloadUpdate(native))
    return downloadedNatively(await downloadNatively(options, server, answer), manifest, label)
  const download = await fetchWithTimeout(
    options,
    `${server}${answer.bundleUrl}`,
    { method: 'GET' },
    async (reply) => ({
      ok: reply.ok === true,
      status: reply.status as unknown,
      bundle: reply.ok === true ? ((await reply.arrayBuffer()) as ArrayBuffer) : null,
    }),
  )
  if (download.bundle === null) {
    // torq.md counts an error status on the download as a network error; only the report tells it apart.
    const status = typeof download.status === 'number' ? { status: download.status } : {}
    return { outcome: { kind: 'network', label, ...status }, install: failedInstall('download', 'server') }
  }
  progress.step = 'stage'
  const reason = stage(options, answer, download.bundle)
  if (reason === '') return { outcome: { kind: 'staged', manifest, label }, install: { outcome: 'staged' } }
  return { outcome: { ...failed(`staging:${reason}`), label }, install: installForStageReason(reason) }
}

/**
 * Native `downloadUpdate`: checks the manifest, writes the bundle to disk up to its signed size and stages it. Answers
 * `''` (staged), `same`, `missing`, `server:<status>`, `network`, `storage`, or a staging reason. A throw is `threw`.
 */
async function downloadNatively(
  options: LaunchCheckOptions,
  server: string,
  answer: Extract<LaunchResponse, { action: 'update' }>,
): Promise<unknown> {
  try {
    return await options.native.downloadUpdate!(
      answer.manifest,
      answer.signature,
      `${server}${answer.bundleUrl}`,
      options.frameworkId,
      LAUNCH_TIMEOUT_MS,
    )
  } catch {
    return 'threw'
  }
}

/** How a check ends for what `downloadNatively` answered. The table is in torq.md's device section. */
function downloadedNatively(reason: unknown, manifest: ParsedManifest, label: number | null): Offered {
  if (reason === '') return { outcome: { kind: 'staged', manifest, label }, install: { outcome: 'staged' } }
  if (reason === 'same') return { outcome: { kind: 'sameAsRunning' }, install: null }
  if (reason === 'missing') {
    // As an error status on the bundle: the report tells it apart.
    return { outcome: { kind: 'network', label, status: 404 }, install: failedInstall('download', 'server') }
  }
  if (typeof reason === 'string' && /^server:[0-9]{1,3}$/.test(reason)) {
    return {
      outcome: { kind: 'network', label, status: Number(reason.slice('server:'.length)) },
      install: failedInstall('download', 'server'),
    }
  }
  if (reason === 'network')
    return { outcome: { kind: 'network', label }, install: failedInstall('download', 'network') }
  if (reason === 'storage') {
    return { outcome: { ...failed('staging:storage'), label }, install: failedInstall('stage', 'storage') }
  }
  if (typeof reason === 'string' && STAGING_REASONS.includes(reason)) {
    return { outcome: { ...failed(`staging:${reason}`), label }, install: installForStageReason(reason) }
  }
  return { outcome: { ...failed('staging:threw'), label }, install: installForStageReason('threw') }
}

/** The reasons native staging gives, and the only ones `downloadUpdate` may answer besides the ones above. */
const STAGING_REASONS: readonly string[] = [
  'hash',
  'bytecode',
  'invalid',
  'signature',
  'incompatible',
  'failed_before',
  'write_failed',
]

/**
 * Asks native to download the release's asset list and check every entry, before the bundle is downloaded. Returns null
 * when it answers `''` (go on to the bundle), else how the check ends. The answer table is update-assets.md section 4.
 */
async function fetchAssetFiles(
  native: TorqLaunchNative,
  answer: Extract<LaunchResponse, { action: 'update' }>,
  frameworkId: string,
  label: number | null,
): Promise<Offered | null> {
  let reason: unknown
  try {
    reason = await native.fetchAssets!(answer.manifest, answer.signature, frameworkId)
  } catch {
    reason = undefined
  }
  if (reason === '') return null
  switch (reason) {
    case 'missing':
      // The server has no such object: the same as an error status on the bundle's download.
      return { outcome: { kind: 'network', label, status: 404 }, install: failedInstall('download', 'server') }
    case 'server':
      return { outcome: { kind: 'network', label }, install: failedInstall('download', 'server') }
    case 'network':
      return { outcome: { kind: 'network', label }, install: failedInstall('download', 'network') }
    case 'storage':
      return { outcome: { ...failed('assets:storage'), label }, install: failedInstall('stage', 'storage') }
    case 'hash':
    case 'invalid':
    case 'signature':
    case 'incompatible':
    case 'failed_before':
      return { outcome: { ...failed(`assets:${reason}`), label }, install: installForStageReason(reason) }
    default:
      // A rejected promise, a throw, or an answer nobody knows.
      return { outcome: { ...failed('assets:threw'), label }, install: failedInstall('download', 'unknown') }
  }
}

/** Native `stageUpdate`: '' when it staged, otherwise the reason. A throw is the reason `threw`. */
function stage(
  options: LaunchCheckOptions,
  answer: Extract<LaunchResponse, { action: 'update' }>,
  bundle: ArrayBuffer,
): string {
  try {
    return options.native.stageUpdate(answer.manifest, answer.signature, bundle, options.frameworkId)
  } catch {
    return 'threw'
  }
}
