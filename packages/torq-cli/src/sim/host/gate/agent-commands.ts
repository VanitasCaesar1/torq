// What an agent may ask of a sim (docs/designs/sim-host.md, "Who is in control" and "Agents"). The gate and the slot
// read the same request with this one list: they take only what it names, and write it out again. Anything else is
// refused. The names and fields are those of the pinned agent-device; a test fails when it has one that is not here.
import { maskAll } from '../../../ship/redact'

export const AGENT_DEVICE_VERSION = '0.22.8'

/** A request's body. */
export const AGENT_BODY_BYTES = 1024 * 1024

export class AgentRefused extends Error {
  constructor(
    message: string,
    /** `bad_request`: not one JSON-RPC object. `not_allowed`: something this host does not do. */
    readonly why: 'bad_request' | 'not_allowed',
    readonly rpcId: RpcId = null,
  ) {
    super(message)
  }
}

export type RpcId = string | number | null

export interface AgentRequest {
  rpcId: RpcId
  /** `press`, or `lease_allocate` for the lease methods. */
  command: string
  /** It can change what the sim shows, so a person's turn refuses it. */
  change: boolean
  /** The words for the tape, or null when it is not marked. It never holds typed text or a whole address. */
  tape: string | null
  /** The request as it was understood, written out again. It holds no token. */
  send: string
}

type Check = (value: unknown) => boolean

const whole: Check = (value) => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 10_000_000
const real: Check = (value) => typeof value === 'number' && Math.abs(value) <= 10_000_000
const flag: Check = (value) => typeof value === 'boolean'
const words: Check = (value) => typeof value === 'string' && value.length <= 2000 && !value.includes('\0')
const name: Check = (value) => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value)
const one =
  (...values: string[]): Check =>
  (value) =>
    typeof value === 'string' && values.includes(value)

/** The name agent-device's client makes for a screenshot. No other file of the sim host can be named. */
const SCREENSHOT = /^\/tmp\/agent-device-screenshot-\d{1,20}-[a-z0-9]{1,16}\.png$/
const screenshotFile: Check = (value) => typeof value === 'string' && SCREENSHOT.test(value)

/** Which sim and which lease. A slot has one sim, so nothing else can be picked. */
const DEVICE: Record<string, Check> = {
  platform: one('android'),
  target: one('mobile'),
  serial: one('emulator-5554'),
  deviceKey: one('android:mobile:emulator-5554'),
}
const LEASE: Record<string, Check> = {
  runId: name,
  leaseId: name,
  leaseBackend: one('android-instance'),
  leaseProvider: one('proxy'),
  clientId: name,
}
const COMMON_FLAGS: Record<string, Check> = {
  ...DEVICE,
  ...LEASE,
  tenant: name,
  sessionIsolation: one('tenant'),
  session: name,
}
/** What the client says about its own machine. It is taken and not sent on. */
export const DROPPED_FLAGS = ['stateDir', 'daemonBaseUrl', 'daemonTransport', 'daemonAuthToken', 'verbose']

const META: Record<string, Check> = {
  ...LEASE,
  deviceKey: DEVICE.deviceKey!,
  requestId: name,
  sessionExplicit: flag,
  lockPolicy: one('reject', 'strip'),
  lockPlatform: one('android'),
  tenantId: name,
  sessionIsolation: one('tenant'),
}
const DROPPED_META = ['cwd', 'debug', 'requestProgress']

const SNAPSHOT: Record<string, Check> = { snapshotDepth: whole, snapshotScope: words, snapshotRaw: flag }
const WHOLE_SNAPSHOT: Record<string, Check> = {
  ...SNAPSHOT,
  snapshotInteractiveOnly: flag,
  snapshotForceFull: flag,
  snapshotCustomActions: flag,
  snapshotObserveOnly: flag,
  snapshotDiff: flag,
  timeoutMs: whole,
  record: flag,
}
const SETTLE: Record<string, Check> = { settle: flag, settleQuietMs: whole, timeoutMs: whole }
const MOVES: Record<string, Check> = { ...SETTLE, postGestureStabilization: flag }
const PRESS: Record<string, Check> = {
  ...SNAPSHOT,
  ...SETTLE,
  count: whole,
  intervalMs: whole,
  holdMs: whole,
  jitterPx: whole,
  doubleTap: flag,
  verify: flag,
}

