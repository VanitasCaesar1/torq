import type { TorqNative } from './nitroNative'

// Feedback: a report an app user writes, with a screenshot if they choose. It waits in native's queue until the server
// has it. This file is apart from the update logic: it reads no update field, it is never called by `runLaunchCheck`,
// and every error in it is caught, so feedback cannot change an update check, a verification or a rollback.
// Messages, emails and screenshots are the user's: nothing here logs them.

export type FeedbackNative = Pick<
  TorqNative,
  | 'getState'
  | 'getDeviceInfo'
  | 'captureScreenshot'
  | 'queueFeedback'
  | 'getQueuedFeedback'
  | 'dropQueuedFeedback'
  | 'readQueuedScreenshot'
  | 'getSentFeedback'
  | 'recordFeedbackReplies'
>

/** The server's limits on a report (`FEEDBACK_LIMITS` in torq-protocol), in UTF-16 units as the server counts. */
export const FEEDBACK_LIMITS = { message: 4000, email: 254, screen: 128, locale: 35, os: 64, model: 64 } as const
/** A screenshot is scaled to this many pixels on its long edge, and encoded as a JPEG of this quality (0 to 1). */
export const SCREENSHOT_MAX_EDGE = 1600
export const SCREENSHOT_QUALITY = 0.8
/** A report with a screenshot is up to 1.6 MiB: more time than a launch request gets. */
export const FEEDBACK_TIMEOUT_MS = 30000
export const REPLIES_TIMEOUT_MS = 10000
/** At launch, the replies of a report are asked for at most this often. */
export const REPLIES_EVERY_MS = 60 * 60 * 1000

export interface FeedbackInput {
  /** 1 to 4,000 characters, not blank. */
  message: string
  /** Only what the person typed. Longer than 254 characters is not sent. */
  email?: string
  /** The name of the screen the person was on. Cut to 128 characters. */
  screen?: string
  /** Attach a screenshot of the app's window. Taken when this is called. */
  screenshot?: boolean
}

export interface FeedbackResult {
  /** The report's number in the console, or null when it could not be sent now: it is saved and goes out later. */
  number: number | null
}

/** Why `sendFeedback` refused: the message is empty or too long, or Torq is not set up in this app. */
export class TorqFeedbackError extends Error {
  constructor(
    readonly code: 'invalid_message' | 'unavailable',
    message: string,
  ) {
    super(message)
    this.name = 'TorqFeedbackError'
  }
}

export interface FeedbackDeps {
  native: FeedbackNative
  fetch: (url: string, init?: any) => Promise<any>
  setTimeout?: (callback: () => void, ms: number) => unknown
  clearTimeout?: (handle: any) => void
  /** Epoch milliseconds; defaults to `Date.now`. */
  now?: () => number
  /** The update this runtime runs; defaults to `globalThis.__torqUpdateId`. */
  runningUpdateId?: string | undefined
  /** A multipart boundary, for the tests. */
  boundary?: () => string
  /**
   * Resolves when a request may go out: on an update's first run, once its health window has ended, because a memory
   * kill inside the window, caused by what the server sent, would fail a good update. Defaults to at once.
   */
  afterFirstRunWindow?: () => Promise<void>
}

interface StateRead {
  installId: string
  config: { server: string; appId: string; channel: string; platform: string; binaryVersion: string }
}

function readState(native: FeedbackNative): StateRead | null {
  try {
    const state = JSON.parse(native.getState())
    const config = state?.config
    if (typeof state?.installId !== 'string' || typeof config?.server !== 'string' || config.server === '') return null
    for (const key of ['appId', 'channel', 'platform', 'binaryVersion'])
      if (typeof config[key] !== 'string') return null
    return { installId: state.installId, config }
  } catch {
    return null
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function deviceFields(native: FeedbackNative): Record<'locale' | 'os' | 'model', string | undefined> {
  try {
    const info = JSON.parse(native.getDeviceInfo())
    const field = (key: 'locale' | 'os' | 'model') =>
      typeof info?.[key] === 'string' && info[key] !== ''
        ? (info[key] as string).slice(0, FEEDBACK_LIMITS[key])
        : undefined
    return { locale: field('locale'), os: field('os'), model: field('model') }
  } catch {
    return { locale: undefined, os: undefined, model: undefined }
  }
}

function present<T extends Record<string, string | undefined>>(fields: T): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(fields)) if (value !== undefined && value !== '') out[key] = value
  return out
}

