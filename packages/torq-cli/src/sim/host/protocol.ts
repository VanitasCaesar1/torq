// What the gate, the slot and the CLI say to each other (docs/designs/sim-host.md, "The gate's API", "Between gate and
// slot" and "The live connection"). The gate treats what a slot sends as a stranger's, and the slot and the gate treat a
// start order the same way: every message goes through a parser here, which refuses unknown fields and sets a limit on
// every text, number and list.
import { FRAMEWORKS } from 'torq-protocol'
import { EXTRAS, type ExtraName } from '../extras'
import { SHOT_NAMES } from '../report/data'
import { SIM_ABIS, type SimBuildInfo } from '../build'
import type { SimExitCode, SimResult, SimResultName } from '../types'

export const PROTOCOL = 1
export const GATE_PORT = 7788
export const SLOT_PORT = 7789

const MB = 1024 * 1024

export const LIMITS = {
  apkBytes: 500 * MB,
  /** The bundle and all assets of one package. */
  packageBytes: 100 * MB,
  assets: 5000,
  /** Files one token may have stored, and how long after their last use. */
  storedBytesPerToken: 2048 * MB,
  /** One order needs at most 10,003: the APK, and a bundle and 5,000 assets for each of two packages. */
  storedFilesPerToken: 20_000,
  storedMs: 24 * 3600_000,
  /** One session's steps and log, and the lines of one message. */
  steps: 500,
  logBytes: 20 * MB,
  linesPerMessage: 100,
  lineLength: 4000,
  crashBytes: MB,
  /** One session's videos and log. Going on without a recording would hide what is done, so the session ends. */
  evidenceBytes: 2048 * MB,
  shotBytes: 10 * MB,
  /** The settings of a stream, and one picture of it. */
  streamSettingsBytes: 1024,
  pictureBytes: 4 * MB,
  /** One text a page sends to be typed, and one message of a page. */
  typedLength: 300,
  pageMessageBytes: 4096,
  /** The body of a request that is not a file. */
  jsonBytes: 2 * MB,
  /** The body of `POST /v1/enter`, which anybody may send. */
  enterBytes: 1024,
  /** One text message between gate and slot. A result with its crash record is the longest. */
  messageBytes: 4 * MB,
} as const

// ---- shapes --------------------------------------------------------------------------------------------------------

export type SessionState = 'starting' | 'checking' | 'open' | 'ended'

export const ENDED_BY = [
  'finished',
  'stopped',
  'idle',
  'too_long',
  'revoked',
  'failed',
  'replaced',
  'not_started',
  'slot_died',
  'gate_restarted',
] as const
export type EndedBy = (typeof ENDED_BY)[number]

export interface Session {
  /** Four characters without look-alikes. */
  id: string
  /** `SIM_NAME`. */
  host: string
  kind: 'check' | 'open'
  state: SessionState
  slot: string
  app: { applicationId: string; name: string; versionName: string; framework: string }
  /** `15`, once the slot has said it. */
  android: string | null
  update: { releaseId: string; commit: string | null; subject: string | null; dirty: boolean } | null
  /** The token's name. */
  startedBy: string
  watchers: number
  /** When it got its slot. The marks count from here. */
  createdAt: string
  /** The earlier of the two limits. */
  endsAt: string | null
  endedAt: string | null
  endedBy: EndedBy | null
  /** Why it `failed`. */
  message: string | null
  result: SimResult | null
  evidenceUntil: string
  /** `false` for a session that ended before it got the sim: the host has no report of it. */
  report?: false
}

/** One thing that happened, on the tape. */
export interface Mark {
  /** Counts from 1. */
  n: number
  /** Milliseconds since the session got its slot. */
  at: number
  kind: 'step' | 'agent' | 'person' | 'control' | 'shot'
  text: string
  tone: 'good' | 'bad' | null
}

export type SlotState = 'booting' | 'ready' | 'busy' | 'off'
export type OffReason = 'no_answer' | 'no_sdk' | 'broken'

