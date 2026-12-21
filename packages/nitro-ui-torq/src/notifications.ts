// Generated from packages/torq-native-core/js/notifications.ts. Edit it there.
import { useCallback, useEffect, useSyncExternalStore } from 'react'

// The device half of Torq Notifications (notifications.md, sections 2, 6 and 7): registration with the install secret,
// identity, preferences, taps and pushes, and the inbox with its WebSocket and its polling fallback. Shared by both SDKs;
// each builds one with `createTorqNotifications`, handing in its native module, its socket and how to open a link.

// ---- Types --------------------------------------------------------------------------------------------------------

export type NotificationPermission = 'granted' | 'denied' | 'provisional' | 'undetermined'

/** The push address native got: an APNs token, an FCM registration token, or a Firebase Installation ID (`fid`). */
export interface PushToken {
  provider: 'apns' | 'fcm'
  kind: 'token' | 'fid'
  token: string
  /** iOS only. Native reads `development` or `production`; the server calls the first `sandbox`. */
  apnsEnvironment?: 'development' | 'production' | 'sandbox'
}

/** A Torq push as the app sees it. */
export interface PushMessage {
  messageId: string
  title: string | null
  body: string | null
  /** The link the workflow's push step set. */
  url: string | null
  data: Record<string, string>
  /** True for a push that shows nothing. */
  silent: boolean
}

export type InboxStatus = 'unread' | 'all' | 'archived'
export type InboxSet = 'seen' | 'read' | 'unread' | 'archived' | 'unarchived' | 'interacted'

/** One message of the notification inbox. */
export interface InboxItem {
  id: string
  workflow: string | null
  title: string | null
  body: string | null
  url: string | null
  data: Record<string, unknown> | null
  seenAt: string | null
  readAt: string | null
  archivedAt: string | null
  interactedAt: string | null
  createdAt: string
}

export type Preferences = Record<string, unknown>

/** The store methods the notifications code calls. Each SDK's native module satisfies it. */
export interface TorqNotificationsNative {
  getState(): string
  notificationPermission(): string
  requestNotificationPermission(provisional: boolean): Promise<string>
  /** JSON `PushToken`, or `''` when Firebase is not in the build. */
  registerForPush(): Promise<string>
  addOnPushTokenListener(callback: (json: string) => void): () => void
  setInstallSecret(secret: string): void
  /** A new install id with no secret, for the recovery of `401 install_secret`. Returns the new id. */
  resetInstallId(): string
  addOnPushReceivedListener(callback: (json: string) => void): () => void
  addOnPushOpenedListener(callback: (json: string) => void): () => void
  /** React Native only: `torq` or `external`, as the build decided. */
  notificationsMode?(): string
  reportEvent?(eventJson: string): void
}

/** A WebSocket as the inbox needs it. Each SDK adapts its own: React Native's global one, NitroUI's `nitro-networking`. */
export interface TorqSocket {
  onopen: (() => void) | null
  onmessage: ((data: string) => void) | null
  /** Any close or error. The inbox asks for a new ticket. */
  onclose: (() => void) | null
  close(): void
}
export type CreateSocket = (url: string) => TorqSocket

interface FetchResponse {
  ok: boolean
  status: number
  headers: { get(name: string): string | null }
  text(): Promise<string>
}

export interface NotificationsDeps {
  native: TorqNotificationsNative
  /** The SDK's own package version, sent as `sdkVersion`. */
  sdkVersion: string
  framework: 'nitro-ui' | 'react-native'
  /** `external` in React Native when another library owns the native push code: Torq then listens to nothing native. */
  mode?: 'torq' | 'external'
  fetch(
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
  ): Promise<FetchResponse>
  /** Absent when the runtime has no WebSocket: the inbox then polls. */
  createSocket?: CreateSocket
  /** Opens a link the app's own way (`Linking.openURL`). */
  openUrl(url: string): void
  now?: () => number
  setTimer?: (callback: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  locale?: () => string | undefined
  timezone?: () => string | undefined
  /** How long a tap waits for the app to add its `onOpen` handler before the link opens by default. */
  openGraceMs?: number
  /**
   * Check the build's mode (`push_conflict`) as soon as the core starts. Without it the check waits until the app calls
   * a notifications API, so an app that never uses them is never reported. React Native sets it once the app has called
   * `configure`.
   */
  checkModeAtStart?: boolean
  /**
   * Resolves once requests to the server are safe for the health window: at once, except on an update's first run, then
   * when its window ends. The registrations the core makes by itself (at launch, on a new token, on a tap) wait for it;
   * the ones an app asks for by calling the API do not. Absent: no wait.
   */
  afterFirstRunWindow?: () => Promise<void>
}

export class TorqNotificationsError extends Error {
  constructor(
    /** A server code such as `user_token_expired`, or `unavailable`, `network`, `invalid`. */
    readonly code: string,
    message: string,
    readonly status: number = 0,
    /** Seconds from a `Retry-After` header, when the answer had one. */
    readonly retryAfter: number | null = null,
  ) {
    super(message)
    this.name = 'TorqNotificationsError'
  }
}

export interface TorqNotifications {
  requestPermission(options?: { provisional?: boolean }): Promise<NotificationPermission>
  permission(): NotificationPermission
  registerForPush(): Promise<PushToken | null>
  identify(userId: string, options: { getUserToken: () => Promise<string> }): Promise<void>
  signOut(): Promise<void>
  onMessage(handler: (message: PushMessage) => void): () => void
  onOpen(handler: (message: PushMessage) => void): () => void
  preferences(): Promise<Preferences>
  setPreferences(patch: Preferences): Promise<Preferences>
  /** React Native `external` mode: hands over the token another library got. */
  setDeviceToken(
    token: unknown,
    options?: { kind?: 'token' | 'fid'; apnsEnvironment?: 'development' | 'production' | 'sandbox' },
  ): Promise<void>
  /** React Native `external` mode: hands over a tap another library saw. */
  opened(response: unknown): Promise<void>
  /** Starts listening (native events, registration). Safe to call more than once. */
  start(): void
  /** Removes every native listener, so a runtime reload leaves none behind. */
  dispose(): void
  inbox(status: InboxStatus): InboxStore
  /** Observable permission, for `useTorqNotificationPermission`. */
  permissionStore: ValueStore<NotificationPermission>
  preferencesStore: PreferencesStore
}

// ---- Small helpers ------------------------------------------------------------------------------------------------

export interface ValueStore<T> {
  get(): T
  subscribe(listener: () => void): () => void
  set(value: T): void
}

function valueStore<T>(initial: T): ValueStore<T> {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    get: () => value,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(next) {
      value = next
      for (const listener of [...listeners]) listener()
    },
  }
}

