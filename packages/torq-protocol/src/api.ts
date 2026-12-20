import { HEX64, SLUG, isRecord } from './guards'
import {
  MAX_BUILD_NUMBER_FLOOR,
  type BuildNumberRequest,
  type CreateStoreUploadRequest,
  type Experiment,
  type RegisterBinaryRequest,
  type StoreUploadState,
  type UpdateStoreUploadRequest,
} from './console'
import type { Platform } from './manifest'

export const EVENT_TYPES = [
  'downloaded',
  'applied',
  'active',
  'failed',
  'js_error',
  'hook_not_run',
  'answer_rejected',
] as const
export type EventType = (typeof EVENT_TYPES)[number]

/** Reasons Torq itself produces. `reason` on an event is still a free string (at most 128 chars). */
export const FAILURE_REASONS = [
  'not_marked',
  'incompatible',
  'load_error',
  'hook_miss',
  'js_error',
  'invalid',
  'signature',
  'hash',
  'bytecode',
  'failed_before',
] as const
export type FailureReason = (typeof FAILURE_REASONS)[number]

/** Why a device ignored a launch answer (protocol-v2.md, "Device"). Sent as the `reason` of an `answer_rejected` event. */
export const ANSWER_REJECTED_REASONS = ['unsigned', 'bad_statement', 'old_statement', 'bad_signature'] as const
export type AnswerRejectedReason = (typeof ANSWER_REJECTED_REASONS)[number]

/** The frameworks a release or a binary can be for. A launch request may carry a value outside this list. */
export const FRAMEWORKS = ['nitro-ui', 'react-native'] as const
export type Framework = (typeof FRAMEWORKS)[number]

export interface LaunchEvent {
  id: string
  type: EventType
  /** A release id, or "embedded". */
  updateId: string
  reason?: string
  /** YYYY-MM-DD, UTC. */
  day: string
}

export interface LaunchRequest {
  appId: string
  platform: Platform
  channel: string
  installId: string
  binaryVersion: string
  frameworkId: string
  currentUpdateId: string | null
  failedUpdateIds: string[]
  events: LaunchEvent[]
  /** 22-character base64url. Its presence makes this a v2 request. */
  nonce?: string
  /** Absent means `nitro-ui`. An unknown value is kept, and matches no release. */
  framework?: string
  /** Sent only by binaries with signed answers: an integer from 0 to 2^31 - 1. */
  statementSeq?: number
  /**
   * The Hermes bytecode version of the build's embedded bundle, from 1 to 2^31 - 1 (reported-bytecode.md). Sent by
   * SDKs from 0.7 on. It is unsigned, so the server stores it apart from a registered build's proven version, and the
   * CLI only warns on it.
   */
  bytecodeVersion?: number
}

/** The body of a v2 launch response: the answer as a string, and what the device needs to check it. */
export interface LaunchEnvelope {
  answer: string
  sig?: string
  statement?: string
  statementSig?: string
}

/** What the release key vouches for: the server key of one app on one server (protocol-v2.md, "The statement"). */
export interface ServerStatement {
  appId: string
  /** The server key's SPKI DER, base64. */
  key: string
  /** The signer's Unix time in seconds, from 1 to 2^31 - 1. */
  seq: number
  /** The server origin, with no trailing slash. */
  server: string
  v: 1
}

/** The `ends_at` of an announcement with no end. The launch response leaves `endsAt` out for it. */
export const OPEN_ENDED = '9999-12-31T00:00:00.000Z'

/** A message for the app's users that the server sends with the launch response (dashboard.md, "Announcements"). */
export interface Announcement {
  id: string
  title: string
  body: string
  /** An `https:` link. */
  url?: string
  /** When it stops showing; left out when it has no end. */
  endsAt?: string
}

/**
 * Fields every launch response carries. `eventsDropped` is present only when the server dropped any events.
 * `announcements` is present only when at least one announcement matches the device, newest first, at most 3.
 */
interface LaunchResponseBase {
  eventsAccepted: boolean
  eventsDropped?: number
  announcements?: Announcement[]
  /**
   * The label of the release the request's `currentUpdateId` names, when it is a release on this server for the same
   * app, platform, channel and framework id (enabled or not). Left out for the embedded bundle and an unknown id.
   */
  currentLabel?: number
}

export type LaunchResponse =
  | ({ action: 'none' } & LaunchResponseBase)
  | ({
      action: 'update'
      manifest: string
      signature: string
      bundleUrl: string
      /** The offered release's label. */
      label?: number
    } & LaunchResponseBase)
  | ({ action: 'rollBackToEmbedded' } & LaunchResponseBase)