/** The answer to `GET /v1/host`. */
export interface HostInfo {
  protocol: number
  version: string
  name: string
  origin: string | null
  slots: {
    name: string
    state: SlotState
    reason: OffReason | null
    android: string | null
    /** The last lines it sent, for `torq sim doctor --host`. */
    lines: string[]
  }[]
  cpus: number
  memoryBytes: number
  diskFreeBytes: number
  /** The emulator's version. */
  emulator: string
  /** The kind of the token that asked. A host from before this field leaves it out. */
  tokenKind?: 'person' | 'agent'
}

/** The answer to `POST /v1/sessions`. */
export interface Started {
  session: Session
  /** The session of the same token that made room. */
  replaced: string | null
}

/** One file of `GET /v1/sessions/:id/files`. */
export interface EvidenceFile {
  name: string
  size: number
  /** For a video that is finished: when its first picture came. */
  startedAt?: string
  /** The same, since the check began or, after it, the session. */
  offsetMs?: number
  seconds?: number
}

/** Who drives the sim, as one viewer sees it. */
export interface ControlState {
  by: 'nobody' | 'agent' | 'person'
  /** The viewer that gets this message is the person who drives. */
  you: boolean
  /** The agent is still being ended: input is refused until this is false. */
  stopping: boolean
}

export const SETTINGS = {
  night: ['off', 'on'],
  text: ['default', 'large', 'largest'],
  rotate: ['portrait', 'landscape'],
  network: ['normal', 'offline'],
} as const
export type Settings = { [N in keyof typeof SETTINGS]: (typeof SETTINGS)[N][number] }
/** What a session opens with. */
export const FIRST_SETTINGS: Settings = { night: 'off', text: 'default', rotate: 'portrait', network: 'normal' }

export const KEYS = [
  'back',
  'home',
  'recents',
  'enter',
  'backspace',
  'delete',
  'tab',
  'up',
  'down',
  'left',
  'right',
] as const
export type Key = (typeof KEYS)[number]

/** What a person does with the sim. `x` and `y` go from 0 to 1. */
export type Input =
  | { t: 'touch'; phase: 'down' | 'move' | 'up'; id: number; x: number; y: number }
  /** In steps of a mouse wheel. Positive `dy` shows what is further down, as in a browser. */
  | { t: 'scroll'; x: number; y: number; dx: number; dy: number }
  | { t: 'text'; text: string }
  | { t: 'key'; key: Key }
  | SettingInput
export type SettingInput = { [N in keyof Settings]: { t: 'setting'; name: N; value: Settings[N] } }[keyof Settings]

/** From a person's page. */
export type PageMessage = Input | { t: 'take' } | { t: 'give' }

export type RefusedInput = 'not_open' | 'not_driving' | 'stopping' | 'someone_drives'
/** `too_much`: more than may wait for the sim. `lost`: it was typed while the video started again. */
export type DroppedInput = 'too_much' | 'lost'

/** The body of `POST /v1/sessions/:id/links`, and of its answer. */
export interface LinkOrder {
  /** `w` watches: many uses. `p` is a person's: one use, 10 minutes. */
  kind: 'w' | 'p'
  /** Minutes a `w` link lasts at most. It never outlives the session. */
  for: number | null
}
export interface Link {
  url: string
  expiresAt: string
}

/** The body of `POST /v1/enter`: the session, and what stood after the `#` of the link. */
export interface Enter {
  session: string
  secret: string
}

export type ErrorCode =
  | 'bad_request'
  | 'wrong_host'
  | 'wrong_origin'
  | 'not_signed_in'
  | 'not_allowed'
  | 'not_found'
  | 'too_large'
  | 'wrong_hash'
  | 'missing_files'
  | 'busy'
  | 'too_many'
  | 'no_sim'
  | 'disk_full'
  | 'bad_link'
  | 'ended'
  | 'not_ended'
  | 'person_in_control'
  | 'failed'

/** The body of every refusal. */
export interface ErrorBody {
  error: { code: ErrorCode; message: string; freeAt?: string | null; reason?: OffReason | null }
}

