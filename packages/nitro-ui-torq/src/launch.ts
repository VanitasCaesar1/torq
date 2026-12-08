import type { LaunchResponse, TorqEvent, TorqNative, TorqState } from './types'

export const HEALTHY_AFTER_MS = 5000
export const LAUNCH_TIMEOUT_MS = 10000
const MAX_EVENTS_PER_LAUNCH = 40
const MAX_FAILED_UPDATE_IDS = 50
/** The framework this SDK runs, sent in the launch request and compared with the manifest's. */
export const FRAMEWORK = 'nitro-ui'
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
  native: TorqNative
  /** `globalThis.__torqUpdateId`: the update this runtime runs, undefined for the embedded bundle. */
  runningUpdateId: string | undefined
  frameworkId: string
  reload: () => void
  schedule: (callback: () => void, ms: number) => unknown
}

export interface HealthGate {
  /** The root component committed: start the 5 second window. */
  onCommit(): void
  /** An uncaught JavaScript error reached Torq. */
  onError(error: unknown): void
  /**
   * Runs `callback` once the gate has marked the running bundle healthy, or at once if it already has. If the bundle
   * fails its window instead, the callback never runs: the gate's own reload does.
   */
  whenHealthy(callback: () => void): void
}

/** Decides when a launch counts as healthy, and what an early error does. */
export function createHealthGate(options: HealthGateOptions): HealthGate {
  const { native, runningUpdateId, frameworkId, reload, schedule } = options
  let errored = false
  let healthy = false
  let confirmed = false
  let failureHandled = false
  const waiting: Array<() => void> = []

  return {
    onCommit() {
      schedule(() => {
        if (errored || healthy) return
        healthy = true
        // Nitro's optional converter accepts undefined and rejects null.
        native.markHealthy(runningUpdateId ?? undefined, frameworkId)
        confirmed = true
        for (const callback of waiting.splice(0)) callback()
      }, HEALTHY_AFTER_MS)
    },
    whenHealthy(callback) {
      if (confirmed) callback()
      else waiting.push(callback)
    },
    onError() {
      if (healthy) {
        native.reportEvent(JSON.stringify({ event: 'js_error' }))
        return
      }
      errored = true
      if (runningUpdateId === undefined) {
        // Reloading would run the same embedded bundle again and loop.
        native.reportEvent(JSON.stringify({ event: 'js_error' }))
        return
      }
      if (failureHandled) return
      failureHandled = true
      native.reportFailure('js_error')
      reload()
    },
  }
}

export interface LaunchCheckOptions {
  native: TorqNative
  fetch: (url: string, init?: any) => Promise<any>
  frameworkId: string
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
        value.framework === undefined ? FRAMEWORK : typeof value.framework === 'string' ? value.framework : '?',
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
function hasSignedLaunch(native: TorqNative): boolean {
  try {
    return typeof native.newLaunchNonce === 'function' && typeof native.verifyLaunchAnswer === 'function'
  } catch {
    return false
  }
}

/** What one launch check did. The update store turns it into the app's `CheckResult`. */
export type LaunchOutcome =
  | { kind: 'none' }
  /** `update` for the running id: native cleared `pending`. */
  | { kind: 'sameAsRunning' }
  /** This check's `stageUpdate` returned ''. */
  | { kind: 'staged'; manifest: ParsedManifest }
  | { kind: 'rolledBack' }
  /** The request or a download did not complete, or the download got an error status. */
  | { kind: 'network' }
  /** Anything else that went wrong. `detail` names the step, for logs only. */
  | { kind: 'failed'; detail: string }

const failed = (detail: string): LaunchOutcome => ({ kind: 'failed', detail })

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
      fields.framework = FRAMEWORK
      if (config.signedAnswers) fields.statementSeq = config.statementSeq ?? 0
    }
    // The exact bytes sent: the native check hashes them.
    const requestBody = JSON.stringify(fields)

    const response = await fetchWithTimeout(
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

    if (answer.eventsAccepted) dropSent()
    storeAnnouncements(options, answer)
    if (answer.action === 'rollBackToEmbedded') {
      native.resetToEmbedded()
      return { kind: 'rolledBack' }
    }
    if (answer.action === 'update') return await stageOffered(options, state, server, answer)
    return { kind: 'none' }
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
    options.native.setAnnouncements(JSON.stringify(list ?? []))
    options.onAnnouncements?.()
  } catch {
    // Announcements are optional.
  }
}

async function stageOffered(
  options: LaunchCheckOptions,
  state: TorqState,
  server: string,
  answer: Extract<LaunchResponse, { action: 'update' }>,
): Promise<LaunchOutcome> {
  const { native } = options
  const manifest = parseManifest(answer.manifest)
  if (manifest === null) {
    native.rejectUpdate(answer.manifest, 'invalid')
    return failed('invalid')
  }
  if (manifest.id === state.current?.id) {
    const reason = stage(options, answer, new ArrayBuffer(0))
    return reason === '' ? { kind: 'sameAsRunning' } : failed(`staging:${reason}`)
  }
  const compatible =
    manifest.frameworkId === options.frameworkId &&
    manifest.framework === FRAMEWORK &&
    manifest.requires.classes.every(options.hasHybridClass) &&
    manifest.requires.images.every(options.hasImage)
  if (!compatible) {
    native.rejectUpdate(answer.manifest, 'incompatible')
    return failed('incompatible')
  }
  const download = await fetchWithTimeout(
    options,
    `${server}${answer.bundleUrl}`,
    { method: 'GET' },
    async (reply) => ({
      ok: reply.ok === true,
      bundle: reply.ok === true ? ((await reply.arrayBuffer()) as ArrayBuffer) : null,
    }),
  )
  // torq.md counts an error status on the download as a network error.
  if (download.bundle === null) return { kind: 'network' }
  const reason = stage(options, answer, download.bundle)
  return reason === '' ? { kind: 'staged', manifest } : failed(`staging:${reason}`)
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