interface Command {
  change: boolean | ((positionals: string[]) => boolean)
  flags?: Record<string, Check>
  /** Whether these positionals are ones this command takes. */
  takes: (positionals: string[], applicationId: string) => boolean
}

const none = (positionals: string[]): boolean => positionals.length === 0
const between =
  (min: number, max: number) =>
  (positionals: string[]): boolean =>
    positionals.length >= min && positionals.length <= max
const numbers = (values: string[]): boolean => values.every((value) => /^\d{1,7}(\.\d{1,6})?$/.test(value))

/**
 * Whether an address names the sim or the slot itself. For such a port agent-device runs `adb reverse`, which leads
 * past the walls into the slot. The host of a custom scheme stays as it was written, so it is read as `http:` reads it.
 */
function isLoopback(address: string): boolean {
  const url = URL.parse(address)
  if (url?.host === '') return false
  const host = url === null ? undefined : URL.parse(`http://${url.host}`)?.hostname.replace(/\.$/, '')
  // What can't be read is refused when it names a port.
  if (host === undefined) return /\/\/[^/?#]*:\d/.test(address)
  return (
    /^(.+\.)?localhost$/.test(host) ||
    /^127(\.\d+){3}$/.test(host) ||
    host === '0.0.0.0' ||
    // The last is 0.0.0.0 and 127.0.0.0/8 written as IPv6 addresses.
    /^\[(::1?|::ffff:0:0|::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4})\]$/.test(host)
  )
}

/** A deep link. No address that reaches a file, starts a chosen activity, runs a script or leads into the slot. */
const isAddress = (value: string): boolean =>
  value.length <= 2000 &&
  /^[A-Za-z][A-Za-z0-9+.-]{0,40}:[!-~]*$/.test(value) &&
  !/^(file|content|intent|android-app|javascript|data):/i.test(value) &&
  !isLoopback(value)

// ---- find ----------------------------------------------------------------------------------------------------------

const LOCATORS = ['text', 'label', 'value', 'role', 'id']
const FINDS: Record<string, boolean> = {
  exists: false,
  list: false,
  wait: false,
  get: false,
  click: true,
  press: true,
  tap: true,
  focus: true,
  fill: true,
  type: true,
}

/** What `find` would do, as agent-device reads it: the locator, what is searched, the action and what follows. */
function readFind(positionals: string[], locators: string[]) {
  const at = locators.includes(positionals[0] as string) ? 1 : 0
  const action = (positionals[at + 1] ?? 'click').toLowerCase()
  return { query: positionals[at] ?? '', action, rest: positionals.slice(at + 2) }
}

/** With and without `any` as a locator, so that no reading of it lets a change pass as a read. */
const findReadings = (positionals: string[]) => [
  readFind(positionals, LOCATORS),
  readFind(positionals, ['any', ...LOCATORS]),
]

const takesFind = (positionals: string[]): boolean =>
  positionals.length >= 1 &&
  findReadings(positionals).some(
    ({ query, action, rest }) =>
      query !== '' &&
      Object.hasOwn(FINDS, action) &&
      (action !== 'get' || ['text', 'attrs'].includes((rest[0] ?? '').toLowerCase())),
  )

// ---- the list ------------------------------------------------------------------------------------------------------

const read = (takes: Command['takes'], flags?: Command['flags']): Command => ({ change: false, takes, flags })
const change = (takes: Command['takes'], flags?: Command['flags']): Command => ({ change: true, takes, flags })

const SETTING_VALUES: Record<string, string[]> = {
  appearance: ['light', 'dark', 'toggle'],
  'text-size': [
    'extra-small',
    'small',
    'medium',
    'large',
    'extra-large',
    'extra-extra-large',
    'extra-extra-extra-large',
    'accessibility-medium',
    'accessibility-large',
    'accessibility-extra-large',
    'accessibility-extra-extra-large',
    'accessibility-extra-extra-extra-large',
  ],
  airplane: ['on', 'off'],
  wifi: ['on', 'off'],
  'mobile-data': ['on', 'off'],
}