/** `SignedPackage` with hashes in place of the files. A file's hash is its name on the gate and the slot. */
export interface PackageOrder {
  releaseId: string
  /** The signed text. */
  manifest: string
  signature: string
  /** The hash of the bundle. */
  bundle: string
  /**
   * The asset list the update names, in the words of `assets/collect.ts`. A file that is `binary` is one the APK holds:
   * nobody sends it.
   */
  assets: { path: string; sha256: string; size: number; from: 'update' | 'binary' }[] | null
  frameworkId: string
  codeSha256: string
  assetsSha256: string | null
}

export interface StartOrder {
  v: 1
  app: { name: string; framework: string }
  /** The sim build without its private key, which stays on the developer's machine. `apk` is its hash. */
  build: Omit<SimBuildInfo, 'privateKey'> & { apk: string }
  /** Null for `torq sim open`. */
  update: PackageOrder | null
  /** For `--also safety-net`. */
  broken: PackageOrder | null
  git: { commit: string | null; subject: string | null; dirty: boolean }
  nativeCode: SimResult['nativeCode']
  also: ExtraName[]
  /** False: the check is not recorded. */
  video: boolean
  keep: boolean
}

/** From the slot, as text on its socket. */
export type SlotMessage =
  | {
      t: 'hello'
      protocol: number
      version: string
      /** The random id of this start of the container. A session belongs to one. */
      boot: string
      android: string | null
      state: 'no_sdk' | 'booting' | 'ready'
      lines: string[]
    }
  | { t: 'step'; at: number; what: string; detail: string | null }
  | { t: 'log'; lines: string[] }
  | { t: 'result'; result: SimResult; crash: string | null }
  /** The app is open, and the first picture of the live stream is sent. */
  | { t: 'opened' }
  /** Where agent-device said it tapped, from 0 to 1. */
  | { t: 'touch'; x: number; y: number }
  /** Nothing that an agent started touches the sim any more. `turn` is the one of `stop-agent`. */
  | { t: 'stopped'; turn: number; daemonEnded: boolean }
  /** Something the person who drives typed will not reach the sim. */
  | { t: 'dropped'; why: DroppedInput }
  | { t: 'failed'; message: string }

/** From the gate, as text on the slot's socket. */
export type GateMessage =
  /** Already allowed: it comes from the person who drives. */
  | { t: 'input'; input: Input }
  /** Start agent-device's daemon for this session. Sent once, when the session is open and an agent wants it. */
  | { t: 'start-agent'; session: string }
  | { t: 'stop-agent'; turn: number }
  /** A person has given up control. */
  | { t: 'free-agent' }
  | { t: 'end' }

/** From the gate to a viewer of `GET /v1/sessions/:id/live`, as text. */
export type LiveMessage =
  | {
      t: 'hello'
      session: Session
      /** `view` is null for a token. */
      you: { view: string | null; may: 'watch' | 'control' }
      control: ControlState
      settings: Settings
      marks: Mark[]
      shots: string[]
      /** Null for a watcher, who does not get the log. */
      log: string[] | null
      now: number
    }
  | { t: 'session'; session: Session }
  | ({ t: 'control' } & ControlState)
  /** One of the sim's settings has another value now. */
  | SettingInput
  | { t: 'mark'; mark: Mark }
  | { t: 'log'; lines: string[] }
  /** Where a tap landed, for the ring. */
  | { t: 'touch'; x: number; y: number; by: 'agent' | 'person' }
  | { t: 'refused'; what: PageMessage['t']; why: RefusedInput | DroppedInput }
  /** Goes with every ping, which a page cannot see: a page that hears nothing knows that its connection broke. */
  | { t: 'beat' }

/** The answer to `POST /v1/sessions/:id/agent`. */
export interface AgentAccess {
  /** A `session` token: it reaches this session's agent-device routes and nothing else. */
  token: string
  baseUrl: string
  /** The name of agent-device's session. */
  session: string
  applicationId: string
  /** agent-device's version. */
  version: string
}

/** Why the gate closes a page's connection. The page does not try again after any of them. */
export const CLOSE = { viewEnded: 4401, noSession: 4404, tooMany: 4408, oldPage: 4409 } as const