/** Keeps the call after another one has finished, and never rejects, so one failed run does not block the next. */
let flushChain: Promise<unknown> = Promise.resolve()

/**
 * Queues a report, then tries to send the queue. Resolves with the report's number once the server has it, or with
 * `{ number: null }` when it could not be sent now (offline, a server error, feedback off): the report waits in the
 * queue and goes out at a later launch. Rejects with `TorqFeedbackError` when nothing was queued.
 */
export async function sendFeedback(deps: FeedbackDeps, input: FeedbackInput): Promise<FeedbackResult> {
  const { native } = deps
  const message = (input as Partial<FeedbackInput> | null)?.message
  if (typeof message !== 'string' || message.trim() === '') {
    throw new TorqFeedbackError('invalid_message', 'The message is empty.')
  }
  if (message.length > FEEDBACK_LIMITS.message) {
    throw new TorqFeedbackError('invalid_message', `The message is over ${FEEDBACK_LIMITS.message} characters.`)
  }
  const state = readState(native)
  if (state === null) throw new TorqFeedbackError('unavailable', 'Torq is not set up in this app.')

  const running = 'runningUpdateId' in deps ? deps.runningUpdateId : globalThis.__torqUpdateId
  const email = typeof input.email === 'string' && input.email.length <= FEEDBACK_LIMITS.email ? input.email : undefined
  const screen = typeof input.screen === 'string' ? input.screen.slice(0, FEEDBACK_LIMITS.screen) : undefined
  const report = present({
    appId: state.config.appId,
    platform: state.config.platform,
    channel: state.config.channel,
    installId: state.installId,
    binaryVersion: state.config.binaryVersion,
    currentUpdateId: typeof running === 'string' && UUID.test(running) ? running : undefined,
    message,
    email,
    screen,
    ...deviceFields(native),
  })

  // Taken last, as close to the call as possible. Anything that goes wrong sends the report without a picture.
  let path = ''
  if (input.screenshot === true) {
    try {
      path = native.captureScreenshot(SCREENSHOT_MAX_EDGE, SCREENSHOT_QUALITY)
    } catch {
      path = ''
    }
  }
  let id = ''
  try {
    id = native.queueFeedback(JSON.stringify(report), path)
  } catch {
    id = ''
  }
  if (id === '') throw new TorqFeedbackError('unavailable', 'The report could not be saved.')

  const sent = await flushFeedback(deps)
  return { number: sent.get(id) ?? null }
}

interface QueuedReport {
  id: string
  report: Record<string, string>
  screenshot: boolean
}

function readQueue(native: FeedbackNative): QueuedReport[] {
  try {
    const list: unknown = JSON.parse(native.getQueuedFeedback())
    if (!Array.isArray(list)) return []
    return list.filter(
      (item): item is QueuedReport =>
        typeof item?.id === 'string' && typeof item.report === 'object' && item.report !== null,
    )
  } catch {
    return []
  }
}

/** The report JSON as ASCII: every character above U+007E is a `\u` escape, so the body needs no UTF-8 encoder. */
function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

function asciiBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0x7f
  return bytes
}

function randomBoundary(): string {
  let token = ''
  for (let i = 0; i < 24; i++) token += Math.floor(Math.random() * 16).toString(16)
  return `torq-${token}`
}

/** The multipart body of `POST /v1/feedback`: a `report` part of JSON, and a `screenshot` part when there is one. */
export function buildFeedbackBody(
  report: Record<string, string>,
  screenshot: ArrayBuffer | Uint8Array | null,
  boundary: string = randomBoundary(),
): { body: ArrayBuffer; contentType: string } {
  const picture =
    screenshot === null ? null : screenshot instanceof Uint8Array ? screenshot : new Uint8Array(screenshot)
  const head = asciiBytes(
    `--${boundary}\r\nContent-Disposition: form-data; name="report"\r\nContent-Type: application/json\r\n\r\n${asciiJson(report)}\r\n`,
  )
  const part =
    picture === null
      ? null
      : asciiBytes(
          `--${boundary}\r\nContent-Disposition: form-data; name="screenshot"; filename="screenshot.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`,
        )
  const tail = asciiBytes(`${picture === null ? '' : '\r\n'}--${boundary}--\r\n`)
  const body = new Uint8Array(head.length + (part?.length ?? 0) + (picture?.length ?? 0) + tail.length)
  let offset = 0
  for (const chunk of [head, part, picture, tail]) {
    if (chunk === null) continue
    body.set(chunk, offset)
    offset += chunk.length
  }
  return { body: body.buffer as ArrayBuffer, contentType: `multipart/form-data; boundary=${boundary}` }
}