export const COMMANDS: Record<string, Command> = {
  snapshot: read(none, WHOLE_SNAPSHOT),
  diff: read((p) => p.length === 1 && p[0] === 'snapshot', { ...WHOLE_SNAPSHOT, kind: one('snapshot') }),
  screenshot: read((p) => p.length === 0 || (p.length === 1 && screenshotFile(p[0])), {
    out: screenshotFile,
    overlayRefs: flag,
    screenshotCropOn: words,
    screenshotPixelDensity: real,
    screenshotScreenMask: one('black'),
    screenshotFullscreen: flag,
    screenshotScale: real,
    // These two may only say what agent-device does anyway when both are left out: it captures and changes nothing. The
    // other values turn on the status bar's demo mode, which changes the sim, and a read may not.
    screenshotNoStabilize: (value) => value === true,
    screenshotNormalizeStatusBar: (value) => value === false,
  }),
  get: read((p) => p.length === 2 && (p[0] === 'text' || p[0] === 'attrs'), { ...SNAPSHOT, record: flag }),
  is: read(between(2, 3), { ...SNAPSHOT, record: flag }),
  wait: read(between(1, 4), { ...SNAPSHOT, durationMs: whole, timeoutMs: whole }),
  appstate: read(none),
  apps: read(none, { appsFilter: one('all', 'user-installed') }),
  doctor: read(none, { targetApp: words, remote: flag }),
  devices: read(none),
  capabilities: read(none),
  session_list: read(none),
  artifacts: read(none),
  find: {
    change: (positionals) => findReadings(positionals).some(({ action }) => FINDS[action] !== false),
    flags: { findFirst: flag, findLast: flag, timeoutMs: whole, record: flag, snapshotDepth: whole, snapshotRaw: flag },
    takes: takesFind,
  },
  logs: {
    // A mark writes to the server's disk, so it is a change, and a short one.
    change: ([action]) => action !== 'read',
    flags: { restart: flag },
    takes: ([action, ...rest]) =>
      (action === 'mark' && rest.length <= 1 && (rest[0] ?? '').length <= 200) ||
      (action === 'read' && rest.length <= 2 && numbers(rest)) ||
      (['start', 'stop', 'clear'].includes(action ?? '') && rest.length === 0),
  },

  open: change(
    ([first, second, ...more], applicationId) =>
      // Never an address alone: any app of the sim could take it.
      first === applicationId && more.length === 0 && (second === undefined || isAddress(second)),
    { relaunch: flag, timeoutMs: whole, waitMs: whole, snapshot: flag, postGestureStabilization: flag, noRecord: flag },
  ),
  close: change((p, applicationId) => p.length === 0 || (p.length === 1 && p[0] === applicationId)),
  press: change(between(1, 2), PRESS),
  click: change(between(1, 2), { ...PRESS, clickButton: one('primary') }),
  longpress: change(between(1, 3), { ...SNAPSHOT, ...SETTLE, durationMs: whole }),
  swipe: change(none, { ...MOVES, count: whole, pauseMs: whole, pattern: one('one-way', 'ping-pong') }),
  scroll: change(
    ([direction, amount, ...more]) =>
      ['up', 'down', 'left', 'right', 'top', 'bottom', 'refresh'].includes(direction ?? '') &&
      more.length === 0 &&
      (amount === undefined || numbers([amount])),
    { ...MOVES, durationMs: whole, pixels: whole, until: words, maxPasses: whole },
  ),
  gesture: change(none, {
    ...MOVES,
    kind: one('pan', 'fling', 'swipe', 'pinch', 'rotate', 'transform', 'tap', 'drag', 'path'),
    durationMs: whole,
    holdMs: whole,
    pointerCount: whole,
    count: whole,
    pauseMs: whole,
  }),
  type: change(between(1, 1000), { delayMs: whole }),
  fill: change(between(2, 3), { ...SNAPSHOT, ...SETTLE, delayMs: whole, verify: flag }),
  focus: change((p) => p.length === 2 && numbers(p)),
  back: change(none, { ...SETTLE, backMode: one('in-app', 'system') }),
  home: change(none),
  'app-switcher': change(none),
  orientation: change(
    (p) =>
      p.length === 1 &&
      ['portrait', 'portrait-upside-down', 'landscape-left', 'landscape-right'].includes(p[0] as string),
  ),
  keyboard: change(([action, key, ...more]) =>
    action === 'press'
      ? more.length === 0 && /^[A-Za-z0-9_-]{1,20}$/.test(key ?? '')
      : key === undefined && [undefined, 'status', 'get', 'dismiss', 'enter', 'return'].includes(action),
  ),
  alert: change(
    ([action, wait, ...more]) =>
      [undefined, 'get', 'accept', 'dismiss', 'wait'].includes(action) &&
      more.length === 0 &&
      (wait === undefined || numbers([wait])),
    { label: words, timeoutMs: whole },
  ),
  settings: change(
    ([setting, value, ...more]) =>
      Object.hasOwn(SETTING_VALUES, setting ?? '') &&
      more.length === 0 &&
      SETTING_VALUES[setting as string]!.includes(value ?? ''),
  ),
}