/**
 * The first byte of a binary message. The slot sends all three to the gate, and the gate passes the first two on to
 * its viewers as they are.
 */
export const BINARY = { settings: 0x01, picture: 0x02, shot: 0x03 } as const

// ---- parsers -------------------------------------------------------------------------------------------------------

/** A message or a body that is not what this file says. Its text names the field, and never the value. */
export class ProtocolError extends Error {}

type Parser<T> = (value: unknown, path: string) => T
type Shape<T> = { [K in keyof T]-?: Parser<T[K]> }

function fail(path: string, wanted: string): never {
  throw new ProtocolError(`${path === '' ? 'the message' : path} must be ${wanted}`)
}

const text =
  (max: number, pattern?: RegExp): Parser<string> =>
  (value, path) =>
    typeof value === 'string' && value.length <= max && (pattern === undefined || pattern.test(value))
      ? value
      : fail(path, pattern === undefined ? `a text of at most ${max} characters` : `like ${pattern.source}`)

const flag: Parser<boolean> = (value, path) => (typeof value === 'boolean' ? value : fail(path, 'true or false'))

const whole =
  (min: number, max: number): Parser<number> =>
  (value, path) =>
    Number.isInteger(value) && (value as number) >= min && (value as number) <= max
      ? (value as number)
      : fail(path, `a whole number from ${min} to ${max}`)

const amount =
  (max: number): Parser<number> =>
  (value, path) =>
    typeof value === 'number' && value >= 0 && value <= max ? value : fail(path, `a number from 0 to ${max}`)

const oneOf =
  <T extends string | number>(values: readonly T[]): Parser<T> =>
  (value, path) =>
    values.includes(value as T) ? (value as T) : fail(path, `one of ${values.join(', ')}`)

const orNull =
  <T>(parser: Parser<T>): Parser<T | null> =>
  (value, path) =>
    value === null ? null : parser(value, path)

const nothing: Parser<null> = (value, path) => (value === null ? null : fail(path, 'null'))

const list =
  <T>(parser: Parser<T>, max: number): Parser<T[]> =>
  (value, path) =>
    Array.isArray(value) && value.length <= max
      ? value.map((item, index) => parser(item, `${path}[${index}]`))
      : fail(path, `a list of at most ${max}`)

const object =
  <T extends object>(shape: Shape<T>): Parser<T> =>
  (value, path) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return fail(path, 'an object')
    const at = (key: string): string => (path === '' ? key : `${path}.${key}`)
    // A key is a stranger's text, so the message does not repeat it.
    if (Object.keys(value).some((key) => !Object.hasOwn(shape, key))) fail(path, 'without unknown fields')
    const given = value as Record<string, unknown>
    return Object.fromEntries(
      Object.entries<Parser<unknown>>(shape).map(([key, parser]) => [key, parser(given[key], at(key))]),
    ) as T
  }

export const SHA256 = /^[0-9a-f]{64}$/
const HASH = text(64, SHA256)
/** The random id of one start of a slot. */
const BOOT = text(43, /^[A-Za-z0-9_-]{16,43}$/)
const APPLICATION_ID = text(200, /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/)
const NATIVE_CODE = oneOf(['same', 'changed', 'unknown'] as const)
const LINES = list(text(LIMITS.lineLength), LIMITS.linesPerMessage)
/** Ten hours, which no session reaches. */
const MOMENT = amount(36_000_000)

const packageOrder = object<PackageOrder>({
  releaseId: text(36, /^[0-9a-f-]{36}$/),
  manifest: text(LIMITS.jsonBytes),
  signature: text(200),
  bundle: HASH,
  assets: orNull(
    list(
      object({
        path: text(1000),
        sha256: HASH,
        size: whole(0, LIMITS.apkBytes),
        from: oneOf(['update', 'binary'] as const),
      }),
      LIMITS.assets,
    ),
  ),
  frameworkId: HASH,
  codeSha256: HASH,
  assetsSha256: orNull(HASH),
})

const linkOrder = object<LinkOrder>({ kind: oneOf(['w', 'p'] as const), for: orNull(whole(1, 24 * 60)) })

