// The payloads of a push (notifications.md, section 5, "Payloads" and "Silent pushes"): what goes to APNs and to FCM,
// cut so it fits in 4 KB, and the two rules that skip a silent push before it is sent.
//
// Limits here are the providers' own (4 KB, 28 days) or the design's; none of them is a tuning value.

/**
 * The first `nitro-ui-torq` release whose iOS code counts only a launch that shows a screen (PR 2's NitroUI half). A
 * silent push to an older NitroUI iOS install could launch the app in the background and fail a healthy update.
 * nitro-ui-torq 0.5.0 to 0.6.1 shipped without that change, and the owner put it on hold on 2026-12-21 (#274 stays a
 * draft), so 0.7.0 ships without it too and this is 0.8.0: the release that carries PR 2's NitroUI part must be at
 * least this version, or this constant moves with it (RELEASING.md).
 */
export const MIN_SILENT_NITRO_IOS = '0.8.0'

/** APNs and FCM both refuse a payload over 4 KB. */
export const MAX_PAYLOAD_BYTES = 4096
export const DEFAULT_TTL_SECONDS = 86_400
/** FCM's limit. APNs stores up to 30 days. */
export const MAX_TTL_SECONDS = 28 * 86_400
/** Apple advises against more than a few silent pushes an hour. */
export const SILENT_PER_HOUR = 2
const MAX_COLLAPSE_ID_BYTES = 64

export interface PushOptions {
  silent?: boolean
  sound?: string
  /** A number, or `inbox_unread`, which the engine replaces with the recipient's unread inbox count when it writes the message. */
  badge?: number | 'inbox_unread'
  /** False sends at APNs priority 5. */
  urgent?: boolean
  collapseId?: string
  /** Seconds. At most 28 days. */
  ttl?: number
  channelId?: string
}

/** What a message holds that a push is made from. */
export interface PushContent {
  messageId: string
  workflowKey: string | null
  title: string | null
  body: string | null
  url: string | null
  data: Record<string, string>
  options: PushOptions
}

export interface BuiltApns {
  headers: Record<string, string>
  body: string
  truncated: boolean
}

export interface BuiltFcm {
  body: string
  truncated: boolean
}

const encoder = new TextEncoder()
const byteLength = (text: string) => encoder.encode(text).length

/** The ttl in seconds the push uses: the step's, or one day, never above 28 days and never below 0. */
export function ttlOf(options: PushOptions): number {
  const ttl = options.ttl ?? DEFAULT_TTL_SECONDS
  return Math.max(0, Math.min(MAX_TTL_SECONDS, Math.floor(ttl)))
}

/** The longest text of the code points of `text` that `fits`, ending in an ellipsis when it was cut. */
function cut(text: string, fits: (candidate: string) => boolean): string {
  if (fits(text)) return text
  const points = Array.from(text)
  let low = 0
  let high = points.length
  // Binary search for the longest prefix that fits: the size only grows with the prefix.
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (fits(`${points.slice(0, middle).join('')}…`)) low = middle
    else high = middle - 1
  }
  return low === 0 && !fits('…') ? '' : `${points.slice(0, low).join('')}…`
}

/** Puts a payload in the 4 KB limit by cutting the body, then the title. Null when even that does not fit. */
function fit(make: (title: string | null, body: string | null) => string, content: PushContent) {
  let { title, body } = content
  let text = make(title, body)
  if (byteLength(text) <= MAX_PAYLOAD_BYTES) return { text, truncated: false }
  if (body !== null) {
    body = cut(body, (candidate) => byteLength(make(title, candidate)) <= MAX_PAYLOAD_BYTES)
    text = make(title, body)
  }
  if (byteLength(text) > MAX_PAYLOAD_BYTES && title !== null) {
    title = cut(title, (candidate) => byteLength(make(candidate, body)) <= MAX_PAYLOAD_BYTES)
    text = make(title, body)
  }
  return byteLength(text) <= MAX_PAYLOAD_BYTES ? { text, truncated: true } : null
}

/** The collapse id, cut to APNs's 64 bytes. The default is the message id, so a repeat replaces the first. */
function collapseIdOf(content: PushContent): string {
  const wanted = content.options.collapseId ?? content.messageId
  let id = wanted
  while (byteLength(id) > MAX_COLLAPSE_ID_BYTES) id = id.slice(0, -1)
  return id
}