export const ERROR_CODES = {
  invalid_request: 400,
  hash_mismatch: 400,
  size_mismatch: 400,
  unauthorized: 401,
  forbidden: 403,
  reauth_required: 403,
  not_found: 404,
  method_not_allowed: 405,
  duplicate_release: 409,
  rollout_decrease: 409,
  conflict: 409,
  experiment_running: 409,
  experiment_arm: 409,
  experiment_arms: 400,
  experiment_split: 400,
  experiment_not_found: 404,
  experiment_winner: 409,
  ramp_active: 409,
  binary_conflict: 409,
  binary_reported: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  rate_limited: 429,
  internal: 500,
  bad_gateway: 502,
  moving: 503,
} as const
export type ErrorCode = keyof typeof ERROR_CODES

export interface ApiError {
  error: ErrorCode
  message: string
}

export interface Release {
  seq: number
  id: string
  /** The release's number within its app, platform and channel (`v13`); labels never compare across them. */
  label: number
  appId: string
  platform: Platform
  channel: string
  frameworkId: string
  manifest: string
  signature: string
  bundleSha256: string
  bundleSize: number
  rolloutPercent: number
  enabled: boolean
  /** A paused release is kept by devices that run or have staged it, and offered to no new device. */
  paused: boolean
  message: string | null
  createdAt: string
  /** When a rollout, enabled or paused change last took effect; null if it never changed. */
  updatedAt: string | null
  /** The experiment this release is an arm of; kept after the end. Absent from a server older than 0.4.1. */
  experimentId?: string | null
  /** The experiment's name, from a join. Absent from a server older than 0.4.1. */
  experimentName?: string | null
  /** The arm's range `[armLo, armHi)` of 0 to 100 while it is hashed by an experiment; null otherwise. */
  armLo?: number | null
  armHi?: number | null
  /**
   * The release's `failed` events, without the reason `incompatible`, over its life. Sent only when the list was asked
   * for with `bundleSha256`; absent from a server that does not know the parameter.
   */
  failedCount?: number
}

export interface CreateReleaseResponse {
  release: Release
}

export interface ListReleasesResponse {
  releases: Release[]
}

export interface PatchReleaseRequest {
  rolloutPercent?: number
  enabled?: boolean
  paused?: boolean
}

export interface RollbackRequest {
  appId: string
  platform: Platform
  channel: string
  to?: string
}

/** `POST /v1/admin/experiments`: Start. Weights pair with `arms` in the order given; `split` defaults to even. */
export interface StartExperimentRequest {
  appId: string
  platform: Platform
  channel: string
  name: string
  /** Two or three releases, by id or label (`v21` or `21`). */
  arms: string[]
  split?: number[]
  /** 1 to 100; default 100. */
  percent?: number
}

export interface StartExperimentResponse {
  experiment: Experiment
  /** Set when a binary's `min_seq` lies between the arms' `seq`s; null otherwise. */
  warning: string | null
}

export interface ExperimentResponse {
  experiment: Experiment
}

export interface ListExperimentsResponse {
  experiments: Experiment[]
}

export interface RaiseExperimentRequest {
  percent: number
}

/** `POST /v1/admin/experiments/:id/end`: exactly one of `winner` and `none`; `rollback` marks the cause. */
export type EndExperimentRequest = { winner: string } | { none: true; rollback?: true }

export interface EndExperimentResponse {
  experiment: Experiment
  /** The arms that were live and are stopped now. */
  stopped: { id: string; label: number | null }[]
  /** Where the experiment's devices go: the winner, or the outside release (`'embedded'` when there is none). */
  next: { id: string; label: number | null } | 'embedded'
}

/** An experiment a rollback ended. */
export interface EndedExperiment {
  id: string
  name: string
}

export interface BinariesResponse {
  /** `signedAnswers` is optional until the server sends it (protocol-v2.md PR 2). */
  binaries: { frameworkId: string; firstSeen: string; signedAnswers?: boolean }[]
}

export interface InsightsRow {
  releaseId: string
  day: string
  event: string
  reason: string
  count: number
  /**
   * The release's label; null for the embedded bundle. Absent from a server older than 0.4, and from rows the
   * summaries are computed from, which do not need it.
   */
  label?: number | null
}

export interface InsightsResponse {
  rows: InsightsRow[]
}