export function parseLinkOrder(value: unknown): LinkOrder {
  const given = value !== null && typeof value === 'object' && !('for' in value) ? { ...value, for: null } : value
  const order = linkOrder(given, '')
  if (order.kind === 'p' && order.for !== null) fail('for', 'null for a link of this kind')
  return order
}

export const parseEnter: (value: unknown) => Enter = (value) =>
  object<Enter>({ session: text(4, /^[0-9a-z]{4}$/), secret: text(45, /^[wp]\.[A-Za-z0-9_-]{43}$/) })(value, '')

const startOrder = object<StartOrder>({
  v: oneOf([1] as const),
  app: object({ name: text(100), framework: text(60) }),
  build: object<StartOrder['build']>({
    v: oneOf([1] as const),
    appId: text(100),
    applicationId: APPLICATION_ID,
    framework: oneOf(FRAMEWORKS),
    frameworkId: HASH,
    abi: oneOf(SIM_ABIS),
    apkSha256: HASH,
    commit: orNull(text(64)),
    dirty: flag,
    codeSha256: HASH,
    versionName: text(100),
    versionCode: whole(0, 2_100_000_000),
    publicKey: text(1000),
    madeAt: text(40),
    torqVersion: text(60),
    apk: HASH,
  }),
  update: orNull(packageOrder),
  broken: orNull(packageOrder),
  git: object({ commit: orNull(text(64)), subject: orNull(text(200)), dirty: flag }),
  nativeCode: NATIVE_CODE,
  also: list(oneOf(EXTRAS), EXTRAS.length),
  video: flag,
  keep: flag,
})

/** The assets of a package that are sent, once each. The others are in the APK. */
export function sentAssets(item: PackageOrder): { sha256: string; size: number }[] {
  const sent = new Map<string, number>()
  for (const { sha256, size, from } of item.assets ?? []) if (from === 'update') sent.set(sha256, size)
  return [...sent].map(([sha256, size]) => ({ sha256, size }))
}

/** Every file an order needs sent, once each, with its length when the order says it. */
export function filesOf(order: StartOrder): { sha256: string; size: number | null }[] {
  const files = new Map<string, number | null>([[order.build.apk, null]])
  for (const item of [order.update, order.broken]) {
    if (item === null) continue
    if (!files.has(item.bundle)) files.set(item.bundle, null)
    for (const { sha256, size } of sentAssets(item)) files.set(sha256, size)
  }
  return [...files].map(([sha256, size]) => ({ sha256, size }))
}

export function parseStartOrder(value: unknown): StartOrder {
  const order = startOrder(value, '')
  if (order.build.apk !== order.build.apkSha256) fail('build.apk', 'the hash of the APK')
  if (order.build.abi !== 'x86_64') fail('build.abi', 'x86_64')
  if (order.also.includes('safety-net') !== (order.broken !== null)) fail('broken', 'there with safety-net only')
  if (order.update === null && (order.broken !== null || order.also.length > 0)) fail('also', 'empty without an update')
  if (new Set(order.also).size !== order.also.length) fail('also', 'without repeats')
  for (const item of [order.update, order.broken])
    if (item !== null && item.frameworkId !== order.build.frameworkId) fail('frameworkId', "the build's")
  return order
}

const RESULTS: readonly SimResultName[] = [
  'healthy',
  'rolled_back',
  'refused',
  'broken_before_update',
  'needs_store_build',
  'inconclusive',
]
const EXITS: readonly SimExitCode[] = [0, 2, 3, 4, 5, 10]
const REASON = orNull(text(200))