const PERMISSIONS: readonly string[] = ['granted', 'denied', 'provisional', 'undetermined']
const asPermission = (value: string): NotificationPermission =>
  PERMISSIONS.includes(value) ? (value as NotificationPermission) : 'undetermined'

/** The last 200 message ids, so a message that arrives twice is handled once (the same rule as native's ring). */
export class MessageRing {
  static readonly CAPACITY = 200
  private readonly order: string[] = []
  private readonly seen = new Set<string>()

  /** True when `id` is new and now remembered. */
  add(id: string): boolean {
    if (this.seen.has(id)) return false
    this.seen.add(id)
    this.order.push(id)
    if (this.order.length > MessageRing.CAPACITY) this.seen.delete(this.order.shift() as string)
    return true
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function asMessage(json: string): PushMessage | null {
  const value = parseJson(json)
  if (!isRecord(value) || typeof value.messageId !== 'string' || value.messageId === '') return null
  const text = (key: string): string | null => (typeof value[key] === 'string' ? (value[key] as string) : null)
  const data: Record<string, string> = {}
  if (isRecord(value.data))
    for (const [key, entry] of Object.entries(value.data)) if (typeof entry === 'string') data[key] = entry
  return {
    messageId: value.messageId,
    title: text('title'),
    body: text('body'),
    url: text('url'),
    data,
    silent: value.silent === true,
  }
}

function asToken(json: string): PushToken | null {
  const value = parseJson(json)
  if (!isRecord(value) || typeof value.token !== 'string' || value.token === '') return null
  if (value.provider !== 'apns' && value.provider !== 'fcm') return null
  const token: PushToken = {
    provider: value.provider,
    kind: value.kind === 'fid' ? 'fid' : 'token',
    token: value.token,
  }
  if (
    value.apnsEnvironment === 'development' ||
    value.apnsEnvironment === 'production' ||
    value.apnsEnvironment === 'sandbox'
  ) {
    token.apnsEnvironment = value.apnsEnvironment
  }
  return token
}

/** The Torq message in a tap as another push library hands it over (notifications.md, section 7, "React Native modes"). */
export function messageFromExternal(source: unknown): PushMessage | null {
  const candidates: unknown[] = []
  const walk = (value: unknown) => {
    if (isRecord(value)) candidates.push(value)
  }
  if (isRecord(source)) {
    walk(source)
    walk(source.data)
    walk(source.userInfo)
    const notification = isRecord(source.notification) ? source.notification : undefined
    const request = isRecord(notification?.request) ? notification.request : undefined
    const trigger = isRecord(request?.trigger) ? request.trigger : undefined
    // expo-notifications: iOS keeps the payload in `trigger.payload` (`content.data` holds only the body key there); on
    // Android a tap on a notification the system showed puts the data in `content.data`.
    walk(trigger?.payload)
    walk(isRecord(trigger?.remoteMessage) ? trigger.remoteMessage.data : undefined)
    walk(isRecord(request?.content) ? request.content.data : undefined)
  }
  for (const candidate of candidates) {
    const record = candidate as Record<string, unknown>
    let id: unknown
    let url: unknown
    if (typeof record.torq_m === 'string') {
      id = record.torq_m
      url = record.torq_u
    } else {
      // iOS: `torq` is a dictionary, or JSON text when a library flattened it.
      const torq = typeof record.torq === 'string' ? parseJson(record.torq) : record.torq
      if (isRecord(torq)) {
        id = torq.m
        url = torq.u
      }
    }
    if (typeof id === 'string' && id !== '') {
      return {
        messageId: id,
        title: null,
        body: null,
        url: typeof url === 'string' && url !== '' ? url : null,
        data: {},
        silent: false,
      }
    }
  }
  return null
}

// ---- The inbox ----------------------------------------------------------------------------------------------------

export interface InboxSnapshot {
  items: InboxItem[]
  unread: number
  unseen: number
  /** True until the first answer. */
  loading: boolean
  /** The server's code (`user_token_invalid`, `network`, ...) when the last read failed, else null. */
  error: string | null
  /** More pages exist. */
  hasMore: boolean
}

export interface InboxStore {
  readonly status: InboxStatus
  getSnapshot(): InboxSnapshot
  subscribe(listener: () => void): () => void
  refresh(): Promise<void>
  more(): Promise<void>
  change(ids: string[] | 'all', set: InboxSet): Promise<void>
  open(item: InboxItem): Promise<void>
}

export interface PreferencesSnapshot {
  preferences: Preferences
  loading: boolean
}
export interface PreferencesStore {
  getSnapshot(): PreferencesSnapshot
  subscribe(listener: () => void): () => void
  refresh(): Promise<void>
  update(patch: Preferences): Promise<void>
}

/** How long a socket may stay silent before the client asks for a new ticket. The server pings every 30 seconds. */
export const SILENCE_MS = 75_000
/** How often the inbox polls when no socket is available. */
export const POLL_MS = 60_000
const BACKOFF_FIRST_MS = 1_000
const BACKOFF_MAX_MS = 30_000
const DEFAULT_RETRY_AFTER_S = 60
/** A notification request that has not answered by now fails with `network`, so one stalled call cannot block the rest. */
export const REQUEST_TIMEOUT_MS = 15_000
/** In `external` mode, how long a registration waits for the app to hand over its token before it goes without one. */
export const EXTERNAL_TOKEN_WAIT_MS = 5_000

// ---- The core -----------------------------------------------------------------------------------------------------

interface Identity {
  userId: string
  getUserToken: () => Promise<string>
  token: string | null
}

interface Config {
  server: string
  appId: string
  channel: string
  platform: 'ios' | 'android'
  binaryVersion: string
}

export function createTorqNotifications(deps: NotificationsDeps): TorqNotifications {
  const { native } = deps
  const setTimer = deps.setTimer ?? ((callback, ms) => setTimeout(callback, ms))
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const external = deps.mode === 'external'
  const openGraceMs = deps.openGraceMs ?? 1000

  let identity: Identity | null = null
  /** Counts `identify` and `signOut` calls: the latest one wins, whatever order their requests finish in. */
  let identityEpoch = 0
  let token: PushToken | null = null
  /** The registration body last accepted, so an unchanged one is not sent twice. */
  let lastSent: string | null = null
  let started = false
  const unsubscribers: Array<() => void> = []
  const messageHandlers = new Set<(message: PushMessage) => void>()
  const openHandlers = new Set<(message: PushMessage) => void>()
  const received = new MessageRing()
  let receivedListening = false
  let pendingOpens: PushMessage[] = []
  let openTimer: unknown = null
  const permissionStore = valueStore<NotificationPermission>('undetermined')

  // -- State and the network

  function readState(): { installId: string; installSecret: string | null; config: Config; pushOptIn: boolean } {
    const state = parseJson(native.getState())
    const config = isRecord(state) && isRecord(state.config) ? state.config : null
    if (
      !isRecord(state) ||
      config === null ||
      typeof state.installId !== 'string' ||
      typeof config.server !== 'string' ||
      typeof config.appId !== 'string'
    ) {
      throw new TorqNotificationsError('unavailable', 'Torq is not running in this build, so notifications are off')
    }
    return {
      installId: state.installId,
      installSecret: typeof state.installSecret === 'string' && state.installSecret !== '' ? state.installSecret : null,
      pushOptIn: state.pushOptIn === true,
      config: {
        server: config.server.replace(/\/+$/, ''),
        appId: config.appId,
        channel: typeof config.channel === 'string' ? config.channel : '',
        platform: config.platform === 'android' ? 'android' : 'ios',
        binaryVersion: typeof config.binaryVersion === 'string' ? config.binaryVersion : '',
      },
    }
  }

  interface Answer {
    status: number
    body: Record<string, unknown>
    retryAfter: number | null
  }

  /** One request. Throws `network` when none was answered; the caller decides what a status means. */
  async function send(
    method: string,
    path: string,
    options: { body?: unknown; secret?: string | null; bearer?: string | null } = {},
  ): Promise<Answer> {
    const { config } = readState()
    const headers: Record<string, string> = {}
    if (options.body !== undefined) headers['content-type'] = 'application/json'
    if (options.secret) headers['x-torq-install-secret'] = options.secret
    if (options.bearer) headers.authorization = `Bearer ${options.bearer}`
    const controller = new AbortController()
    let expire: (error: Error) => void = () => {}
    const expired = new Promise<never>((_, reject) => {
      expire = reject
    })
    const timer = setTimer(() => {
      controller.abort()
      // A fetch that ignores the abort must still end the call, or it would hold up every call queued behind it.
      expire(new TorqNotificationsError('network', 'the Torq server did not answer in time'))
    }, REQUEST_TIMEOUT_MS)
    const attempt = (async (): Promise<Answer> => {
      let response: FetchResponse
      try {
        response = await deps.fetch(`${config.server}${path}`, {
          method,
          headers,
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
          signal: controller.signal,
        })
      } catch (error) {
        throw new TorqNotificationsError(
          'network',
          `could not reach the Torq server: ${(error as Error)?.message ?? error}`,
        )
      }
      const parsed = parseJson(await response.text().catch(() => ''))
      const retry = Number.parseInt(response.headers.get('retry-after') ?? '', 10)
      return {
        status: response.status,
        body: isRecord(parsed) ? parsed : {},
        retryAfter: Number.isFinite(retry) && retry > 0 ? retry : null,
      }
    })()
    // When the timer wins, a late failure of the attempt is not an unhandled rejection.
    attempt.catch(() => {})
    try {
      return await Promise.race([attempt, expired])
    } finally {
      clearTimer(timer)
    }
  }

  function failure(answer: Answer): TorqNotificationsError {
    const code = typeof answer.body.error === 'string' ? answer.body.error : `http_${answer.status}`
    const message =
      typeof answer.body.message === 'string' ? answer.body.message : `the server answered ${answer.status}`
    return new TorqNotificationsError(code, message, answer.status, answer.retryAfter)
  }

  /** Device calls take turns, so a registration never races an identify for the same secret. */
  let chain: Promise<unknown> = Promise.resolve()
  function serial<T>(work: () => Promise<T>): Promise<T> {
    const next = chain.then(work, work)
    chain = next.catch(() => {})
    return next
  }

  async function userToken(fresh: boolean): Promise<string | null> {
    if (identity === null) return null
    if (fresh || identity.token === null) identity.token = await identity.getUserToken()
    return identity.token
  }

  /**
   * A call to a device route with the install secret (and the user token when signed in). `401 user_token_expired` asks
   * `getUserToken` again, once, and retries. `401 install_secret` makes a new install id, registers again and retries
   * once (notifications.md, section 2).
   */
  async function device(
    method: string,
    path: string,
    body: (ids: { appId: string; installId: string }) => unknown,
    options: { user?: boolean } = {},
  ): Promise<Answer> {
    let recovered = false
    let refreshed = false
    for (;;) {
      const state = readState()
      const bearer = options.user === false ? null : await userToken(false)
      const ids = { appId: state.config.appId, installId: state.installId }
      const payload = body(ids)
      const query = method === 'GET' ? `?${new URLSearchParams(payload as Record<string, string>).toString()}` : ''
      const answer = await send(method, `${path}${query}`, {
        body: method === 'GET' ? undefined : payload,
        secret: state.installSecret,
        bearer,
      })
      if (answer.status < 400) return answer
      const error = failure(answer)
      if (error.code === 'user_token_invalid') inboxLive.needIdentity()
      if (error.code === 'user_token_expired' && !refreshed && identity !== null) {
        refreshed = true
        await userToken(true)
        continue
      }
      if (error.code === 'install_secret' && !recovered) {
        recovered = true
        await serial(() => recoverFrom(ids.installId))
        continue
      }
      throw error
    }
  }

  // -- Registration

  function currentToken(): PushToken | null {
    return token
  }

  /**
   * A registration replaces the server's token with the one it carries, so one sent before this launch's token is known
   * would clear it. `waitForToken` holds registrations until the token is known: native answered `registerForPush`
   * (Torq mode), or the app called `setDeviceToken` or `EXTERNAL_TOKEN_WAIT_MS` passed (external mode, where an app that
   * only reads the inbox never hands one over).
   */
  let tokenWait: Promise<void> | null = null
  let tokenKnown: (() => void) | null = null
  function waitForToken(graceMs: number | null): void {
    if (tokenWait !== null || token !== null) return
    tokenWait = new Promise<void>((resolve) => {
      let timer: unknown = null
      tokenKnown = () => {
        if (timer !== null) clearTimer(timer)
        timer = null
        tokenKnown = null
        resolve()
      }
      if (graceMs !== null) timer = setTimer(() => tokenKnown?.(), graceMs)
    })
  }
  function endTokenWait(): void {
    tokenKnown?.()
  }

  function registrationBody(): Record<string, unknown> {
    const state = readState()
    const platform = state.config.platform
    const current = currentToken()
    const body: Record<string, unknown> = {
      appId: state.config.appId,
      installId: state.installId,
      platform,
      framework: deps.framework,
      sdkVersion: deps.sdkVersion,
      provider: platform === 'ios' ? 'apns' : 'fcm',
      permission: asPermission(native.notificationPermission()),
    }
    if (current !== null) {
      body.deviceToken = current.token
      body.tokenKind = current.kind
      if (platform === 'ios') {
        const env = current.apnsEnvironment
        if (env !== undefined) body.apnsEnvironment = env === 'development' ? 'sandbox' : env
      }
    }
    const locale = cleanLocale((deps.locale ?? defaultLocale)())
    const timezone = (deps.timezone ?? defaultTimezone)()
    if (locale) body.locale = locale
    if (timezone) body.timezone = timezone
    if (state.config.channel !== '') body.channel = state.config.channel
    if (state.config.binaryVersion !== '') body.binaryVersion = state.config.binaryVersion
    return body
  }

  /** `POST /v1/notify/installs`, sent only when the body changed or the install has no secret yet. */
  function register(force = false): Promise<void> {
    return serial(async () => {
      if (tokenWait !== null) await tokenWait
      const state = readState()
      const body = registrationBody()
      const key = JSON.stringify(body)
      if (!force && state.installSecret !== null && key === lastSent) return
      const answer = await send('POST', '/v1/notify/installs', { body, secret: state.installSecret })
      if (answer.status < 400) {
        keepSecret(answer)
        lastSent = key
        return
      }
      const error = failure(answer)
      // The secret is lost or wrong: this install can never be reached again, so it becomes a new one.
      if (error.code === 'install_secret') return recoverFrom(state.installId)
      throw error
    })
  }

  /** Bumped by `dispose`: a registration that was waiting for the health window then finds its listeners gone. */
  let generation = 0

  /**
   * A registration the core makes by itself. On an update's first run it waits for the health window to end, so that a
   * large answer from the server cannot get the app killed inside it and fail a good update. It holds no timer: if the
   * gate's reload replaces the runtime, the wait never ends and the new runtime registers.
   */
  function autoRegister(): Promise<void> {
    const mine = generation
    const wait = deps.afterFirstRunWindow
    if (wait === undefined) return register()
    let window: Promise<void>
    try {
      window = wait()
    } catch {
      window = Promise.resolve()
    }
    return window.then(
      () => (mine === generation ? register() : undefined),
      () => (mine === generation ? register() : undefined),
    )
  }

  function keepSecret(answer: Answer): void {
    if (typeof answer.body.installSecret === 'string' && answer.body.installSecret !== '') {
      native.setInstallSecret(answer.body.installSecret)
    }
  }

  /**
   * The install id `refused` was refused its secret: make a new install id, register it, and sign it in again when the
   * app had a user. It runs inside `serial`, and only once for an id: a second caller that was refused with the same id
   * finds the id already replaced and goes on with the new one. The new id also changes the install's rollout bucket and
   * experiment arm, which are drawn from it (notifications.md, section 2).
   */
  async function recoverFrom(refused: string): Promise<void> {
    if (readState().installId !== refused) return
    native.resetInstallId()
    lastSent = null
    resetRecipient()
    const state = readState()
    const body = registrationBody()
    const answer = await send('POST', '/v1/notify/installs', { body, secret: state.installSecret })
    if (answer.status >= 400) throw failure(answer)
    keepSecret(answer)
    lastSent = JSON.stringify(body)
    if (identity !== null) await bind(identity)
  }

  async function bind(who: Identity): Promise<void> {
    let refreshed = false
    for (;;) {
      const state = readState()
      const bearer = await userToken(refreshed)
      const answer = await send('POST', '/v1/notify/identify', {
        body: { appId: state.config.appId, installId: state.installId },
        secret: state.installSecret,
        bearer,
      })
      if (answer.status < 400) return
      const error = failure(answer)
      if (error.code === 'user_token_expired' && !refreshed) {
        refreshed = true
        who.token = null
        continue
      }
      throw error
    }
  }

  /** The server takes at most 35 characters: Android's tags can carry Unicode extensions (`en-US-u-nu-latn`), which it has no use for. */
  function cleanLocale(value: string | undefined): string | undefined {
    if (!value) return undefined
    return value.replace(/-[0-9a-z]-.*$/i, '').slice(0, 35)
  }

  function defaultLocale(): string | undefined {
    try {
      return Intl.DateTimeFormat().resolvedOptions().locale
    } catch {
      return undefined
    }
  }

  function defaultTimezone(): string | undefined {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone
    } catch {
      return undefined
    }
  }

  // -- Native events

  function deliverOpen(message: PushMessage): void {
    if (openHandlers.size > 0) {
      for (const handler of [...openHandlers]) handler(message)
      return
    }
    // No handler yet: the app may still be starting. Wait a moment for one before opening the link by default.
    pendingOpens.push(message)
    if (openTimer === null) {
      openTimer = setTimer(() => {
        openTimer = null
        const waiting = pendingOpens
        pendingOpens = []
        if (openHandlers.size > 0) for (const m of waiting) for (const handler of [...openHandlers]) handler(m)
        else for (const m of waiting) if (m.url !== null) deps.openUrl(m.url)
      }, openGraceMs)
    }
  }

  /** A tap, from native or from another library: tell the server, then hand it to the app. */
  function handleOpen(message: PushMessage): void {
    // Registers first: a tap that launched the app comes before anything else has made the install known to the server.
    const mine = generation
    void autoRegister()
      .then(() => {
        // Dropped while it waited for the health window: the listeners are gone, so the report is not sent either.
        if (mine !== generation) return undefined
        return serial(async () => {
          const state = readState()
          const answer = await send('POST', '/v1/notify/opened', {
            body: { appId: state.config.appId, installId: state.installId, messageId: message.messageId },
            secret: state.installSecret,
          })
          if (answer.status >= 400) throw failure(answer)
        })
      })
      .catch(() => {
        // The tap still opens the link: a lost report is not worth a dead link.
      })
    deliverOpen(message)
  }

  function handleReceived(message: PushMessage): void {
    if (!received.add(message.messageId)) return
    for (const handler of [...messageHandlers]) handler(message)
  }

  function listenForReceived(): void {
    if (external || receivedListening || !started) return
    receivedListening = true
    unsubscribers.push(
      native.addOnPushReceivedListener((json) => {
        const message = asMessage(json)
        if (message !== null) handleReceived(message)
      }),
    )
  }

  function adoptToken(next: PushToken): void {
    const same = token !== null && token.token === next.token && token.kind === next.kind
    token = next
    endTokenWait()
    if (!same) void autoRegister().catch(() => {})
  }

  function start(): void {
    if (started) return
    started = true
    let optedIn = false
    try {
      optedIn = readState().pushOptIn
    } catch {
      // No Torq store (a Debug build): nothing to register.
      started = false
      return
    }
    permissionStore.set(asPermission(native.notificationPermission()))
    // After a reload that did not happen, the inbox's connection was closed with the rest: open it again.
    inboxLive.resume()
    if (!external) {
      unsubscribers.push(
        native.addOnPushTokenListener((json) => {
          const next = asToken(json)
          if (next !== null) adoptToken(next)
        }),
        native.addOnPushOpenedListener((json) => {
          const message = asMessage(json)
          if (message !== null) handleOpen(message)
        }),
      )
      if (messageHandlers.size > 0) listenForReceived()
      if (deps.checkModeAtStart) checkMode()
    } else {
      waitForToken(EXTERNAL_TOKEN_WAIT_MS)
    }
    if (optedIn && !external) {
      // Registers for remote notifications on every launch, as Apple asks, and answers the current token. Registrations
      // wait for that answer, so none of them clears the token the server holds.
      waitForToken(null)
      void native
        .registerForPush()
        .then((json) => {
          const next = json === '' ? null : asToken(json)
          if (next !== null) adoptToken(next)
          else {
            endTokenWait()
            return autoRegister()
          }
        })
        .catch(() => {
          endTokenWait()
          return autoRegister().catch(() => {})
        })
    } else if (optedIn || token !== null) {
      void autoRegister().catch(() => {})
    }
  }

  /** A notifications API was used: start, and check the mode (once) now that the app has shown it uses them. */
  function engage(): void {
    start()
    if (modeChecked || !started) return
    modeChecked = true
    if (!external) checkMode()
  }

  /** React Native: the JavaScript option must match the build, or the two push libraries would fight. */
  let modeChecked = false
  function checkMode(): void {
    modeChecked = true
    if (deps.mode === undefined || typeof native.notificationsMode !== 'function') return
    try {
      if (native.notificationsMode() !== deps.mode)
        native.reportEvent?.('{"event":"js_error","reason":"push_conflict"}')
    } catch {
      // An older binary has no such method.
    }
  }

  function dispose(): void {
    for (const remove of unsubscribers.splice(0)) remove()
    started = false
    generation += 1
    receivedListening = false
    if (openTimer !== null) clearTimer(openTimer)
    openTimer = null
    // Nothing waits for a token that the next `start` will ask for again.
    endTokenWait()
    tokenWait = null
    inboxLive.stop()
  }

  // -- Public API

  const api: TorqNotifications = {
    permissionStore,
    start,
    dispose,

    permission() {
      const value = asPermission(native.notificationPermission())
      permissionStore.set(value)
      return value
    },

    async requestPermission(options) {
      if (external) {
        throw new TorqNotificationsError(
          'invalid',
          "ask for permission with the push library you use: this app's notifications are external",
        )
      }
      engage()
      const value = asPermission(await native.requestNotificationPermission(options?.provisional === true))
      permissionStore.set(value)
      // The system answered: registering now carries the new permission.
      void register().catch(() => {})
      return value
    },

    async registerForPush() {
      if (external) {
        throw new TorqNotificationsError('invalid', 'in external mode, hand the token over with setDeviceToken')
      }
      engage()
      const json = await native.registerForPush()
      if (json === '') return null
      const next = asToken(json)
      if (next === null) return null
      adoptToken(next)
      return next
    },

    async identify(userId, options) {
      engage()
      const epoch = ++identityEpoch
      try {
        await register()
        await serial(async () => {
          // A later `identify` or `signOut` wins, whichever request finishes first.
          if (epoch !== identityEpoch) return
          identity = { userId, getUserToken: options.getUserToken, token: null }
          await bind(identity)
        })
      } finally {
        // Whether or not the server took it, the inbox and preferences on screen are no longer the previous user's.
        if (epoch === identityEpoch) resetRecipient()
      }
    },

    async signOut() {
      const epoch = ++identityEpoch
      identity = null
      try {
        await serial(async () => {
          if (epoch !== identityEpoch) return
          const state = readState()
          const answer = await send('DELETE', '/v1/notify/identify', {
            body: { appId: state.config.appId, installId: state.installId },
            secret: state.installSecret,
          })
          if (answer.status >= 400) throw failure(answer)
        })
      } finally {
        if (epoch === identityEpoch) resetRecipient()
      }
    },

    onMessage(handler) {
      messageHandlers.add(handler)
      engage()
      listenForReceived()
      return () => {
        messageHandlers.delete(handler)
      }
    },

    onOpen(handler) {
      openHandlers.add(handler)
      engage()
      if (pendingOpens.length > 0) {
        const waiting = pendingOpens
        pendingOpens = []
        if (openTimer !== null) clearTimer(openTimer)
        openTimer = null
        for (const message of waiting) handler(message)
      }
      return () => {
        openHandlers.delete(handler)
      }
    },

    async preferences() {
      engage()
      await register()
      const answer = await device('GET', '/v1/notify/preferences', (ids) => ids)
      return isRecord(answer.body.preferences) ? answer.body.preferences : {}
    },

    async setPreferences(patch) {
      engage()
      await register()
      const answer = await device('PUT', '/v1/notify/preferences', (ids) => ({ ...ids, preferences: patch }))
      return isRecord(answer.body.preferences) ? answer.body.preferences : {}
    },

    async setDeviceToken(raw, options) {
      if (!external) throw new TorqNotificationsError('invalid', 'setDeviceToken is for external mode')
      const state = readState()
      const platform = state.config.platform
      let value: string | undefined
      let type: string | undefined
      if (typeof raw === 'string') value = raw
      else if (isRecord(raw) && typeof raw.data === 'string') {
        value = raw.data
        type = typeof raw.type === 'string' ? raw.type : undefined
      }
      if (value === undefined || value === '')
        throw new TorqNotificationsError('invalid', 'the token is empty or not text')
      // An FCM token on iOS is not an APNs token: Torq sends iOS pushes through APNs.
      if (platform === 'ios' && (type === 'fcm' || (type !== undefined && type !== 'ios'))) {
        throw new TorqNotificationsError('invalid', 'on iOS Torq needs the APNs token, not an FCM token')
      }
      engage()
      const next: PushToken = {
        provider: platform === 'ios' ? 'apns' : 'fcm',
        kind: options?.kind ?? 'token',
        token: value,
      }
      if (platform === 'ios') next.apnsEnvironment = options?.apnsEnvironment ?? 'production'
      token = next
      endTokenWait()
      await register()
    },

    async opened(response) {
      if (!external) throw new TorqNotificationsError('invalid', 'opened is for external mode')
      engage()
      const message = messageFromExternal(response)
      if (message === null) return
      handleOpen(message)
    },

    inbox: (status) => inboxFor(status),
    preferencesStore: null as unknown as PreferencesStore,
  }

  // -- The inbox stores

  const inboxes = new Map<InboxStatus, InboxStoreImpl>()

  function inboxFor(status: InboxStatus): InboxStore {
    let store = inboxes.get(status)
    if (!store) {
      store = new InboxStoreImpl(status)
      inboxes.set(status, store)
    }
    return store
  }

  function resetInboxes(): void {
    for (const store of inboxes.values()) store.reset()
  }

  /** The recipient changed (identify, sign-out, a new install id): what is on screen is no longer theirs. */
  function resetRecipient(): void {
    resetInboxes()
    resetPreferences()
    inboxLive.reconnect()
  }

  function activeInboxes(): InboxStoreImpl[] {
    return [...inboxes.values()].filter((store) => store.listening())
  }

  class InboxStoreImpl implements InboxStore {
    private snapshot: InboxSnapshot = { items: [], unread: 0, unseen: 0, loading: true, error: null, hasMore: false }
    private readonly listeners = new Set<() => void>()
    private next: string | null = null
    private loaded = false
    private loadingPage = false
    /** Bumps on every reset, so an answer for a recipient that was replaced is dropped. */
    private generation = 0

    constructor(readonly status: InboxStatus) {}

    listening(): boolean {
      return this.listeners.size > 0
    }

    getSnapshot = (): InboxSnapshot => this.snapshot

    subscribe = (listener: () => void): (() => void) => {
      this.listeners.add(listener)
      if (this.listeners.size === 1) {
        engage()
        inboxLive.add()
        void this.refresh().catch(() => {})
      }
      return () => {
        this.listeners.delete(listener)
        if (this.listeners.size === 0) inboxLive.remove()
      }
    }

    private set(patch: Partial<InboxSnapshot>): void {
      this.snapshot = { ...this.snapshot, ...patch }
      for (const listener of [...this.listeners]) listener()
    }

    reset(): void {
      this.generation++
      this.next = null
      this.loaded = false
      this.snapshot = { items: [], unread: 0, unseen: 0, loading: true, error: null, hasMore: false }
      for (const listener of [...this.listeners]) listener()
      if (this.listening()) void this.refresh().catch(() => {})
    }

    private async page(
      before: string | null,
    ): Promise<{ items: InboxItem[]; unread: number; unseen: number; next: string | null }> {
      await register()
      const generation = this.generation
      const answer = await device('GET', '/v1/notify/inbox', (ids) => ({
        ...ids,
        status: this.status,
        ...(before === null ? {} : { before }),
      }))
      if (generation !== this.generation) throw new TorqNotificationsError('stale', 'the inbox changed recipient')
      const items = Array.isArray(answer.body.items) ? (answer.body.items as InboxItem[]) : []
      return {
        items,
        unread: typeof answer.body.unread === 'number' ? answer.body.unread : 0,
        unseen: typeof answer.body.unseen === 'number' ? answer.body.unseen : 0,
        next: typeof answer.body.next === 'string' ? answer.body.next : null,
      }
    }

    async refresh(): Promise<void> {
      try {
        const page = await this.page(null)
        this.next = page.next
        this.loaded = true
        this.set({
          items: page.items,
          unread: page.unread,
          unseen: page.unseen,
          loading: false,
          error: null,
          hasMore: page.next !== null,
        })
      } catch (error) {
        const code = (error as TorqNotificationsError).code
        if (code === 'stale') return
        // A failed read ends the loading state and says so, so a screen shows the error and not an empty inbox. The items
        // stay as they were, and the next poll or reconnect tries again.
        this.set({ loading: false, error: typeof code === 'string' ? code : 'network' })
        throw error
      }
    }

    async more(): Promise<void> {
      if (this.next === null || this.loadingPage) return
      this.loadingPage = true
      try {
        const page = await this.page(this.next)
        this.next = page.next
        const known = new Set(this.snapshot.items.map((item) => item.id))
        this.set({
          items: [...this.snapshot.items, ...page.items.filter((item) => !known.has(item.id))],
          unread: page.unread,
          unseen: page.unseen,
          hasMore: page.next !== null,
        })
      } catch (error) {
        if ((error as TorqNotificationsError).code !== 'stale') throw error
      } finally {
        this.loadingPage = false
      }
    }

    async change(ids: string[] | 'all', set: InboxSet): Promise<void> {
      if (ids !== 'all' && ids.length === 0) return
      await register()
      const answer = await device('POST', '/v1/notify/inbox/status', (base) => ({
        ...base,
        ...(ids === 'all' ? { all: true } : { ids }),
        set,
      }))
      const unread = typeof answer.body.unread === 'number' ? answer.body.unread : this.snapshot.unread
      this.applyChange(ids === 'all' ? null : ids, set, unread)
      // The other stores follow the same change, so a hook for `all` and one for `unread` agree.
      for (const store of inboxes.values())
        if (store !== this) store.applyChange(ids === 'all' ? null : ids, set, unread)
    }

    async open(item: InboxItem): Promise<void> {
      await this.change([item.id], 'interacted').catch(() => {})
      const message: PushMessage = {
        messageId: item.id,
        title: item.title,
        body: item.body,
        url: item.url,
        data: {},
        silent: false,
      }
      if (openHandlers.size > 0) for (const handler of [...openHandlers]) handler(message)
      else if (item.url !== null) deps.openUrl(item.url)
    }

    /** Applies a status change (from a call, or a `status` frame) to the items held here. */
    applyChange(ids: string[] | null, set: InboxSet, unread: number): void {
      const now = new Date((deps.now ?? Date.now)()).toISOString()
      const hit = (item: InboxItem) => ids === null || ids.includes(item.id)
      let refreshNeeded = false
      let items = this.snapshot.items
      switch (set) {
        case 'read':
        case 'interacted':
          // The server counts an interaction as a read and a sight too, so the item leaves the unread list.
          items =
            this.status === 'unread'
              ? items.filter((item) => !hit(item))
              : items.map((item) =>
                  hit(item)
                    ? {
                        ...item,
                        readAt: item.readAt ?? now,
                        seenAt: item.seenAt ?? now,
                        interactedAt: set === 'interacted' ? (item.interactedAt ?? now) : item.interactedAt,
                      }
                    : item,
                )
          break
        case 'seen':
          items = items.map((item) => (hit(item) && item.seenAt === null ? { ...item, seenAt: now } : item))
          break
        case 'archived':
          items = this.status === 'archived' ? items : items.filter((item) => !hit(item))
          refreshNeeded = this.status === 'archived'
          break
        case 'unread':
        case 'unarchived':
          // The change makes messages reappear in a list, which only the server can say.
          refreshNeeded = true
          break
      }
      this.set({ items, unread })
      if (refreshNeeded && this.listening()) void this.refresh().catch(() => {})
    }

    /** A new message from a `message` frame: the lists it belongs to show it, and every list's counts follow. */
    receive(item: InboxItem): void {
      if (!this.loaded || this.snapshot.items.some((existing) => existing.id === item.id)) return
      const counts = item.readAt === null && item.archivedAt === null
      const belongs = this.status === 'all' || (this.status === 'unread' && counts)
      this.set({
        ...(belongs ? { items: [item, ...this.snapshot.items] } : {}),
        ...(counts
          ? { unread: this.snapshot.unread + 1, unseen: this.snapshot.unseen + (item.seenAt === null ? 1 : 0) }
          : {}),
      })
    }
  }

  // -- The live connection and its fallback

  /**
   * One connection serves every open inbox hook. Subscribers are counted: the first starts it, the last stops it. A
   * ticket answered `429`, a runtime with no WebSocket, and a socket that keeps failing all make it poll every minute.
   */
  const inboxLive = (() => {
    let subscribers = 0
    let socket: TorqSocket | null = null
    let generation = 0
    let backoff = BACKOFF_FIRST_MS
    let silence: unknown = null
    let retry: unknown = null
    let poll: unknown = null
    /** The generation whose ticket request is in flight. A request for an older generation does not hold back a newer one. */
    let connectingGen: number | null = null
    /** The server wants a user token the app has not given (`user_token_invalid`): nothing retries until `identify`. */
    let blocked = false

    const clear = (handle: unknown) => {
      if (handle !== null) clearTimer(handle)
    }

    function polling(on: boolean): void {
      if (on === (poll !== null)) return
      if (!on) {
        clear(poll)
        poll = null
        return
      }
      const tick = () => {
        poll = setTimer(tick, POLL_MS)
        for (const store of activeInboxes()) void store.refresh().catch(() => {})
      }
      poll = setTimer(tick, POLL_MS)
    }

    function closeSocket(): void {
      clear(silence)
      silence = null
      const current = socket
      socket = null
      if (current !== null) {
        current.onopen = current.onmessage = current.onclose = null
        try {
          current.close()
        } catch {
          // Already closed.
        }
      }
    }

    function armSilence(mine: number): void {
      clear(silence)
      silence = setTimer(() => {
        if (mine === generation) lost(mine)
      }, SILENCE_MS)
    }

    /** The socket closed, or went quiet: ask for a new ticket after a backoff. */
    function lost(mine: number): void {
      if (mine !== generation) return
      closeSocket()
      clear(retry)
      const wait = backoff
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS)
      retry = setTimer(() => void connect(), wait)
    }

    function apply(frame: unknown): void {
      if (!isRecord(frame)) return
      if (frame.type === 'message' && isRecord(frame.item)) {
        const item = frame.item as unknown as InboxItem
        for (const store of activeInboxes()) store.receive(item)
      } else if (frame.type === 'status' && typeof frame.set === 'string' && typeof frame.unread === 'number') {
        const ids = Array.isArray(frame.ids) ? (frame.ids as string[]) : null
        for (const store of activeInboxes()) store.applyChange(ids, frame.set as InboxSet, frame.unread)
      }
    }

    async function connect(): Promise<void> {
      if (subscribers === 0 || blocked || socket !== null || connectingGen === generation) return
      const mine = generation
      if (deps.createSocket === undefined) {
        polling(true)
        return
      }
      connectingGen = mine
      try {
        await register()
        const answer = await device('POST', '/v1/notify/inbox/ticket', (ids) => ids)
        if (mine !== generation || subscribers === 0) return
        const ticket = answer.body.ticket
        if (typeof ticket !== 'string' || ticket === '')
          throw new TorqNotificationsError('invalid', 'the server gave no ticket')
        const { config } = readState()
        const url = `${config.server.replace(/^http/, 'ws')}/v1/notify/inbox/socket?ticket=${encodeURIComponent(ticket)}`
        const made = deps.createSocket(url)
        socket = made
        made.onopen = () => {
          if (mine !== generation) return
          backoff = BACKOFF_FIRST_MS
          polling(false)
          armSilence(mine)
          // Anything missed while the socket was down.
          for (const store of activeInboxes()) void store.refresh().catch(() => {})
        }
        made.onmessage = (data) => {
          if (mine !== generation) return
          armSilence(mine)
          apply(parseJson(data))
        }
        made.onclose = () => lost(mine)
      } catch (error) {
        if (mine !== generation) return
        const code = (error as TorqNotificationsError).code
        // `device` has already stopped the connection and the polling until the app identifies.
        if (code === 'user_token_invalid') return
        if (code === 'rate_limited') {
          // Over the server's socket caps: poll, and ask again after what the server said.
          polling(true)
          clear(retry)
          const seconds = (error as TorqNotificationsError).retryAfter ?? DEFAULT_RETRY_AFTER_S
          retry = setTimer(() => void connect(), seconds * 1000)
        } else {
          polling(true)
          lost(mine)
        }
      } finally {
        if (connectingGen === mine) connectingGen = null
        // The recipient changed while this ran, and whoever changed it found this attempt in the way: go on from here.
        if (mine !== generation && subscribers > 0 && socket === null && retry === null && connectingGen === null) {
          void connect()
        }
      }
    }

    return {
      add(): void {
        subscribers++
        if (subscribers === 1) {
          generation++
          backoff = BACKOFF_FIRST_MS
          blocked = false
          void connect()
        }
      },
      remove(): void {
        subscribers = Math.max(0, subscribers - 1)
        if (subscribers === 0) shutdown()
      },
      /** The recipient changed (identify, sign-out, a new install id): drop the connection and open a new one. */
      reconnect(): void {
        if (subscribers === 0) return
        generation++
        closeSocket()
        clear(retry)
        retry = null
        backoff = BACKOFF_FIRST_MS
        blocked = false
        void connect()
      },
      /** The runtime listens again after `dispose` (a reload that did not start): open the connection the open hooks need. */
      resume(): void {
        if (subscribers === 0) return
        backoff = BACKOFF_FIRST_MS
        void connect()
      },
      /** The server refused for want of a user token: stop asking until `identify` (or a new hook) says there is one. */
      needIdentity(): void {
        blocked = true
        polling(false)
        clear(retry)
        retry = null
      },
      stop(): void {
        shutdown()
      },
    }

    function shutdown(): void {
      generation++
      closeSocket()
      clear(retry)
      retry = null
      polling(false)
    }
  })()