async function fetchWithTimeout(deps: FeedbackDeps, url: string, init: any, ms: number): Promise<any> {
  const set: (callback: () => void, ms: number) => unknown = deps.setTimeout ?? globalThis.setTimeout
  const clear: (handle: any) => void = deps.clearTimeout ?? globalThis.clearTimeout
  const controller = new AbortController()
  const timer = set(() => controller.abort(), ms)
  try {
    return await deps.fetch(url, { ...init, signal: controller.signal })
  } finally {
    clear(timer)
  }
}

type Outcome = { kind: 'sent'; number: number; replyToken: string } | { kind: 'refused' } | { kind: 'retry' }

/** One report. A 400 or 413 with a screenshot is tried again without it, so the words still arrive. */
async function post(deps: FeedbackDeps, server: string, item: QueuedReport): Promise<Outcome> {
  let picture: Uint8Array | null = null
  if (item.screenshot) {
    try {
      const bytes = new Uint8Array(deps.native.readQueuedScreenshot(item.id))
      picture = bytes.length > 0 ? bytes : null
    } catch {
      picture = null
    }
  }
  for (const attempt of picture === null ? [null] : [picture, null]) {
    const { body, contentType } = buildFeedbackBody(item.report, attempt, deps.boundary?.())
    const response = await fetchWithTimeout(
      deps,
      `${server}/v1/feedback`,
      { method: 'POST', headers: { 'content-type': contentType }, body },
      FEEDBACK_TIMEOUT_MS,
    )
    if (response.ok) {
      try {
        const answer = await response.json()
        if (
          Number.isInteger(answer?.number) &&
          answer.number > 0 &&
          typeof answer.replyToken === 'string' &&
          answer.replyToken !== ''
        ) {
          return { kind: 'sent', number: answer.number, replyToken: answer.replyToken }
        }
      } catch {
        // The server stored it; see below.
      }
      // Stored, but the answer is not one we can use: sending it again would only make a second report.
      return { kind: 'refused' }
    }
    if (response.status === 400 || response.status === 413) {
      if (attempt !== null) continue
      return { kind: 'refused' }
    }
    // 404 (feedback is off), 429, 5xx: the same server will say the same to the next report.
    return { kind: 'retry' }
  }
  return { kind: 'retry' }
}

/**
 * Sends the queued reports, oldest first, and stops at the first one the server could not take for now. Resolves with
 * the number of each report sent in this run, by queue id. Never rejects. Runs one at a time: a call made while another
 * runs waits for it, so a report is not sent twice.
 */
export function flushFeedback(deps: FeedbackDeps): Promise<Map<string, number>> {
  const run = flushChain.then(
    () => flushOnce(deps),
    () => flushOnce(deps),
  )
  flushChain = run
  return run
}

async function flushOnce(deps: FeedbackDeps): Promise<Map<string, number>> {
  const sent = new Map<string, number>()
  try {
    const state = readState(deps.native)
    if (state === null) return sent
    const server = state.config.server.replace(/\/+$/, '')
    const queue = readQueue(deps.native)
    if (queue.length === 0) return sent
    await deps.afterFirstRunWindow?.()
    for (const item of queue) {
      const outcome = await post(deps, server, item)
      if (outcome.kind === 'retry') break
      if (outcome.kind === 'sent') {
        deps.native.dropQueuedFeedback(item.id, outcome.number, outcome.replyToken)
        sent.set(item.id, outcome.number)
      } else {
        deps.native.dropQueuedFeedback(item.id, 0, '')
      }
    }
  } catch {
    // Offline, or a timeout: the reports stay in the queue for the next launch.
  }
  return sent
}