export const simResult = object<SimResult>({
  v: oneOf([1] as const),
  id: text(60),
  appId: text(100),
  result: oneOf(RESULTS),
  exitCode: oneOf(EXITS),
  reason: REASON,
  explanation: text(4000),
  nativeCode: NATIVE_CODE,
  attempts: list(object({ result: oneOf(RESULTS), reason: REASON }), 3),
  update: object({
    commit: orNull(text(64)),
    dirty: flag,
    codeSha256: HASH,
    assetsSha256: orNull(HASH),
    frameworkId: HASH,
  }),
  build: object({
    commit: orNull(text(64)),
    codeSha256: HASH,
    frameworkId: HASH,
    abi: text(20),
    apkSha256: HASH,
    versionName: text(100),
    versionCode: whole(0, 2_100_000_000),
  }),
  sim: orNull(
    object({
      kind: oneOf(['emulator', 'phone'] as const),
      api: whole(1, 200),
      abi: text(20),
      image: orNull(text(200)),
      emulator: orNull(text(40)),
    }),
  ),
  timings: object({
    bootMs: orNull(MOMENT),
    firstContactMs: orNull(MOMENT),
    downloadMs: orNull(MOMENT),
    healthyMs: orNull(MOMENT),
  }),
  steps: list(object({ at: MOMENT, what: text(300), detail: orNull(text(4000)) }), LIMITS.steps),
  extras: list(object({ name: oneOf(EXTRAS), passed: flag, detail: orNull(text(4000)) }), EXTRAS.length),
  // A host runs no command of the caller's, and the gate itself fills in the session.
  then: nothing,
  files: list(text(100), 100),
  session: nothing,
  startedAt: text(40),
  finishedAt: text(40),
})

const slotMessages: { [T in SlotMessage['t']]: Parser<Extract<SlotMessage, { t: T }>> } = {
  hello: object<Extract<SlotMessage, { t: 'hello' }>>({
    t: oneOf(['hello'] as const),
    protocol: whole(1, 1000),
    version: text(60),
    boot: BOOT,
    android: orNull(text(20)),
    state: oneOf(['no_sdk', 'booting', 'ready'] as const),
    lines: LINES,
  }),
  step: object<Extract<SlotMessage, { t: 'step' }>>({
    t: oneOf(['step'] as const),
    at: MOMENT,
    what: text(300),
    detail: orNull(text(4000)),
  }),
  log: object<Extract<SlotMessage, { t: 'log' }>>({ t: oneOf(['log'] as const), lines: LINES }),
  result: object<Extract<SlotMessage, { t: 'result' }>>({
    t: oneOf(['result'] as const),
    result: simResult,
    crash: orNull(text(LIMITS.crashBytes)),
  }),
  opened: object<Extract<SlotMessage, { t: 'opened' }>>({ t: oneOf(['opened'] as const) }),
  touch: object<Extract<SlotMessage, { t: 'touch' }>>({ t: oneOf(['touch'] as const), x: amount(1), y: amount(1) }),
  stopped: object<Extract<SlotMessage, { t: 'stopped' }>>({
    t: oneOf(['stopped'] as const),
    turn: whole(1, 1_000_000_000),
    daemonEnded: flag,
  }),
  dropped: object<Extract<SlotMessage, { t: 'dropped' }>>({
    t: oneOf(['dropped'] as const),
    why: oneOf(['too_much', 'lost'] as const),
  }),
  failed: object<Extract<SlotMessage, { t: 'failed' }>>({ t: oneOf(['failed'] as const), message: text(4000) }),
}

const between =
  (min: number, max: number): Parser<number> =>
  (value, path) =>
    typeof value === 'number' && value >= min && value <= max ? value : fail(path, `a number from ${min} to ${max}`)

const SPOT = between(0, 1)
const WHEEL = between(-16, 16)

const inputs: { [T in Input['t']]: Parser<Extract<Input, { t: T }>> } = {
  touch: object<Extract<Input, { t: 'touch' }>>({
    t: oneOf(['touch'] as const),
    phase: oneOf(['down', 'move', 'up'] as const),
    id: whole(0, 9),
    x: SPOT,
    y: SPOT,
  }),
  scroll: object<Extract<Input, { t: 'scroll' }>>({
    t: oneOf(['scroll'] as const),
    ...{ x: SPOT, y: SPOT, dx: WHEEL, dy: WHEEL },
  }),
  text: object<Extract<Input, { t: 'text' }>>({ t: oneOf(['text'] as const), text: text(LIMITS.typedLength) }),
  key: object<Extract<Input, { t: 'key' }>>({ t: oneOf(['key'] as const), key: oneOf(KEYS) }),
  setting(value, path) {
    const { name } = value as { name?: unknown }
    const known = Object.keys(SETTINGS) as (keyof Settings)[]
    const chosen = known.find((entry) => entry === name) ?? fail(path === '' ? 'name' : `${path}.name`, 'a setting')
    return object<{ t: 'setting'; name: string; value: string }>({
      t: oneOf(['setting'] as const),
      name: oneOf([chosen]),
      value: oneOf<string>(SETTINGS[chosen]),
    })(value, path) as SettingInput
  },
}