/** The commands of the pinned version that this host never does, so that the test knows each was looked at. */
export const REFUSED_COMMANDS = [
  ...['action-button', 'audio', 'audit', 'auth', 'batch', 'boot', 'cdp', 'clipboard', 'connect', 'connection'],
  ...['daemon', 'debug', 'device', 'disconnect', 'events', 'fold', 'hardware-button', 'hover', 'human_control'],
  ...['install', 'install-from-source', 'install_source', 'lock-screen', 'mcp', 'metro', 'network', 'perf'],
  ...['plugins', 'prepare', 'proxy', 'push', 'react-devtools', 'react-native', 'record', 'reinstall'],
  ...['release_materialized_paths', 'replay', 'runtime', 'session', 'session_save_script', 'shake', 'shutdown'],
  ...['takeover', 'telephony', 'test', 'trace', 'trigger-app-event', 'tv-remote', 'uninstall', 'viewport'],
  ...['voiceover', 'web'],
]

/** The options of the pinned version that no command here takes. */
export const REFUSED_OPTIONS = [
  ...['activity', 'androidDeviceAllowlist', 'appUrl', 'artifact', 'artifactsDir', 'baseline', 'batchMaxSteps'],
  ...['batchOnError', 'bundleUrl', 'clean', 'config', 'cost', 'daemonServerMode', 'device'],
  ...['deviceBaseline', 'deviceMode'],
  ...['deviceNeeds', 'dsym', 'failFast', 'force', 'forget', 'form', 'fps', 'header', 'headless', 'help'],
  ...['hideTouches', 'imageTag', 'iosSimulatorDeviceSet', 'iosXctestDerivedDataPath', 'iosXctestEnvDir'],
  ...['iosXctestrunFile', 'json', 'keyframes', 'launchArgs', 'launchConsole', 'launchUrl', 'live', 'maxMinutes'],
  ...['maxUsd', 'mcpStructured', 'metroBearerToken', 'metroHost', 'metroKind', 'metroListenHost'],
  ...['metroNoInstallDeps', 'metroNoReuseExisting', 'metroPort', 'metroPreparePort', 'metroProbeTimeoutMs'],
  ...['metroProjectRoot', 'metroProxyBaseUrl', 'metroPublicBaseUrl', 'metroReverse', 'metroRuntimeFile'],
  ...['metroStartupTimeoutMs', 'metroStatusHost', 'modifiers', 'needs', 'networkInclude', 'noLogin', 'osVersion'],
  ...['perfTemplate', 'physical', 'pick', 'prepareBuildOnly', 'provider', 'providerSessionId', 'proxyHost'],
  ...['proxyPort', 'publicOrigin', 'quality', 'reason', 'recordAs', 'recordVideo', 'recordingScope'],
  ...['remoteConfig', 'replayEnv', 'replayFrom', 'replayKeepSession', 'replayMaestro', 'replayPlanDigest'],
  ...['replayUpdate', 'reportJunit', 'reporter', 'responseLevel', 'retainPaths', 'retentionMs', 'retries'],
  ...['saveScript', 'screenshotCaptureBackend', 'searchPath', 'sessionLock', 'shardAll', 'shardSplit'],
  ...['showViewer', 'shutdown', 'stale', 'steps', 'stepsFile', 'surface', 'testIme', 'textStdin', 'threshold'],
  ...['ttlMs', 'udid', 'until', 'vendor', 'version'],
]

