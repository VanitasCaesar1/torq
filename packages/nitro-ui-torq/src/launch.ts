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
}

/** Decides when a launch counts as healthy, and what an early error does. */
export function createHealthGate(options: HealthGateOptions): HealthGate {
  const { native, runningUpdateId, frameworkId, reload, schedule } = options
  let errored = false
  let healthy = false
  let failureHandled = false

  return {
    onCommit() {
      schedule(() => {
        if (errored || healthy) return
        healthy = true
        // Nitro's optional converter accepts undefined and rejects null.
        native.markHealthy(runningUpdateId ?? undefined, frameworkId)
      }, HEALTHY_AFTER_MS)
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

interface ParsedManifest {
  id: string
  frameworkId: string
  /** The manifest's `framework`; a NitroUI release leaves it out. Any other kind of value is kept as `'?'`. */
  framework: string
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

async function fetchWithTimeout(options: LaunchCheckOptions, url: string, init: any): Promise<any> {
  const set: (callback: () => void, ms: number) => unknown = options.setTimeout ?? globalThis.setTimeout
  const clear: (handle: any) => void = options.clearTimeout ?? globalThis.clearTimeout
  const controller = new AbortController()
  const timer = set(() => controller.abort(), LAUNCH_TIMEOUT_MS)
  try {
    return await options.fetch(url, { ...init, signal: controller.signal })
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

/** Queues `active`, sends the launch request and applies its answer. Network errors are ignored. */
export async function checkForUpdate(options: LaunchCheckOptions): Promise<void> {
  const { native } = options
  try {
    native.reportEvent(JSON.stringify({ event: 'active' }))
    const state = JSON.parse(native.getState()) as TorqState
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

    const response = await fetchWithTimeout(options, `${server}/v1/launch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: requestBody,
    })
    const dropSent = () => {
      if (sent.length > 0) native.dropEvents(JSON.stringify(sent.map((event) => event.id)))
    }

    let answer: LaunchResponse
    if (v2) {
      const status: number = response.status
      if (status !== 200 && status !== 400) {
        // Not an answer the server signs. A 413 comes from the platform: with signed answers a forged one must not
        // drop the events, so they stay. Without, it is today's behaviour.
        if (status === 413 && !config.signedAnswers) dropSent()
        return
      }
      const checked = JSON.parse(native.verifyLaunchAnswer!(requestBody, status, await response.text()))
      // A rejected answer is ignored whole: no events dropped, no announcements changed, nothing rolled back or staged.
      if (checked.ok !== true) return
      if (status === 400) {
        dropSent()
        return
      }
      answer = JSON.parse(checked.answer) as LaunchResponse
    } else {
      if (!response.ok) {
        // The server refused the request (400) or the body (413): resending the same events cannot help.
        // Network errors and 5xx keep them for the next launch.
        if (response.status === 400 || response.status === 413) dropSent()
        return
      }
      answer = (await response.json()) as LaunchResponse
    }

    if (answer.eventsAccepted) dropSent()
    storeAnnouncements(options, answer)
    if (answer.action === 'rollBackToEmbedded') {
      native.resetToEmbedded()
    } else if (answer.action === 'update') {
      await applyUpdate(options, state, server, answer)
    }
  } catch {
    // Network and server errors never block a launch.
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

async function applyUpdate(
  options: LaunchCheckOptions,
  state: TorqState,
  server: string,
  answer: Extract<LaunchResponse, { action: 'update' }>,
): Promise<void> {
  const { native } = options
  const manifest = parseManifest(answer.manifest)
  if (manifest === null) {
    native.rejectUpdate(answer.manifest, 'invalid')
    return
  }
  if (manifest.id === state.current?.id) {
    native.stageUpdate(answer.manifest, answer.signature, new ArrayBuffer(0), options.frameworkId)
    return
  }
  const compatible =
    manifest.frameworkId === options.frameworkId &&
    manifest.framework === FRAMEWORK &&
    manifest.requires.classes.every(options.hasHybridClass) &&
    manifest.requires.images.every(options.hasImage)
  if (!compatible) {
    native.rejectUpdate(answer.manifest, 'incompatible')
    return
  }
  const download = await fetchWithTimeout(options, `${server}${answer.bundleUrl}`, { method: 'GET' })
  if (!download.ok) return
  const bundle = (await download.arrayBuffer()) as ArrayBuffer
  native.stageUpdate(answer.manifest, answer.signature, bundle, options.frameworkId)
}