const input: Parser<Input> = (value, path) => {
  const kind = (value as { t?: unknown } | null)?.t
  if (typeof kind !== 'string' || !Object.hasOwn(inputs, kind)) return fail(path, 'an input')
  return (inputs[kind as Input['t']] as Parser<Input>)(value, path)
}

const pageMessages: { [T in PageMessage['t']]: Parser<Extract<PageMessage, { t: T }>> } = {
  ...inputs,
  take: object<{ t: 'take' }>({ t: oneOf(['take'] as const) }),
  give: object<{ t: 'give' }>({ t: oneOf(['give'] as const) }),
}

const gateMessages: { [T in GateMessage['t']]: Parser<Extract<GateMessage, { t: T }>> } = {
  input: object<Extract<GateMessage, { t: 'input' }>>({ t: oneOf(['input'] as const), input }),
  'start-agent': object<Extract<GateMessage, { t: 'start-agent' }>>({
    t: oneOf(['start-agent'] as const),
    session: text(4, /^[0-9a-z]{4}$/),
  }),
  'stop-agent': object<Extract<GateMessage, { t: 'stop-agent' }>>({
    t: oneOf(['stop-agent'] as const),
    turn: whole(1, 1_000_000_000),
  }),
  'free-agent': object<Extract<GateMessage, { t: 'free-agent' }>>({ t: oneOf(['free-agent'] as const) }),
  end: object<Extract<GateMessage, { t: 'end' }>>({ t: oneOf(['end'] as const) }),
}

function message<M extends { t: string }>(parsers: Record<string, Parser<M>>, raw: string): M {
  if (raw.length > LIMITS.messageBytes) throw new ProtocolError('the message is too long')
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new ProtocolError('the message is not JSON')
  }
  const kind = (value as { t?: unknown } | null)?.t
  if (typeof kind !== 'string' || !Object.hasOwn(parsers, kind)) throw new ProtocolError('the message has no known t')
  return (parsers[kind] as Parser<M>)(value, '')
}

const DATE = text(40, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/)

/** A session that has ended, as a host tells it. Its result goes through `simResult`, so it is left out here. */
export const endedSession = object<Omit<Session, 'result'> & { state: 'ended'; endedAt: string }>({
  id: text(4, /^[0-9a-z]{4}$/),
  host: text(40),
  kind: oneOf(['check', 'open'] as const),
  state: oneOf(['ended'] as const),
  slot: text(40),
  app: object({ applicationId: text(200), name: text(100), versionName: text(100), framework: text(100) }),
  android: orNull(text(40)),
  update: orNull(object({ releaseId: text(36), commit: orNull(text(64)), subject: orNull(text(1000)), dirty: flag })),
  startedBy: text(100),
  watchers: whole(0, 1_000_000),
  createdAt: DATE,
  endsAt: orNull(DATE),
  endedAt: DATE,
  endedBy: orNull(oneOf(ENDED_BY)),
  message: orNull(text(4000)),
  evidenceUntil: DATE,
  report: (value, path) => (value === undefined || value === false ? value : fail(path, 'false or left out')),
})

/** One line of a host's `tape.jsonl`. */
export const tapeMark = object<Mark>({
  n: whole(1, 1_000_000),
  at: MOMENT,
  kind: oneOf(['step', 'agent', 'person', 'control', 'shot'] as const),
  text: text(1000),
  tone: orNull(oneOf(['good', 'bad'] as const)),
})