export interface HealthResponse {
  ok: true
  version: string
  /** The highest migration number the Worker was built with. A v4.1 server leaves it out, which counts as 2. */
  schema?: number
  /** The launch protocol version. A server older than v2 leaves it out. */
  protocol?: number
  /** The current server key, `<keyId>:<base64 SPKI DER>`, or null when the server holds none. */
  serverKey?: string | null
  serverKeySlot?: 'A' | 'B' | null
  previousServerKeyId?: string | null
  previousServerKeySlot?: 'A' | 'B' | null
  /** A short text when a key slot does not parse. */
  serverKeyError?: string
  /** Where the server runs. A server older than the move support leaves it out. */
  target?: 'cloudflare' | 'docker'
  /** True while the server is in moving mode (`TORQ_MOVING=1`): it serves only health and bundles. Left out by an older server. */
  moving?: boolean
}

export const LIMITS = {
  maxString: 128,
  maxBinaryVersion: 64,
  maxFailedUpdateIds: 50,
  maxEvents: 40,
} as const

export class ValidationError extends Error {
  override name = 'ValidationError'
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DAY = /^\d{4}-\d{2}-\d{2}$/

function str(obj: Record<string, unknown>, key: string, max: number, where: string): string {
  const value = obj[key]
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new ValidationError(`${where}${key} must be a string of 1 to ${max} characters`)
  }
  return value
}

function matching(obj: Record<string, unknown>, key: string, pattern: RegExp, where: string): string {
  const value = str(obj, key, LIMITS.maxString, where)
  if (!pattern.test(value)) throw new ValidationError(`${where}${key} has an invalid format`)
  return value
}