  // -- Preferences store

  const preferencesState = valueStore<PreferencesSnapshot>({ preferences: {}, loading: true })
  let preferencesListeners = 0
  /** Another user's preferences (or another install's) must not stay on screen. */
  function resetPreferences(): void {
    preferencesState.set({ preferences: {}, loading: true })
    if (preferencesListeners > 0) void preferencesStore.refresh().catch(() => {})
  }
  const preferencesStore: PreferencesStore = {
    getSnapshot: preferencesState.get,
    subscribe(listener) {
      const remove = preferencesState.subscribe(listener)
      preferencesListeners++
      let live = true
      return () => {
        if (live) preferencesListeners--
        live = false
        remove()
      }
    },
    async refresh() {
      try {
        const preferences = await api.preferences()
        preferencesState.set({ preferences, loading: false })
      } catch (error) {
        preferencesState.set({ ...preferencesState.get(), loading: false })
        throw error
      }
    },
    async update(patch) {
      const preferences = await api.setPreferences(patch)
      preferencesState.set({ preferences, loading: false })
    },
  }
  ;(api as { preferencesStore: PreferencesStore }).preferencesStore = preferencesStore

  return api
}

// ---- Hooks --------------------------------------------------------------------------------------------------------

export interface TorqInboxOptions {
  /** Which list: `unread` (the default), `all` or `archived`. */
  status?: InboxStatus
}