export const parseSlotMessage = (raw: string): SlotMessage => message<SlotMessage>(slotMessages, raw)
export const parseGateMessage = (raw: string): GateMessage => message<GateMessage>(gateMessages, raw)
export const parsePageMessage = (raw: string): PageMessage => message<PageMessage>(pageMessages, raw)

/** An answer a CLI prints into commands, so each field has its own shape. */
export function parseAgentAccess(value: unknown): AgentAccess {
  return object<AgentAccess>({
    token: text(52, /^torq_sim_[A-Za-z0-9_-]{43}$/),
    baseUrl: text(300),
    session: text(9, /^torq-[0-9a-z]{4}$/),
    applicationId: APPLICATION_ID,
    version: text(20, /^\d+\.\d+\.\d+$/),
  })(value, '')
}

/** What a stream's decoder needs: `config` is its SPS and PPS as Annex B. */
export interface StreamSettings {
  width: number
  height: number
  config: Uint8Array
}

/** One picture of a stream, as Annex B. */
export interface Picture {
  /** It stands alone: a decoder can start here. */
  key: boolean
  /** On the clock of the sim's encoder. It begins again with each stream. */
  ptsUs: number
  data: Uint8Array
}

const viewOf = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

/** `0x01`, width and height as u16, then the settings. */
export function encodeSettings({ width, height, config }: StreamSettings): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(5 + config.length)
  out[0] = BINARY.settings
  viewOf(out).setUint16(1, width)
  viewOf(out).setUint16(3, height)
  out.set(config, 5)
  return out
}

export function decodeSettings(data: Uint8Array): StreamSettings {
  if (data[0] !== BINARY.settings || data.length <= 5 || data.length > LIMITS.streamSettingsBytes)
    throw new ProtocolError('the settings of a stream that are too short or too long')
  const [width, height] = [viewOf(data).getUint16(1), viewOf(data).getUint16(3)]
  if (width < 16 || height < 16 || width > 4096 || height > 4096)
    throw new ProtocolError('a stream with a size no screen has')
  return { width, height, config: data.subarray(5) }
}

/** `0x02`, one byte of flags (1: it stands alone), the time in microseconds as u64, then the picture. */
export function encodePicture({ key, ptsUs, data }: Picture): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(10 + data.length)
  out.set([BINARY.picture, key ? 1 : 0])
  viewOf(out).setBigUint64(2, BigInt(ptsUs))
  out.set(data, 10)
  return out
}

export function decodePicture(data: Uint8Array): Picture {
  if (data[0] !== BINARY.picture || data.length <= 10 || data.length > LIMITS.pictureBytes)
    throw new ProtocolError('a picture that is empty or too large')
  const flags = data[1] as number
  const pts = viewOf(data).getBigUint64(2)
  if (flags > 1 || pts > BigInt(Number.MAX_SAFE_INTEGER)) throw new ProtocolError('a picture with a wrong header')
  return { key: flags === 1, ptsUs: Number(pts), data: data.subarray(10) }
}

/** A screenshot on the slot's socket: `0x03`, the length of its name, the name, the PNG. */
export function encodeShot(name: string, png: Uint8Array): Uint8Array<ArrayBuffer> {
  const label = new TextEncoder().encode(name)
  const out = new Uint8Array(2 + label.length + png.length)
  out.set([BINARY.shot, label.length])
  out.set(label, 2)
  out.set(png, 2 + label.length)
  return out
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

export const isPng = (data: Uint8Array): boolean => PNG.every((byte, index) => data[index] === byte)

export function decodeShot(data: Uint8Array): { name: string; png: Uint8Array } {
  const length = data[1]
  if (data[0] !== BINARY.shot || length === undefined) throw new ProtocolError('not a screenshot')
  const name = new TextDecoder().decode(data.subarray(2, 2 + length))
  if (!SHOT_NAMES.includes(name)) throw new ProtocolError('a screenshot with an unknown name')
  const png = data.subarray(2 + length)
  if (png.length > LIMITS.shotBytes || !isPng(png)) throw new ProtocolError('a screenshot that is no PNG, or too large')
  return { name, png }
}