function validDay(day: string): boolean {
  const date = new Date(`${day}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === day
}

function validateEvent(raw: unknown, index: number): LaunchEvent {
  const where = `events[${index}].`
  if (!isRecord(raw)) throw new ValidationError(`events[${index}] must be an object`)
  const id = matching(raw, 'id', UUID, where)
  const type = raw.type
  if (!EVENT_TYPES.includes(type as EventType)) {
    throw new ValidationError(`${where}type is not a known event type`)
  }
  const updateId = str(raw, 'updateId', LIMITS.maxString, where)
  if (updateId !== 'embedded' && !UUID.test(updateId)) {
    throw new ValidationError(`${where}updateId must be a UUID or "embedded"`)
  }
  const day = matching(raw, 'day', DAY, where)
  if (!validDay(day)) throw new ValidationError(`${where}day is not a valid date`)
  const event: LaunchEvent = { id, type: type as EventType, updateId, day }
  // An empty or null reason counts as no reason, so a device that writes one
  // does not get every later launch rejected with 400.
  if (raw.reason !== undefined && raw.reason !== null && raw.reason !== '') {
    event.reason = str(raw, 'reason', LIMITS.maxString, where)
  }
  return event
}

const NONCE = /^[A-Za-z0-9_-]{22}$/
const MAX_SEQ = 2 ** 31 - 1
// The 26-byte header of a P-256 SPKI DER, then 0x04 and the 64 bytes of the point.
const P256_SPKI_PREFIX = '3059301306072a8648ce3d020106082a8648ce3d030107034200'

function isP256Spki(base64: string): boolean {
  if (!/^[A-Za-z0-9+/]{121}[AQgw]==$/.test(base64)) return false
  let hex = ''
  for (const char of atob(base64)) hex += char.charCodeAt(0).toString(16).padStart(2, '0')
  return hex.length === 182 && hex.startsWith(P256_SPKI_PREFIX + '04')
}

/**
 * Validates a statement's text: a JSON object with exactly `appId`, `key`, `seq`, `server` and `v`. The caller compares
 * `appId` and `server` with its own values. Throws `ValidationError`.
 */
export function validateServerStatement(text: string): ServerStatement {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new ValidationError('statement is not valid JSON')
  }
  if (!isRecord(raw)) throw new ValidationError('statement must be an object')
  const keys = Object.keys(raw).sort().join(',')
  if (keys !== 'appId,key,seq,server,v')
    throw new ValidationError('statement must have exactly appId, key, seq, server, v')
  if (raw.v !== 1) throw new ValidationError('statement v must be 1')
  const { appId, key, seq, server } = raw
  if (typeof appId !== 'string' || !SLUG.test(appId)) throw new ValidationError('statement appId is invalid')
  if (typeof key !== 'string' || !isP256Spki(key)) throw new ValidationError('statement key must be a P-256 SPKI')
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1 || seq > MAX_SEQ) {
    throw new ValidationError('statement seq must be an integer from 1 to 2^31 - 1')
  }
  if (typeof server !== 'string' || server.length === 0) throw new ValidationError('statement server is invalid')
  return { appId, key, seq, server, v: 1 }
}

export interface ParsedLaunchRequest {
  request: LaunchRequest
  /** Events that failed validation, plus events past the first `LIMITS.maxEvents` of a longer array. */
  eventsDropped: number
}

/** Validates a `POST /v1/launch` body, ignoring invalid events. See `parseLaunchRequest`. */
export function validateLaunchRequest(body: unknown): LaunchRequest {
  return parseLaunchRequest(body).request
}

/** The fields a launch and a feedback report both open with, under the same rules. */
function identity(
  body: Record<string, unknown>,
): Pick<LaunchRequest, 'appId' | 'platform' | 'channel' | 'installId' | 'binaryVersion'> {
  const appId = matching(body, 'appId', SLUG, '')
  const platform = body.platform
  if (platform !== 'ios' && platform !== 'android') {
    throw new ValidationError('platform must be "ios" or "android"')
  }
  const channel = matching(body, 'channel', SLUG, '')
  const installId = matching(body, 'installId', UUID, '')
  const binaryVersion = str(body, 'binaryVersion', LIMITS.maxBinaryVersion, '')
  return { appId, platform, channel, installId, binaryVersion }
}

const HEX40 = /^[0-9a-f]{40}$/
const MAX_BYTECODE_VERSION = 2 ** 31 - 1

/**
 * Validates a `POST /v1/dash/binaries` body, under the launch request's field rules (`identity`). Throws
 * `ValidationError` naming the first bad field.
 */
export function parseRegisterBinary(body: unknown): RegisterBinaryRequest {
  if (!isRecord(body)) throw new ValidationError('body must be an object')
  const appId = matching(body, 'appId', SLUG, '')
  const platform = body.platform
  if (platform !== 'ios' && platform !== 'android') {
    throw new ValidationError('platform must be "ios" or "android"')
  }
  const channel = matching(body, 'channel', SLUG, '')
  const binaryVersion = str(body, 'binaryVersion', LIMITS.maxBinaryVersion, '')
  const frameworkId = matching(body, 'frameworkId', HEX64, '')
  const bundleSha256 = matching(body, 'bundleSha256', HEX64, '')
  const framework = body.framework
  if (!FRAMEWORKS.includes(framework as Framework)) {
    throw new ValidationError(`framework must be one of ${FRAMEWORKS.join(', ')}`)
  }
  const engine = str(body, 'engine', 64, '')
  if (!/^[\x20-\x7e]+$/.test(engine)) throw new ValidationError('engine must be printable characters')
  const bytecodeVersion = body.bytecodeVersion
  if (
    typeof bytecodeVersion !== 'number' ||
    !Number.isInteger(bytecodeVersion) ||
    bytecodeVersion < 1 ||
    bytecodeVersion > MAX_BYTECODE_VERSION
  ) {
    throw new ValidationError('bytecodeVersion must be an integer from 1 to 2^31 - 1')
  }
  if (typeof body.signedAnswers !== 'boolean') throw new ValidationError('signedAnswers must be true or false')
  const commit = body.commit
  if (commit !== null && (typeof commit !== 'string' || !(HEX40.test(commit) || HEX64.test(commit)))) {
    throw new ValidationError('commit must be 40 or 64 lowercase hex characters, or null')
  }
  return {
    appId,
    platform,
    frameworkId,
    binaryVersion,
    framework: framework as Framework,
    engine,
    bytecodeVersion,
    bundleSha256,
    signedAnswers: body.signedAnswers,
    channel,
    commit,
  }
}

/** The release the device runs: a UUID, or null for the store build. */
function updateIdOrNull(value: unknown): string | null {
  if (value !== null && (typeof value !== 'string' || !UUID.test(value))) {
    throw new ValidationError('currentUpdateId must be a UUID or null')
  }
  return value
}

/**
 * Validates a `POST /v1/launch` body. Throws `ValidationError` naming the first bad top-level field.
 * Each event is checked on its own: an invalid one is dropped, and only the first `LIMITS.maxEvents`
 * of a longer array are kept. Neither case throws.
 */
export function parseLaunchRequest(body: unknown): ParsedLaunchRequest {
  if (!isRecord(body)) throw new ValidationError('body must be an object')
  const { appId, platform, channel, installId, binaryVersion } = identity(body)
  const frameworkId = matching(body, 'frameworkId', HEX64, '')

  const currentUpdateId = updateIdOrNull(body.currentUpdateId)

  const failed = body.failedUpdateIds
  if (!Array.isArray(failed) || failed.length > LIMITS.maxFailedUpdateIds) {
    throw new ValidationError(`failedUpdateIds must be an array of at most ${LIMITS.maxFailedUpdateIds} UUIDs`)
  }
  const failedUpdateIds = failed.map((item, i) => {
    if (typeof item !== 'string' || !UUID.test(item)) {
      throw new ValidationError(`failedUpdateIds[${i}] must be a UUID`)
    }
    return item
  })

  const rawEvents = body.events
  if (!Array.isArray(rawEvents)) throw new ValidationError('events must be an array')
  const kept = rawEvents.slice(0, LIMITS.maxEvents)
  let eventsDropped = rawEvents.length - kept.length
  const events: LaunchEvent[] = []
  kept.forEach((raw, i) => {
    try {
      events.push(validateEvent(raw, i))
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error
      eventsDropped += 1
    }
  })

  const request: LaunchRequest = {
    appId,
    platform,
    channel,
    installId,
    binaryVersion,
    frameworkId,
    currentUpdateId,
    failedUpdateIds,
    events,
  }
  if (body.nonce !== undefined) {
    if (typeof body.nonce !== 'string' || !NONCE.test(body.nonce)) {
      throw new ValidationError('nonce must be 22 base64url characters')
    }
    request.nonce = body.nonce
  }
  if (body.framework !== undefined) request.framework = matching(body, 'framework', SLUG, '')
  if (body.statementSeq !== undefined) {
    const seq = body.statementSeq
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0 || seq > MAX_SEQ) {
      throw new ValidationError('statementSeq must be an integer from 0 to 2^31 - 1')
    }
    request.statementSeq = seq
  }
  // A bad value is dropped, not refused: a launch must not lose its events over an optional, unsigned field.
  const bytecodeVersion = body.bytecodeVersion
  if (
    typeof bytecodeVersion === 'number' &&
    Number.isInteger(bytecodeVersion) &&
    bytecodeVersion >= 1 &&
    bytecodeVersion <= MAX_BYTECODE_VERSION
  ) {
    request.bytecodeVersion = bytecodeVersion
  }
  return {
    request,
    eventsDropped,
  }
}

// ---- Feedback (dashboard.md, "Feedback (PR 21)") ----------------------------------------------------------------------

export const FEEDBACK_LIMITS = {
  message: 4000,
  email: 254,
  screen: 128,
  locale: 35,
  os: 64,
  model: 64,
  /** A screenshot: 1.5 MiB. */
  screenshotBytes: 1_572_864,
  /** The whole multipart body: 1.6 MiB, which leaves the screenshot room for the report and the multipart framing. */
  bodyBytes: 1_677_722,
} as const

/** The `report` part of `POST /v1/feedback`. Optional text fields the app leaves out, null or empty are null. */
export interface FeedbackReport {
  appId: string
  platform: Platform
  channel: string
  installId: string
  binaryVersion: string
  currentUpdateId: string | null
  message: string
  email: string | null
  screen: string | null
  locale: string | null
  os: string | null
  model: string | null
}

/** `200` from `POST /v1/feedback`. The app keeps `replyToken` to read the team's replies. */
export interface FeedbackResponse {
  number: number
  replyToken: string
}

/** `GET /v1/feedback/replies`: the one report the token belongs to. */
export interface FeedbackRepliesResponse {
  number: number
  state: 'open' | 'acknowledged' | 'resolved'
  messages: { from: 'team' | 'you'; body: string; at: string }[]
}

function text(obj: Record<string, unknown>, key: string, max: number): string | null {
  const value = obj[key]
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || value.length > max) {
    throw new ValidationError(`${key} must be a string of at most ${max} characters`)
  }
  return value
}

/**
 * Validates the `report` JSON of `POST /v1/feedback`. Throws `ValidationError` naming the first bad field. The app id,
 * platform, channel, install id, binary version and current update id follow the launch request's rules.
 */
export function parseFeedbackReport(body: unknown): FeedbackReport {
  if (!isRecord(body)) throw new ValidationError('report must be an object')
  const id = identity(body)
  const currentUpdateId = updateIdOrNull(body.currentUpdateId ?? null)
  const message = text(body, 'message', FEEDBACK_LIMITS.message)
  if (!message?.trim()) {
    throw new ValidationError(`message must be 1 to ${FEEDBACK_LIMITS.message} characters`)
  }
  const optional = (key: 'email' | 'screen' | 'locale' | 'os' | 'model') => text(body, key, FEEDBACK_LIMITS[key])
  return {
    ...id,
    currentUpdateId,
    message,
    email: optional('email'),
    screen: optional('screen'),
    locale: optional('locale'),
    os: optional('os'),
    model: optional('model'),
  }
}

/** `POST /v1/dash/build-numbers`: validates the body. Throws `ValidationError` naming the first bad field. */
export function parseBuildNumberRequest(body: unknown): BuildNumberRequest {
  if (!isRecord(body)) throw new ValidationError('body must be an object')
  const appId = matching(body, 'appId', SLUG, '')
  const platform = body.platform
  if (platform !== 'ios' && platform !== 'android') {
    throw new ValidationError('platform must be "ios" or "android"')
  }
  const floor = body.floor
  if (typeof floor !== 'number' || !Number.isInteger(floor) || floor < 0 || floor > MAX_BUILD_NUMBER_FLOOR) {
    throw new ValidationError(`floor must be an integer from 0 to ${MAX_BUILD_NUMBER_FLOOR}`)
  }
  if (body.raise !== undefined && typeof body.raise !== 'boolean')
    throw new ValidationError('raise must be true or false')
  return body.raise === undefined ? { appId, platform, floor } : { appId, platform, floor, raise: body.raise }
}

const STORE_UPLOAD_STATES: readonly StoreUploadState[] = ['uploading', 'processing', 'ready', 'failed']
/** The longest store reference the server keeps. */
const MAX_STORE_REF = 256

/** `POST /v1/dash/store-uploads`: validates the body. Throws `ValidationError` naming the first bad field. */
export function parseCreateStoreUpload(body: unknown): CreateStoreUploadRequest {
  if (!isRecord(body)) throw new ValidationError('body must be an object')
  const appId = matching(body, 'appId', SLUG, '')
  const platform = body.platform
  if (platform !== 'ios' && platform !== 'android') {
    throw new ValidationError('platform must be "ios" or "android"')
  }
  const binaryVersion = str(body, 'binaryVersion', LIMITS.maxBinaryVersion, '')
  const buildNumber = body.buildNumber
  if (
    typeof buildNumber !== 'number' ||
    !Number.isInteger(buildNumber) ||
    buildNumber < 1 ||
    buildNumber > MAX_BUILD_NUMBER_FLOOR
  ) {
    throw new ValidationError(`buildNumber must be an integer from 1 to ${MAX_BUILD_NUMBER_FLOOR}`)
  }
  const channel = matching(body, 'channel', SLUG, '')
  const store = body.store
  if (store !== 'app_store' && store !== 'play') throw new ValidationError('store must be "app_store" or "play"')
  const artifactSha256 = matching(body, 'artifactSha256', HEX64, '')
  const artifactSize = body.artifactSize
  if (typeof artifactSize !== 'number' || !Number.isSafeInteger(artifactSize) || artifactSize < 0) {
    throw new ValidationError('artifactSize must be a whole number of bytes')
  }
  const commit = body.commit
  if (commit !== null && (typeof commit !== 'string' || !(HEX40.test(commit) || HEX64.test(commit)))) {
    throw new ValidationError('commit must be 40 or 64 lowercase hex characters, or null')
  }
  if (typeof body.forced !== 'boolean') throw new ValidationError('forced must be true or false')
  return {
    appId,
    platform,
    binaryVersion,
    buildNumber,
    channel,
    store,
    artifactSha256,
    artifactSize,
    commit,
    forced: body.forced,
  }
}

/** `PATCH /v1/dash/store-uploads/<id>`: validates the body. Throws `ValidationError` naming the first bad field. */
export function parseUpdateStoreUpload(body: unknown): UpdateStoreUploadRequest {
  if (!isRecord(body)) throw new ValidationError('body must be an object')
  const state = body.state
  if (typeof state !== 'string' || !STORE_UPLOAD_STATES.includes(state as StoreUploadState)) {
    throw new ValidationError(`state must be one of ${STORE_UPLOAD_STATES.join(', ')}`)
  }
  const out: UpdateStoreUploadRequest = { state: state as StoreUploadState }
  if (body.storeRef !== undefined) out.storeRef = str(body, 'storeRef', MAX_STORE_REF, '')
  if (body.detail !== undefined) {
    if (typeof body.detail !== 'string') throw new ValidationError('detail must be text')
    out.detail = body.detail
  }
  return out
}