// ---- what `swipe` and `gesture` send beside their flags -------------------------------------------------------------

type Shape = Record<string, Check>

const only =
  (shape: Shape): Check =>
  (value) =>
    isObject(value) && Object.entries(value).every(([key, inner]) => Object.hasOwn(shape, key) && shape[key]!(inner))
const listOf =
  (check: Check, max: number): Check =>
  (value) =>
    Array.isArray(value) && value.length <= max && value.every(check)

const POINT = only({ x: real, y: real })
const STROKE: Shape = { session: name, platform: one('android'), deviceTarget: one('mobile'), count: whole }
const INPUTS: Record<string, Check> = {
  swipe: only({ ...STROKE, from: POINT, to: POINT, pauseMs: whole, pattern: one('one-way', 'ping-pong') }),
  gesture: only({
    ...STROKE,
    kind: one('pan', 'fling', 'swipe', 'pinch', 'rotate', 'transform', 'tap', 'drag', 'path'),
    preset: one('left', 'right', 'up', 'down', 'left-edge', 'right-edge'),
    origin: POINT,
    delta: POINT,
    from: POINT,
    to: POINT,
    direction: one('up', 'down', 'left', 'right'),
    distance: real,
    scale: real,
    degrees: real,
    durationMs: whole,
    holdMs: whole,
    pauseMs: whole,
    pointerCount: whole,
    source: words,
    destination: words,
    points: listOf(POINT, 10),
    samples: listOf(only({ offsetMs: whole, point: POINT, points: listOf(POINT, 2) }), 2000),
  }),
}

// ---- reading a request ---------------------------------------------------------------------------------------------