export interface TorqInbox {
  items: InboxItem[]
  /** Messages not read and not archived: the number a bell shows. */
  unread: number
  /** True until the first answer. */
  loading: boolean
  /** The code of the last read that failed (`user_token_invalid`: call `Torq.notifications.identify`), else null. */
  error: string | null
  /** Marks messages read: one id, several, or none for every message. */
  markRead(ids?: string | string[]): Promise<void>
  markAllRead(): Promise<void>
  archive(ids: string | string[]): Promise<void>
  /** Marks an item interacted and opens its `url` through the app's `onOpen` handler, or the link opener. */
  open(item: InboxItem): Promise<void>
  /** Loads the next page; does nothing when there is none. */
  more(): Promise<void>
}

export interface TorqPreferencesState {
  preferences: Preferences
  loading: boolean
  update(patch: Preferences): Promise<void>
}

export interface TorqNotificationPermissionState {
  permission: NotificationPermission
  request(options?: { provisional?: boolean }): Promise<NotificationPermission>
  refresh(): NotificationPermission
}

/** Builds the hooks of one notifications core. Each SDK exports them from its `index`. */
export function createNotificationHooks(getNotifications: () => TorqNotifications) {
  function useTorqInbox(options: TorqInboxOptions = {}): TorqInbox {
    const store = getNotifications().inbox(options.status ?? 'unread')
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
    const ids = (value: string | string[]) => (Array.isArray(value) ? value : [value])
    return {
      items: snapshot.items,
      unread: snapshot.unread,
      loading: snapshot.loading,
      error: snapshot.error,
      markRead: useCallback((value) => store.change(value === undefined ? 'all' : ids(value), 'read'), [store]),
      markAllRead: useCallback(() => store.change('all', 'read'), [store]),
      archive: useCallback((value) => store.change(ids(value), 'archived'), [store]),
      open: useCallback((item) => store.open(item), [store]),
      more: useCallback(() => store.more(), [store]),
    }
  }

  function useTorqPreferences(): TorqPreferencesState {
    const store = getNotifications().preferencesStore
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
    useEffect(() => {
      void store.refresh().catch(() => {})
    }, [store])
    return {
      preferences: snapshot.preferences,
      loading: snapshot.loading,
      update: useCallback((patch) => store.update(patch), [store]),
    }
  }

  function useTorqNotificationPermission(): TorqNotificationPermissionState {
    const store = getNotifications().permissionStore
    const permission = useSyncExternalStore(store.subscribe, store.get)
    useEffect(() => {
      getNotifications().permission()
    }, [])
    return {
      permission,
      request: useCallback((options) => getNotifications().requestPermission(options), []),
      refresh: useCallback(() => getNotifications().permission(), []),
    }
  }

  return { useTorqInbox, useTorqPreferences, useTorqNotificationPermission }
}