/** The APNs request: headers and the JSON body. Null when the payload can not be made small enough. */
export function buildApns(content: PushContent, topic: string, nowMs: number): BuiltApns | null {
  const { options } = content
  const silent = options.silent === true
  const headers: Record<string, string> = {
    'apns-push-type': silent ? 'background' : 'alert',
    'apns-priority': silent || options.urgent === false ? '5' : '10',
    'apns-topic': topic,
    'apns-collapse-id': collapseIdOf(content),
    'apns-expiration': String(Math.floor(nowMs / 1000) + ttlOf(options)),
    'content-type': 'application/json',
  }
  const torq = { m: content.messageId, ...(content.url === null ? {} : { u: content.url }) }
  const made = fit((title, body) => {
    if (silent) return JSON.stringify({ aps: { 'content-available': 1 }, torq })
    const aps: Record<string, unknown> = {
      alert: { ...(title === null ? {} : { title }), ...(body === null ? {} : { body }) },
      sound: options.sound ?? 'default',
    }
    if (typeof options.badge === 'number') aps.badge = options.badge
    if (content.workflowKey !== null) aps['thread-id'] = content.workflowKey
    return JSON.stringify({ aps, torq })
  }, content)
  return made === null ? null : { headers, body: made.text, truncated: made.truncated }
}

/** Keys FCM keeps for itself: a data message that uses one is refused. `workflows check` refuses them too. */
const RESERVED = /^(from|message_type|google\..*|gcm\..*)$/

/** The FCM request body. `target` is `fid` for a Firebase Installation ID and `token` otherwise. */
export function buildFcm(content: PushContent, target: { field: 'token' | 'fid'; value: string }): BuiltFcm | null {
  const { options } = content
  const silent = options.silent === true
  const data: Record<string, string> = {}
  for (const [key, value] of Object.entries(content.data)) if (!RESERVED.test(key)) data[key] = value
  data.torq_m = content.messageId
  if (content.url !== null) data.torq_u = content.url
  const ttl = `${ttlOf(options)}s`
  const made = fit((title, body) => {
    const message: Record<string, unknown> = { [target.field]: target.value }
    if (!silent) message.notification = { ...(title === null ? {} : { title }), ...(body === null ? {} : { body }) }
    message.data = data
    message.android = silent
      ? { priority: 'normal', ttl }
      : {
          priority: options.urgent === false ? 'normal' : 'high',
          ttl,
          notification: {
            ...(options.channelId === undefined ? {} : { channel_id: options.channelId }),
            tag: content.messageId,
          },
        }
    return JSON.stringify({ message })
  }, content)
  return made === null ? null : { body: made.text, truncated: made.truncated }
}

/** `[major, minor, patch]` of a version such as `0.6.0` or `1.2.3-beta.1`; missing or non-numeric parts are 0. */
function parts(version: string): [number, number, number] {
  const numbers =
    version
      .split('-')[0]
      ?.split('.')
      .map((part) => Number.parseInt(part, 10)) ?? []
  return [numbers[0] || 0, numbers[1] || 0, numbers[2] || 0]
}

/** True when `version` is older than `minimum`. */
export function olderThan(version: string, minimum: string): boolean {
  const a = parts(version)
  const b = parts(minimum)
  for (let i = 0; i < 3; i++) {
    if ((a[i] as number) !== (b[i] as number)) return (a[i] as number) < (b[i] as number)
  }
  return false
}

/**
 * Why a silent push to this install is skipped, or null: a NitroUI iOS install below `MIN_SILENT_NITRO_IOS` could be
 * launched in the background by it, and an install that already had `SILENT_PER_HOUR` in the last hour gets no more.
 */
export function silentSkipReason(
  install: { platform: string; framework: string; sdkVersion: string },
  recentSilent: number,
): 'sdk_too_old' | 'silent_rate' | null {
  if (
    install.platform === 'ios' &&
    install.framework === 'nitro-ui' &&
    olderThan(install.sdkVersion, MIN_SILENT_NITRO_IOS)
  ) {
    return 'sdk_too_old'
  }
  return recentSilent >= SILENT_PER_HOUR ? 'silent_rate' : null
}