/** The methods beside `agent_device.command`: the lease a client holds on the sim. */
export const LEASES: Record<string, string> = {
  'agent_device.lease.allocate': 'lease_allocate',
  'agent_device.lease.heartbeat': 'lease_heartbeat',
  'agent_device.lease.release': 'lease_release',
}
const LEASE_PARAMS: Record<string, Check> = {
  ...DEVICE,
  session: name,
  tenantId: name,
  runId: name,
  leaseProvider: one('proxy'),
  clientId: name,
  leaseId: name,
  ttlMs: whole,
  backend: one('android-instance'),
  retainOnClose: flag,
  sessionExplicit: flag,
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** A name of the caller's in a refusal: only one that can't be a secret or a page of text. */
const shown = (value: unknown): string =>
  typeof value === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(value) ? value : 'this command'

/** The fields that are listed and as they should be. One that is in neither list refuses the request. */
function keep(
  given: unknown,
  checks: Record<string, Check>,
  dropped: string[],
  refuse: (key: string) => AgentRefused,
): Record<string, unknown> {
  if (given === undefined) return {}
  if (!isObject(given)) throw refuse('options')
  const kept: [string, unknown][] = []
  for (const [key, value] of Object.entries(given)) {
    if (dropped.includes(key)) continue
    if (!Object.hasOwn(checks, key) || !checks[key]!(value)) throw refuse(key)
    kept.push([key, value])
  }
  return Object.fromEntries(kept)
}

type Mask = (text: string) => string

/** Masked before it is cut: most of a cut token would no longer look like one. */
const cut = (value: string, mask: Mask): string => {
  // Control characters would break the line of the tape.
  const line = Array.from(mask(value), (letter) => (letter < ' ' || letter === '\u007f' ? ' ' : letter))
  return line.length <= 60 ? line.join('') : `${line.slice(0, 59).join('')}…`
}

const typed = (text: string): string => {
  const length = Array.from(text).length
  return `typed ${length} ${length === 1 ? 'character' : 'characters'}`
}

/** The command and its first argument. Typed text is told by its length, and an address by its scheme. */
function tapeText(
  command: string,
  positionals: string[],
  input: Record<string, unknown> | undefined,
  mask: Mask,
): string {
  const line = (text: string): string => cut(text, mask)
  const scheme = (value: string): string => value.slice(0, value.indexOf(':') + 1)
  if (command === 'type') return `type, ${typed(positionals.join(' '))}`
  if (command === 'fill') return `fill, ${typed(positionals.at(-1) ?? '')}`
  if (command === 'open') {
    const address = positionals.find((value) => value.includes(':'))
    return address === undefined ? line(`open ${positionals[0]}`) : line(`open ${scheme(address)}`)
  }
  if (command === 'find') {
    const readings = findReadings(positionals)
    const writing = readings.find(({ action }) => action === 'fill' || action === 'type')
    const { query } = writing ?? readings[0]!
    return writing === undefined ? line(`find ${query}`) : `${line(`find ${query}`)}, ${typed(writing.rest.join(' '))}`
  }
  if (command === 'gesture') return line(`gesture ${String(input?.kind ?? '')}`)
  if (command === 'screenshot' || command === 'swipe') return command
  return line(positionals.length === 0 ? command : `${command} ${positionals[0]}`)
}

/** Reads one request for the sim of an app. Throws `AgentRefused` for anything that is not on the list. */
export function parseAgentRequest(
  body: string,
  app: { applicationId: string },
  mask: Mask = (text) => maskAll(text, []),
): AgentRequest {
  let value: unknown
  try {
    value = JSON.parse(body)
  } catch {
    throw new AgentRefused('The request is not JSON', 'bad_request')
  }
  const broken = new AgentRefused('The request is not one JSON-RPC object', 'bad_request')
  if (!isObject(value)) throw broken
  const { jsonrpc, id = null, method, params, ...more } = value
  const rpcId = typeof id === 'number' || name(id) ? (id as RpcId) : null
  if (jsonrpc !== '2.0' || typeof method !== 'string' || !isObject(params) || Object.keys(more).length > 0) throw broken
  const write = (sent: Record<string, unknown>): string =>
    JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, params: sent })
  const no = (what: string): AgentRefused => new AgentRefused(`This host does not allow ${what}`, 'not_allowed', rpcId)

  if (Object.hasOwn(LEASES, method)) {
    const command = LEASES[method]!
    // A token in the body is never read, and never sent on.
    const sent = keep(params, LEASE_PARAMS, ['token'], (key) => no(`${command} with the field ${shown(key)}`))
    return { rpcId, command, change: command !== 'lease_heartbeat', tape: null, send: write(sent) }
  }
  if (method !== 'agent_device.command') throw no(shown(method))

  const { session, command, positionals = [], flags, meta, input, token: _ignored, ...others } = params
  if (typeof command !== 'string' || !Object.hasOwn(COMMANDS, command)) throw no(shown(command))
  const spec = COMMANDS[command]!
  const refuse = (key: string): AgentRefused => no(`${command} with the field ${shown(key)}`)
  const unknown = Object.keys(others)[0]
  if (unknown !== undefined) throw refuse(unknown)
  if (!name(session)) throw refuse('session')
  if (
    !Array.isArray(positionals) ||
    !positionals.every((one) => typeof one === 'string' && !one.includes('\0')) ||
    !spec.takes(positionals as string[], app.applicationId)
  )
    throw no(`${command} with these arguments`)
  const given = positionals as string[]
  const sentFlags = keep(flags, { ...COMMON_FLAGS, ...spec.flags }, DROPPED_FLAGS, refuse)
  if (command === 'doctor' && sentFlags.targetApp !== undefined && sentFlags.targetApp !== app.applicationId)
    throw refuse('targetApp')
  const metaChecks =
    command === 'screenshot' ? { ...META, clientArtifactPaths: only({ path: words }) } : (META as Shape)
  const sentMeta = keep(meta, metaChecks, DROPPED_META, refuse)
  const takesInput = command === 'swipe' || command === 'gesture'
  if (input !== undefined && !(takesInput && INPUTS[command]!(input))) throw refuse('input')
  if (input === undefined && takesInput) throw refuse('input')

  return {
    rpcId,
    command,
    change: typeof spec.change === 'function' ? spec.change(given) : spec.change,
    tape: tapeText(command, given, input as Record<string, unknown> | undefined, mask),
    send: write({
      session,
      command,
      positionals: given,
      flags: sentFlags,
      ...(meta === undefined ? {} : { meta: sentMeta }),
      ...(input === undefined ? {} : { input }),
    }),
  }
}

// ---- refusals, in the words agent-device reads ----------------------------------------------------------------------

export type AgentRefusal = 'not_open' | 'person' | 'person_gone' | 'not_allowed' | 'bad_request' | 'busy' | 'failed'

interface Words {
  status: number
  code: number
  data: string
  reason: string
  message: string
  /** agent-device's word for a request that may be sent again as it is. */
  retriable?: boolean
}

const REFUSALS: Record<AgentRefusal, Words> = {
  not_open: {
    ...{ status: 409, code: -32_000, data: 'COMMAND_FAILED', reason: 'not_open' },
    message: 'The sim is not open yet. During a check nothing may touch it. Try again in 30 seconds.',
  },
  person: {
    ...{ status: 423, code: -32_000, data: 'DEVICE_IN_USE', reason: 'human_control_active' },
    message:
      'A person is driving this sim (person_in_control). Reading still works. Try again in 30 seconds, and open the app again before you type.',
  },
  person_gone: {
    ...{ status: 423, code: -32_000, data: 'DEVICE_IN_USE', reason: 'human_control_active' },
    message:
      'A person is driving this sim (person_in_control). When they are done, open the app again and take a new snapshot.',
  },
  not_allowed: {
    ...{ status: 403, code: -32_601, data: 'UNSUPPORTED_OPERATION', reason: 'not_allowed' },
    message: 'This host does not allow this command',
  },
  bad_request: {
    ...{ status: 400, code: -32_600, data: 'INVALID_ARGS', reason: 'bad_request' },
    message: 'The request is not one JSON-RPC object',
  },
  busy: {
    ...{ status: 429, code: -32_000, data: 'COMMAND_FAILED', reason: 'busy', retriable: true },
    message: 'Too many requests for this sim at once. Try again in a few seconds.',
  },
  failed: {
    ...{ status: 502, code: -32_000, data: 'COMMAND_FAILED', reason: 'sim_failed' },
    message: 'The sim gave no usable answer. Take a new snapshot before you go on.',
  },
}

export function agentRefusal(why: AgentRefusal, rpcId: RpcId, said?: string): Response {
  const { status, code, data, reason, retriable, message: standard } = REFUSALS[why]
  const message = said ?? standard
  const error = { code, message, data: { code: data, message, retriable, details: { reason } } }
  return Response.json({ jsonrpc: '2.0', id: rpcId, error }, { status })
}

/** The body, or null when it is longer than `max` bytes. */
export async function readLimited(
  body: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const parts: Uint8Array[] = []
  let length = 0
  for await (const part of (body ?? []) as AsyncIterable<Uint8Array>) {
    length += part.byteLength
    if (length > max) return null
    parts.push(part)
  }
  return Buffer.concat(parts)
}

const ID = '[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}'
const ARTIFACT = new RegExp(`^artifacts(/${ID})?$`)
const DIAGNOSTICS = /^sessions\/([A-Za-z0-9._%:-]{1,200})\/requests\/[A-Za-z0-9._:-]{1,128}\/diagnostics$/

/**
 * The routes of agent-device a session has beside `rpc`: what a command left to fetch. The session named in a
 * diagnostics address has to be this one, under the tenant its client chose or under none, and must not reach out of
 * its folder.
 */
export function isAgentReadRoute(route: string, id: string): boolean {
  if (ARTIFACT.test(route)) return !route.includes('..')
  const session = DIAGNOSTICS.exec(route)?.[1]
  if (session === undefined) return false
  const [name, tenant, ...more] = session.replace(/%3A/gi, ':').split(':').reverse()
  return name === `torq-${id}` && more.length === 0 && /^(?!.*\.\.)[A-Za-z0-9._-]*$/.test(tenant ?? '')
}
