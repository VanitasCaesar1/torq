import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import vectors from '../tests/vectors/notifications.json'
import {
  EXTERNAL_TOKEN_WAIT_MS,
  MessageRing,
  POLL_MS,
  REQUEST_TIMEOUT_MS,
  SILENCE_MS,
  TorqNotificationsError,
  createNotificationHooks,
  createTorqNotifications,
  messageFromExternal,
  type CreateSocket,
  type NotificationsDeps,
  type TorqNotificationsNative,
  type TorqSocket,
} from './notifications'

const INSTALL = '11111111-1111-4111-8111-111111111111'
const NEW_INSTALL = '22222222-2222-4222-8222-222222222222'

/** A native module with the hub's behaviour: events wait for a listener, and a removed listener hears nothing. */
class FakeNative implements TorqNotificationsNative {
  installId = INSTALL
  installSecret: string | null = null
  pushOptIn = false
  platform: 'ios' | 'android' = 'ios'
  permissionName = 'granted'
  tokenJson = ''
  mode: string | undefined
  calls: string[] = []
  events: string[] = []
  private hubs: Record<'token' | 'received' | 'opened', { listeners: Set<(json: string) => void>; queue: string[] }> = {
    token: { listeners: new Set(), queue: [] },
    received: { listeners: new Set(), queue: [] },
    opened: { listeners: new Set(), queue: [] },
  }

  getState() {
    return JSON.stringify({
      v: 1,
      installId: this.installId,
      ...(this.installSecret === null ? {} : { installSecret: this.installSecret }),
      ...(this.pushOptIn ? { pushOptIn: true } : {}),
      config: {
        server: 'https://torq.example.com/',
        appId: 'shop',
        channel: 'production',
        platform: this.platform,
        binaryVersion: '2.4.0/45',
      },
    })
  }
  notificationPermission() {
    return this.permissionName
  }
  async requestNotificationPermission(provisional: boolean) {
    this.calls.push(`requestPermission:${provisional}`)
    this.permissionName = provisional ? 'provisional' : 'granted'
    return this.permissionName
  }
  async registerForPush() {
    this.calls.push('registerForPush')
    return this.tokenJson
  }
  setInstallSecret(secret: string) {
    this.calls.push(`setInstallSecret:${secret}`)
    this.installSecret = secret === '' ? null : secret
  }
  resetInstallId() {
    this.calls.push('resetInstallId')
    this.installId = NEW_INSTALL
    this.installSecret = null
    return NEW_INSTALL
  }
  notificationsMode() {
    return this.mode ?? 'torq'
  }
  reportEvent(json: string) {
    this.events.push(json)
  }
  private add(kind: 'token' | 'received' | 'opened', callback: (json: string) => void) {
    const hub = this.hubs[kind]
    hub.listeners.add(callback)
    const waiting = hub.queue.splice(0)
    for (const json of waiting) callback(json)
    return () => {
      hub.listeners.delete(callback)
    }
  }
  addOnPushTokenListener(callback: (json: string) => void) {
    return this.add('token', callback)
  }
  addOnPushReceivedListener(callback: (json: string) => void) {
    return this.add('received', callback)
  }
  addOnPushOpenedListener(callback: (json: string) => void) {
    return this.add('opened', callback)
  }
  emit(kind: 'token' | 'received' | 'opened', json: string) {
    const hub = this.hubs[kind]
    if (hub.listeners.size === 0) hub.queue.push(json)
    for (const listener of [...hub.listeners]) listener(json)
  }
  listenerCount() {
    return Object.values(this.hubs).reduce((n, hub) => n + hub.listeners.size, 0)
  }
}

interface Recorded {
  method: string
  url: string
  path: string
  headers: Record<string, string>
  body: any
  signal?: AbortSignal
}

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> }

/** A server that answers each route from a list of replies (the last one repeats). */
class FakeServer {
  requests: Recorded[] = []
  private replies = new Map<string, Reply[]>()
  private gates = new Map<string, Promise<void>>()
  reply(route: string, ...replies: Reply[]) {
    this.replies.set(route, replies)
  }
  /** Requests for `route` are recorded but not answered until the returned function runs. */
  hold(route: string): () => void {
    let release!: () => void
    this.gates.set(
      route,
      new Promise<void>((resolve) => {
        release = resolve
      }),
    )
    return () => {
      this.gates.delete(route)
      release()
    }
  }
  count(route: string) {
    return this.requests.filter((r) => `${r.method} ${r.path}` === route).length
  }
  fetch: NotificationsDeps['fetch'] = async (url, init) => {
    const parsed = new URL(url)
    const path = parsed.pathname
    this.requests.push({
      method: init.method,
      url,
      path,
      headers: init.headers,
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      signal: init.signal,
    })
    const gate = this.gates.get(`${init.method} ${path}`)
    if (gate) await gate
    const list = this.replies.get(`${init.method} ${path}`)
    const next = list && list.length > 1 ? list.shift() : list?.[0]
    const status = next?.status ?? (init.method === 'POST' && path.endsWith('/identify') ? 204 : 200)
    const headers = next?.headers ?? {}
    return {
      ok: status < 400,
      status,
      headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
      text: async () => (next?.body === undefined ? '' : JSON.stringify(next.body)),
    }
  }
}

/** Timers the test moves by hand. */
class FakeTimers {
  now = 0
  private next = 1
  private pending = new Map<number, { at: number; callback: () => void }>()
  set = (callback: () => void, ms: number) => {
    const id = this.next++
    this.pending.set(id, { at: this.now + ms, callback })
    return id
  }
  clear = (handle: unknown) => {
    this.pending.delete(handle as number)
  }
  async advance(ms: number) {
    const end = this.now + ms
    for (;;) {
      const due = [...this.pending.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      this.pending.delete(due[0])
      this.now = Math.max(this.now, due[1].at)
      due[1].callback()
      await flush()
    }
    this.now = end
    await flush()
  }
  get size() {
    return this.pending.size
  }
}

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

class FakeSocket implements TorqSocket {
  onopen: (() => void) | null = null
  onmessage: ((data: string) => void) | null = null
  onclose: (() => void) | null = null
  closed = false
  constructor(readonly url: string) {}
  close() {
    this.closed = true
  }
  open() {
    this.onopen?.()
  }
  send(frame: unknown) {
    this.onmessage?.(JSON.stringify(frame))
  }
}

const item = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  workflow: 'order-shipped',
  title: `Order ${id}`,
  body: null,
  url: null,
  data: null,
  seenAt: null,
  readAt: null,
  archivedAt: null,
  interactedAt: null,
  createdAt: '2026-12-18T10:00:00.000Z',
  ...over,
})

function setup(
  options: {
    native?: FakeNative
    server?: FakeServer
    sockets?: boolean
    mode?: 'torq' | 'external'
    openUrl?: (url: string) => void
    locale?: string
    checkModeAtStart?: boolean
    afterFirstRunWindow?: () => Promise<void>
  } = {},
) {
  const native = options.native ?? new FakeNative()
  const server = options.server ?? new FakeServer()
  const timers = new FakeTimers()
  const sockets: FakeSocket[] = []
  const createSocket: CreateSocket = (url) => {
    const socket = new FakeSocket(url)
    sockets.push(socket)
    return socket
  }
  const opened: string[] = []
  const notifications = createTorqNotifications({
    native,
    sdkVersion: '0.6.0',
    framework: 'nitro-ui',
    mode: options.mode,
    fetch: server.fetch,
    createSocket: options.sockets === false ? undefined : createSocket,
    openUrl: options.openUrl ?? ((url) => opened.push(url)),
    now: () => Date.parse('2026-12-18T12:00:00.000Z'),
    setTimer: timers.set,
    clearTimer: timers.clear,
    locale: () => options.locale ?? 'en-GB',
    checkModeAtStart: options.checkModeAtStart,
    afterFirstRunWindow: options.afterFirstRunWindow,
    timezone: () => 'Europe/London',
    openGraceMs: 100,
  })
  server.reply('POST /v1/notify/installs', { body: { installSecret: 'secret-1' } })
  return { native, server, timers, sockets, notifications, opened }
}

const subscribe = (store: { subscribe(l: () => void): () => void }) => store.subscribe(() => {})

describe('registration', () => {
  test('the first registration sends no secret, keeps the answer, and every later call sends it', async () => {
    const { native, server, notifications } = setup()
    server.reply('GET /v1/notify/preferences', { body: { preferences: { marketing: false } } })
    await notifications.preferences()
    const [register, prefs] = server.requests
    expect(register!.path).toBe('/v1/notify/installs')
    expect(register!.headers['x-torq-install-secret']).toBeUndefined()
    expect(register!.body).toMatchObject({
      appId: 'shop',
      installId: INSTALL,
      platform: 'ios',
      framework: 'nitro-ui',
      sdkVersion: '0.6.0',
      provider: 'apns',
      permission: 'granted',
      locale: 'en-GB',
      timezone: 'Europe/London',
      channel: 'production',
      binaryVersion: '2.4.0/45',
    })
    expect(register!.url).toBe('https://torq.example.com/v1/notify/installs')
    expect(native.calls).toContain('setInstallSecret:secret-1')
    expect(prefs!.headers['x-torq-install-secret']).toBe('secret-1')
    expect(prefs!.url).toContain('appId=shop')
    expect(prefs!.url).toContain(`installId=${INSTALL}`)
  })

  test('the secret is read from state and sent', async () => {
    const native = new FakeNative()
    native.installSecret = 'kept-secret'
    const { server, notifications } = setup({ native })
    server.reply('POST /v1/notify/installs', { body: {} })
    await notifications.setPreferences({ marketing: false })
    expect(server.requests[0]!.headers['x-torq-install-secret']).toBe('kept-secret')
    expect(native.calls).not.toContain('setInstallSecret:secret-1')
  })

  test('an unchanged registration is not sent twice, a changed one is', async () => {
    const { native, server, notifications } = setup()
    server.reply('GET /v1/notify/preferences', { body: { preferences: {} } })
    await notifications.preferences()
    await notifications.preferences()
    expect(server.count('POST /v1/notify/installs')).toBe(1)
    native.permissionName = 'denied'
    await notifications.preferences()
    expect(server.count('POST /v1/notify/installs')).toBe(2)
    expect(server.requests.filter((r) => r.path === '/v1/notify/installs')[1]!.body.permission).toBe('denied')
  })

  test('a token from native is sent with its kind, and an APNs development token is sent as sandbox', async () => {
    const { native, server, notifications } = setup()
    native.pushOptIn = true
    native.tokenJson = JSON.stringify({
      provider: 'apns',
      kind: 'token',
      token: 'ab01',
      apnsEnvironment: 'development',
    })
    notifications.start()
    await flush()
    const body = server.requests.find((r) => r.path === '/v1/notify/installs')!.body
    expect(body).toMatchObject({ deviceToken: 'ab01', tokenKind: 'token', apnsEnvironment: 'sandbox' })
  })

  test('on a first run the registration at start waits for the health window, then goes out', async () => {
    let end: () => void = () => {}
    const window = new Promise<void>((resolve) => (end = resolve))
    const { native, server, notifications } = setup({ afterFirstRunWindow: () => window })
    native.pushOptIn = true
    notifications.start()
    await flush()
    expect(server.requests.filter((r) => r.path === '/v1/notify/installs')).toHaveLength(0)
    end()
    await flush()
    expect(server.requests.filter((r) => r.path === '/v1/notify/installs')).toHaveLength(1)
  })

  test('a token that arrives inside the window is registered after it', async () => {
    let end: () => void = () => {}
    const window = new Promise<void>((resolve) => (end = resolve))
    const { native, server, notifications } = setup({ afterFirstRunWindow: () => window })
    notifications.start()
    native.emit(
      'token',
      JSON.stringify({ provider: 'apns', kind: 'token', token: 'aa', apnsEnvironment: 'production' }),
    )
    await flush()
    expect(server.requests).toHaveLength(0)
    end()
    await flush()
    expect(server.requests.map((r) => r.path)).toEqual(['/v1/notify/installs'])
  })

  test('a call the app makes registers at once, inside the window', async () => {
    const { server, notifications } = setup({ afterFirstRunWindow: () => new Promise<void>(() => {}) })
    await notifications.requestPermission()
    expect(server.requests.some((r) => r.path === '/v1/notify/installs')).toBe(true)
  })

  test('a registration that waits for the window is dropped by dispose, and a restart registers once', async () => {
    let end: () => void = () => {}
    const window = new Promise<void>((resolve) => (end = resolve))
    const { native, server, notifications } = setup({ afterFirstRunWindow: () => window })
    // No install secret in the answer, so a second identical registration would not be skipped as already sent.
    server.reply('POST /v1/notify/installs', { body: {} })
    native.pushOptIn = true
    notifications.start()
    await flush()
    notifications.dispose()
    notifications.start()
    await flush()
    end()
    await flush()
    expect(server.requests.filter((r) => r.path === '/v1/notify/installs')).toHaveLength(1)
  })

  test('a tap that waited for the window, then lost its listeners, reports nothing', async () => {
    let end: () => void = () => {}
    const window = new Promise<void>((resolve) => (end = resolve))
    const { native, server, notifications } = setup({ afterFirstRunWindow: () => window })
    notifications.start()
    native.emit(
      'opened',
      JSON.stringify({ messageId: 'm1', title: 'Hi', body: null, url: null, data: {}, silent: false }),
    )
    await flush()
    notifications.dispose()
    end()
    await flush()
    expect(server.requests).toHaveLength(0)
  })

  test('on Android a Firebase Installation ID is sent as kind fid and there is no APNs environment', async () => {
    const native = new FakeNative()
    native.platform = 'android'
    native.pushOptIn = true
    native.tokenJson = JSON.stringify({ provider: 'fcm', kind: 'fid', token: 'fid-1' })
    const { server, notifications } = setup({ native })
    notifications.start()
    await flush()
    const body = server.requests.find((r) => r.path === '/v1/notify/installs')!.body
    expect(body).toMatchObject({ provider: 'fcm', deviceToken: 'fid-1', tokenKind: 'fid' })
    expect(body.apnsEnvironment).toBeUndefined()
  })

  test('a token that changes after start is registered again', async () => {
    const { native, server, notifications } = setup()
    notifications.start()
    native.emit(
      'token',
      JSON.stringify({ provider: 'apns', kind: 'token', token: 'aa', apnsEnvironment: 'production' }),
    )
    await flush()
    native.emit(
      'token',
      JSON.stringify({ provider: 'apns', kind: 'token', token: 'bb', apnsEnvironment: 'production' }),
    )
    await flush()
    const tokens = server.requests.filter((r) => r.path === '/v1/notify/installs').map((r) => r.body.deviceToken)
    expect(tokens).toEqual(['aa', 'bb'])
  })

  test('a refused secret makes a new install id, registers again and retries the call', async () => {
    const native = new FakeNative()
    native.installSecret = 'stale'
    const { server, notifications } = setup({ native })
    server.reply('POST /v1/notify/installs', { body: {} })
    server.reply(
      'POST /v1/notify/inbox/status',
      { status: 401, body: { error: 'install_secret', message: 'the install secret is missing or wrong' } },
      { body: { unread: 0 } },
    )
    const store = notifications.inbox('all')
    await store.change(['a'], 'read')
    expect(native.calls).toContain('resetInstallId')
    const registrations = server.requests.filter((r) => r.path === '/v1/notify/installs')
    expect(registrations.map((r) => r.body.installId)).toEqual([INSTALL, NEW_INSTALL])
    const statuses = server.requests.filter((r) => r.path === '/v1/notify/inbox/status')
    expect(statuses.map((r) => r.body.installId)).toEqual([INSTALL, NEW_INSTALL])
  })

  test('registering with a lost secret recovers once, then gives up on a second refusal', async () => {
    const native = new FakeNative()
    native.installSecret = 'stale'
    const { server, notifications } = setup({ native })
    server.reply('POST /v1/notify/installs', { status: 401, body: { error: 'install_secret', message: 'no' } })
    await expect(notifications.preferences()).rejects.toMatchObject({ code: 'install_secret' })
    expect(native.calls.filter((c) => c === 'resetInstallId')).toHaveLength(1)
    expect(server.count('POST /v1/notify/installs')).toBe(2)
  })

  test('no Torq store (a Debug build) makes the calls fail with a clear error and starts nothing', async () => {
    const { native, notifications } = setup()
    native.getState = () => '{}'
    notifications.start()
    expect(native.listenerCount()).toBe(0)
    await expect(notifications.preferences()).rejects.toBeInstanceOf(TorqNotificationsError)
  })
})

describe('permission', () => {
  test('requestPermission asks native, answers its word, and registers with it', async () => {
    const { native, server, notifications } = setup()
    native.permissionName = 'undetermined'
    expect(notifications.permission()).toBe('undetermined')
    expect(await notifications.requestPermission({ provisional: true })).toBe('provisional')
    await flush()
    expect(native.calls).toContain('requestPermission:true')
    expect(server.requests.find((r) => r.path === '/v1/notify/installs')!.body.permission).toBe('provisional')
    expect(notifications.permissionStore.get()).toBe('provisional')
  })

  test('an unknown permission word reads as undetermined', () => {
    const { native, notifications } = setup()
    native.permissionName = 'something-new'
    expect(notifications.permission()).toBe('undetermined')
  })
})

describe('identity', () => {
  test('identify sends the user token as a bearer, and the secret', async () => {
    const { server, notifications } = setup()
    await notifications.identify('u1', { getUserToken: async () => 'jwt-1' })
    const call = server.requests.find((r) => r.path === '/v1/notify/identify')!
    expect(call.method).toBe('POST')
    expect(call.headers.authorization).toBe('Bearer jwt-1')
    expect(call.headers['x-torq-install-secret']).toBe('secret-1')
    expect(call.body).toEqual({ appId: 'shop', installId: INSTALL })
  })

  test('a 401 user_token_expired calls getUserToken once more and retries', async () => {
    const { server, notifications } = setup()
    server.reply(
      'POST /v1/notify/identify',
      { status: 401, body: { error: 'user_token_expired', message: 'expired' } },
      { status: 204 },
    )
    const tokens = ['old', 'new']
    let calls = 0
    await notifications.identify('u1', { getUserToken: async () => tokens[calls++] ?? 'extra' })
    expect(calls).toBe(2)
    const sent = server.requests.filter((r) => r.path === '/v1/notify/identify').map((r) => r.headers.authorization)
    expect(sent).toEqual(['Bearer old', 'Bearer new'])
  })

  test('an expired token on a later call refreshes once and retries it', async () => {
    const { server, notifications } = setup()
    await notifications.identify('u1', {
      getUserToken: (() => {
        let n = 0
        return async () => `t${++n}`
      })(),
    })
    server.reply(
      'GET /v1/notify/preferences',
      { status: 401, body: { error: 'user_token_expired', message: 'expired' } },
      { body: { preferences: { a: 1 } } },
    )
    expect(await notifications.preferences()).toEqual({ a: 1 })
    const sent = server.requests.filter((r) => r.path === '/v1/notify/preferences').map((r) => r.headers.authorization)
    expect(sent).toEqual(['Bearer t1', 'Bearer t2'])
  })

  test('a second expiry in a row is an error, not a loop', async () => {
    const { server, notifications } = setup()
    server.reply('POST /v1/notify/identify', { status: 401, body: { error: 'user_token_expired', message: 'expired' } })
    await expect(notifications.identify('u1', { getUserToken: async () => 't' })).rejects.toMatchObject({
      code: 'user_token_expired',
    })
    expect(server.count('POST /v1/notify/identify')).toBe(2)
  })

  test('signOut unbinds the install and later calls carry no user token', async () => {
    const { server, notifications } = setup()
    await notifications.identify('u1', { getUserToken: async () => 'jwt' })
    await notifications.signOut()
    const unbind = server.requests.find((r) => r.method === 'DELETE')!
    expect(unbind.path).toBe('/v1/notify/identify')
    expect(unbind.headers['x-torq-install-secret']).toBe('secret-1')
    server.reply('GET /v1/notify/preferences', { body: { preferences: {} } })
    await notifications.preferences()
    expect(server.requests.at(-1)!.headers.authorization).toBeUndefined()
  })
})

describe('pushes and taps', () => {
  const message = (id: string, over: Record<string, unknown> = {}) =>
    JSON.stringify({
      messageId: id,
      title: 'Hi',
      body: null,
      url: 'shop://orders/9',
      data: { a: 'b' },
      silent: false,
      ...over,
    })

  test('a repeated message id is handled once', () => {
    const { native, notifications } = setup()
    const seen: string[] = []
    notifications.onMessage((m) => seen.push(m.messageId))
    native.emit('received', message('m1'))
    native.emit('received', message('m1'))
    native.emit('received', message('m2'))
    expect(seen).toEqual(['m1', 'm2'])
  })

  test('the message handler gets the whole message', () => {
    const { native, notifications } = setup()
    let got: unknown
    notifications.onMessage((m) => (got = m))
    native.emit('received', message('m1', { silent: true }))
    expect(got).toEqual({
      messageId: 'm1',
      title: 'Hi',
      body: null,
      url: 'shop://orders/9',
      data: { a: 'b' },
      silent: true,
    })
  })

  test('the JavaScript ring forgets the 201st oldest and drops repeats, as the shared vectors say', () => {
    for (const item of vectors.ring) {
      const ring = new MessageRing()
      expect(
        item.adds.map((id: string) => ring.add(id)),
        item.name,
      ).toEqual(item.expected)
    }
  })

  test('a tap tells the server and opens the link when the app has no handler', async () => {
    const { native, server, timers, notifications, opened } = setup()
    notifications.start()
    native.emit('opened', message('m1'))
    await flush()
    const call = server.requests.find((r) => r.path === '/v1/notify/opened')!
    expect(call.body).toEqual({ appId: 'shop', installId: INSTALL, messageId: 'm1' })
    expect(call.headers['x-torq-install-secret']).toBe('secret-1')
    // The app has a moment to add its handler first.
    expect(opened).toEqual([])
    await timers.advance(100)
    expect(opened).toEqual(['shop://orders/9'])
  })

  test('a handler added within the moment gets a tap that arrived first, and the link is not opened', async () => {
    const { native, timers, notifications, opened } = setup()
    notifications.start()
    native.emit('opened', message('m1'))
    const got: string[] = []
    notifications.onOpen((m) => got.push(m.messageId))
    await timers.advance(1000)
    expect(got).toEqual(['m1'])
    expect(opened).toEqual([])
  })

  test('a tap with a handler goes to the handler only', async () => {
    const { native, notifications, opened } = setup()
    const got: string[] = []
    notifications.onOpen((m) => got.push(m.messageId))
    native.emit('opened', message('m3'))
    await flush()
    expect(got).toEqual(['m3'])
    expect(opened).toEqual([])
  })

  test('a failed tap report does not stop the tap from opening', async () => {
    const { native, server, timers, notifications, opened } = setup()
    server.reply('POST /v1/notify/opened', { status: 404, body: { error: 'message', message: 'no such message' } })
    notifications.start()
    native.emit('opened', message('m1'))
    await timers.advance(200)
    expect(opened).toEqual(['shop://orders/9'])
  })

  test('listeners are dropped when the runtime reloads, and a tap that arrives meanwhile reaches the next one', async () => {
    const { native, notifications } = setup()
    notifications.onMessage(() => {})
    notifications.start()
    expect(native.listenerCount()).toBe(3)
    notifications.dispose()
    expect(native.listenerCount()).toBe(0)
    native.emit('opened', message('m9'))
    // The new runtime: a new core adds its listener and hears the tap that waited.
    const next = createTorqNotifications({
      native,
      sdkVersion: '0.6.0',
      framework: 'nitro-ui',
      fetch: new FakeServer().fetch,
      openUrl: () => {},
      openGraceMs: 0,
    })
    const got: string[] = []
    next.onOpen((m) => got.push(m.messageId))
    expect(got).toEqual(['m9'])
  })

  test('onMessage listens to native only once a handler exists', () => {
    const { native, notifications } = setup()
    notifications.start()
    expect(native.listenerCount()).toBe(2)
    notifications.onMessage(() => {})
    expect(native.listenerCount()).toBe(3)
  })
})

describe('external mode', () => {
  test('a token from expo-notifications is registered and nothing native is listened to', async () => {
    const { native, server, notifications } = setup({ mode: 'external' })
    notifications.start()
    expect(native.listenerCount()).toBe(0)
    await notifications.setDeviceToken({ type: 'ios', data: 'deadbeef' })
    const body = server.requests.find((r) => r.path === '/v1/notify/installs')!.body
    expect(body).toMatchObject({
      provider: 'apns',
      deviceToken: 'deadbeef',
      tokenKind: 'token',
      apnsEnvironment: 'production',
    })
  })

  test('an FCM token on iOS is refused', async () => {
    const { notifications } = setup({ mode: 'external' })
    await expect(notifications.setDeviceToken({ type: 'fcm', data: 'x' })).rejects.toMatchObject({ code: 'invalid' })
  })

  test('on Android a token, or an FID with its kind, is registered', async () => {
    const native = new FakeNative()
    native.platform = 'android'
    const { server, notifications } = setup({ native, mode: 'external' })
    await notifications.setDeviceToken('fid-1', { kind: 'fid' })
    expect(server.requests.find((r) => r.path === '/v1/notify/installs')!.body).toMatchObject({
      provider: 'fcm',
      deviceToken: 'fid-1',
      tokenKind: 'fid',
    })
  })

  test('the native-only calls refuse in external mode', async () => {
    const { notifications } = setup({ mode: 'external' })
    await expect(notifications.registerForPush()).rejects.toMatchObject({ code: 'invalid' })
    await expect(notifications.requestPermission()).rejects.toMatchObject({ code: 'invalid' })
  })

  test('a tap is read from an expo-notifications response, and from a React Native Firebase message', async () => {
    const iosExpo = {
      notification: {
        request: {
          trigger: { type: 'push', payload: { aps: {}, torq: { m: 'm1', u: 'shop://a' } } },
          content: { data: { body: 'x' } },
        },
      },
    }
    const androidShown = {
      notification: { request: { trigger: { type: 'push' }, content: { data: { torq_m: 'm2', torq_u: 'shop://b' } } } },
    }
    const androidRemote = {
      notification: { request: { trigger: { remoteMessage: { data: { torq_m: 'm3' } } }, content: { data: {} } } },
    }
    const rnfbAndroid = { messageId: 'x', data: { torq_m: 'm4', torq_u: 'shop://d' } }
    const rnfbIos = { data: { torq: { m: 'm5', u: 'shop://e' } } }
    expect(messageFromExternal(iosExpo)).toMatchObject({ messageId: 'm1', url: 'shop://a' })
    expect(messageFromExternal(androidShown)).toMatchObject({ messageId: 'm2', url: 'shop://b' })
    expect(messageFromExternal(androidRemote)).toMatchObject({ messageId: 'm3', url: null })
    expect(messageFromExternal(rnfbAndroid)).toMatchObject({ messageId: 'm4', url: 'shop://d' })
    expect(messageFromExternal(rnfbIos)).toMatchObject({ messageId: 'm5', url: 'shop://e' })
    expect(messageFromExternal({ data: { other: 1 } })).toBeNull()
    expect(messageFromExternal(null)).toBeNull()
  })

  test('opened() tells the server about a tap on a Torq push and ignores any other', async () => {
    const { server, timers, notifications } = setup({ mode: 'external' })
    await notifications.opened({ data: { torq_m: 'm7' } })
    // The registration that comes first waits for the token the app may still hand over.
    await timers.advance(EXTERNAL_TOKEN_WAIT_MS)
    expect(server.requests.find((r) => r.path === '/v1/notify/opened')!.body.messageId).toBe('m7')
    const before = server.requests.length
    await notifications.opened({ data: { other: '1' } })
    expect(server.requests.length).toBe(before)
  })

  test('a JavaScript mode that differs from the build reports push_conflict', () => {
    const native = new FakeNative()
    native.mode = 'external'
    const { notifications } = setup({ native, mode: 'torq' })
    notifications.onOpen(() => {})
    expect(native.events).toEqual(['{"event":"js_error","reason":"push_conflict"}'])
    const matching = new FakeNative()
    setup({ native: matching, mode: 'torq' }).notifications.onOpen(() => {})
    expect(matching.events).toEqual([])
  })
})

describe('the inbox', () => {
  const page = (items: unknown[], extra: Record<string, unknown> = {}) => ({
    body: { items, unread: items.length, unseen: items.length, next: null, ...extra },
  })

  test('with no socket available the inbox polls every 60 seconds', async () => {
    const { server, timers, notifications } = setup({ sockets: false })
    server.reply('GET /v1/notify/inbox', page([item('a')]))
    const store = notifications.inbox('unread')
    const remove = subscribe(store)
    await flush()
    expect(server.count('GET /v1/notify/inbox')).toBe(1)
    expect(store.getSnapshot().items.map((i) => i.id)).toEqual(['a'])
    expect(store.getSnapshot().loading).toBe(false)
    await timers.advance(POLL_MS - 1)
    expect(server.count('GET /v1/notify/inbox')).toBe(1)
    await timers.advance(1)
    expect(server.count('GET /v1/notify/inbox')).toBe(2)
    await timers.advance(POLL_MS)
    expect(server.count('GET /v1/notify/inbox')).toBe(3)
    expect(server.count('POST /v1/notify/inbox/ticket')).toBe(0)
    remove()
    await timers.advance(POLL_MS * 3)
    expect(server.count('GET /v1/notify/inbox')).toBe(3)
  })

  test('a 429 ticket answer switches to polling and asks again after Retry-After', async () => {
    const { server, timers, sockets, notifications } = setup()
    server.reply('GET /v1/notify/inbox', page([]))
    server.reply(
      'POST /v1/notify/inbox/ticket',
      { status: 429, headers: { 'retry-after': '30' }, body: { error: 'rate_limited', message: 'too many' } },
      { body: { ticket: 't-2', expiresAt: '2026-12-18T12:01:00.000Z' } },
    )
    subscribe(notifications.inbox('unread'))
    await flush()
    expect(server.count('POST /v1/notify/inbox/ticket')).toBe(1)
    expect(sockets).toHaveLength(0)
    // It polls while it waits.
    await timers.advance(POLL_MS)
    expect(server.count('GET /v1/notify/inbox')).toBeGreaterThanOrEqual(2)
    expect(server.count('POST /v1/notify/inbox/ticket')).toBe(2)
    expect(sockets).toHaveLength(1)
    expect(sockets[0]!.url).toBe('wss://torq.example.com/v1/notify/inbox/socket?ticket=t-2')
    // Once the socket opens the polling stops.
    sockets[0]!.open()
    await flush()
    const reads = server.count('GET /v1/notify/inbox')
    await timers.advance(POLL_MS * 2)
    expect(server.count('GET /v1/notify/inbox')).toBe(reads)
  })

  test('75 seconds with no frame closes the socket and gets a new ticket', async () => {
    const { server, timers, sockets, notifications } = setup()
    server.reply('GET /v1/notify/inbox', page([]))
    server.reply('POST /v1/notify/inbox/ticket', { body: { ticket: 't', expiresAt: 'x' } })
    subscribe(notifications.inbox('unread'))
    await flush()
    sockets[0]!.open()
    await timers.advance(SILENCE_MS - 1)
    expect(sockets[0]!.closed).toBe(false)
    // A ping keeps it alive.
    sockets[0]!.send({ type: 'ping' })
    await timers.advance(SILENCE_MS - 1)
    expect(sockets[0]!.closed).toBe(false)
    await timers.advance(1)
    expect(sockets[0]!.closed).toBe(true)
    await timers.advance(1000)
    expect(server.count('POST /v1/notify/inbox/ticket')).toBe(2)
    expect(sockets).toHaveLength(2)
  })

  test('a close asks for a new ticket with a growing backoff', async () => {
    const { server, timers, sockets, notifications } = setup()
    server.reply('GET /v1/notify/inbox', page([]))
    server.reply('POST /v1/notify/inbox/ticket', { body: { ticket: 't', expiresAt: 'x' } })
    subscribe(notifications.inbox('unread'))
    await flush()
    sockets[0]!.onclose?.()
    await timers.advance(999)
    expect(sockets).toHaveLength(1)
    await timers.advance(1)
    expect(sockets).toHaveLength(2)
    sockets[1]!.onclose?.()
    await timers.advance(1999)
    expect(sockets).toHaveLength(2)
    await timers.advance(1)
    expect(sockets).toHaveLength(3)
  })

  test('a message frame adds the item and counts it, and a status frame updates the unread count and the items', async () => {
    const { server, sockets, notifications } = setup()
    server.reply('GET /v1/notify/inbox', page([item('a')], { unread: 1, unseen: 1 }))
    server.reply('POST /v1/notify/inbox/ticket', { body: { ticket: 't', expiresAt: 'x' } })
    const store = notifications.inbox('unread')
    subscribe(store)
    await flush()
    sockets[0]!.open()
    await flush()
    sockets[0]!.send({ type: 'message', item: item('b') })
    expect(store.getSnapshot().items.map((i) => i.id)).toEqual(['b', 'a'])
    expect(store.getSnapshot().unread).toBe(2)
    sockets[0]!.send({ type: 'message', item: item('b') })
    expect(store.getSnapshot().items).toHaveLength(2)
    sockets[0]!.send({ type: 'status', ids: ['a'], set: 'read', unread: 1 })
    expect(store.getSnapshot().items.map((i) => i.id)).toEqual(['b'])
    expect(store.getSnapshot().unread).toBe(1)
    sockets[0]!.send({ type: 'status', ids: null, set: 'read', unread: 0 })
    expect(store.getSnapshot().items).toEqual([])
    expect(store.getSnapshot().unread).toBe(0)
  })

  test('markRead sends the change, drops the item from the unread list and keeps the all list consistent', async () => {
    const { server, notifications } = setup({ sockets: false })
    server.reply('GET /v1/notify/inbox', page([item('a'), item('b')]))
    server.reply('POST /v1/notify/inbox/status', { body: { unread: 1 } })
    const unread = notifications.inbox('unread')
    const all = notifications.inbox('all')
    subscribe(unread)
    subscribe(all)
    await flush()
    await unread.change(['a'], 'read')
    const sent = server.requests.find((r) => r.path === '/v1/notify/inbox/status')!
    expect(sent.body).toEqual({ appId: 'shop', installId: INSTALL, ids: ['a'], set: 'read' })
    expect(unread.getSnapshot().items.map((i) => i.id)).toEqual(['b'])
    expect(all.getSnapshot().items.find((i) => i.id === 'a')!.readAt).not.toBeNull()
    expect(all.getSnapshot().unread).toBe(1)
    await all.change('all', 'read')
    expect(server.requests.at(-1)!.body).toEqual({ appId: 'shop', installId: INSTALL, all: true, set: 'read' })
  })

  test('more() asks for the next page with the cursor and appends it', async () => {
    const { server, notifications } = setup({ sockets: false })
    server.reply(
      'GET /v1/notify/inbox',
      page([item('a')], { next: 'cursor-1', unread: 2 }),
      page([item('b')], { next: null, unread: 2 }),
    )
    const store = notifications.inbox('all')
    subscribe(store)
    await flush()
    expect(store.getSnapshot().hasMore).toBe(true)
    await store.more()
    expect(server.requests.at(-1)!.url).toContain('before=cursor-1')
    expect(store.getSnapshot().items.map((i) => i.id)).toEqual(['a', 'b'])
    expect(store.getSnapshot().hasMore).toBe(false)
    await store.more()
    expect(server.count('GET /v1/notify/inbox')).toBe(2)
  })

  test('open() marks the item interacted and opens its link, or hands it to the onOpen handler', async () => {
    const { server, notifications, opened } = setup({ sockets: false })
    server.reply('GET /v1/notify/inbox', page([]))
    server.reply('POST /v1/notify/inbox/status', { body: { unread: 0 } })
    const store = notifications.inbox('all')
    await store.open(item('a', { url: 'shop://orders/1' }) as any)
    expect(server.requests.find((r) => r.path === '/v1/notify/inbox/status')!.body.set).toBe('interacted')
    expect(opened).toEqual(['shop://orders/1'])
    const got: string[] = []
    notifications.onOpen((m) => got.push(m.url ?? ''))
    await store.open(item('b', { url: 'shop://orders/2' }) as any)
    expect(got).toEqual(['shop://orders/2'])
    expect(opened).toEqual(['shop://orders/1'])
  })

  test('identify and sign-out reset the lists and read again', async () => {
    const { server, notifications } = setup({ sockets: false })
    server.reply('GET /v1/notify/inbox', page([item('mine')]))
    const store = notifications.inbox('unread')
    subscribe(store)
    await flush()
    expect(store.getSnapshot().items.map((i) => i.id)).toEqual(['mine'])
    server.reply('GET /v1/notify/inbox', page([item('users')]))
    await notifications.identify('u1', { getUserToken: async () => 'jwt' })
    await flush()
    expect(store.getSnapshot().items.map((i) => i.id)).toEqual(['users'])
    expect(server.requests.filter((r) => r.path === '/v1/notify/inbox').at(-1)!.headers.authorization).toBe(
      'Bearer jwt',
    )
  })

  test('unmounting the last hook stops the connection', async () => {
    const { server, timers, sockets, notifications } = setup()
    server.reply('GET /v1/notify/inbox', page([]))
    server.reply('POST /v1/notify/inbox/ticket', { body: { ticket: 't', expiresAt: 'x' } })
    const remove = subscribe(notifications.inbox('unread'))
    await flush()
    sockets[0]!.open()
    remove()
    expect(sockets[0]!.closed).toBe(true)
    await timers.advance(SILENCE_MS * 2)
    expect(sockets).toHaveLength(1)
    expect(timers.size).toBe(0)
  })
})

describe('the hooks', () => {
  const internals = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE

  /** Runs a hook with stand-ins for React's own: it re-renders when the store it reads changes. */
  function renderHook<T>(hook: () => T) {
    const result: { current: T | undefined; renders: number } = { current: undefined, renders: 0 }
    const unsubscribes: Array<() => void> = []
    const effects: Array<() => void> = []
    const run = () => {
      const previous = internals.H
      internals.H = {
        useSyncExternalStore: (subscribe: (l: () => void) => () => void, get: () => unknown) => {
          if (unsubscribes.length === 0) unsubscribes.push(subscribe(run))
          return get()
        },
        useCallback: (fn: unknown) => fn,
        useEffect: (effect: () => void) => effects.push(effect),
      }
      try {
        result.current = hook()
        result.renders++
      } finally {
        internals.H = previous
      }
    }
    run()
    for (const effect of effects.splice(0)) effect()
    return { result, unmount: () => unsubscribes.forEach((u) => u()) }
  }

  test('useTorqInbox re-renders when a status frame arrives', async () => {
    const { server, sockets, notifications } = setup()
    server.reply('GET /v1/notify/inbox', { body: { items: [item('a'), item('b')], unread: 2, unseen: 2, next: null } })
    server.reply('POST /v1/notify/inbox/ticket', { body: { ticket: 't', expiresAt: 'x' } })
    const { useTorqInbox } = createNotificationHooks(() => notifications)
    const { result, unmount } = renderHook(() => useTorqInbox())
    expect(result.current!.loading).toBe(true)
    await flush()
    expect(result.current!.loading).toBe(false)
    expect(result.current!.items.map((i) => i.id)).toEqual(['a', 'b'])
    expect(result.current!.unread).toBe(2)
    sockets[0]!.open()
    await flush()
    const before = result.renders
    sockets[0]!.send({ type: 'status', ids: ['a'], set: 'read', unread: 1 })
    expect(result.renders).toBeGreaterThan(before)
    expect(result.current!.unread).toBe(1)
    expect(result.current!.items.map((i) => i.id)).toEqual(['b'])
    unmount()
  })

  test('useTorqPreferences reads the preferences and update() writes a patch', async () => {
    const { server, notifications } = setup()
    server.reply('GET /v1/notify/preferences', { body: { preferences: { marketing: true } } })
    server.reply('PUT /v1/notify/preferences', { body: { preferences: { marketing: false } } })
    const { useTorqPreferences } = createNotificationHooks(() => notifications)
    const { result } = renderHook(() => useTorqPreferences())
    expect(result.current!.loading).toBe(true)
    await flush()
    expect(result.current!.preferences).toEqual({ marketing: true })
    await result.current!.update({ marketing: false })
    expect(result.current!.preferences).toEqual({ marketing: false })
    expect(server.requests.find((r) => r.method === 'PUT')!.body).toEqual({
      appId: 'shop',
      installId: INSTALL,
      preferences: { marketing: false },
    })
  })

  test('useTorqNotificationPermission reads the permission and request() updates it', async () => {
    const { native, notifications } = setup()
    native.permissionName = 'undetermined'
    const { useTorqNotificationPermission } = createNotificationHooks(() => notifications)
    const { result } = renderHook(() => useTorqNotificationPermission())
    expect(result.current!.permission).toBe('undetermined')
    expect(await result.current!.request()).toBe('granted')
    expect(result.current!.permission).toBe('granted')
  })
})

describe('review fixes', () => {
  const page = (items: unknown[], extra: Record<string, unknown> = {}) => ({
    body: { items, unread: items.length, unseen: items.length, next: null, ...extra },
  })
  const ticket = { body: { ticket: 't', expiresAt: 'x' } }
  const jwt = { getUserToken: async () => 'jwt' }

  test('a reconnect while a ticket is in flight still ends with one open socket', async () => {
    const { server, sockets, notifications } = setup()
    server.reply('GET /v1/notify/inbox', page([]))
    server.reply('POST /v1/notify/inbox/ticket', ticket)
    const release = server.hold('POST /v1/notify/inbox/ticket')
    subscribe(notifications.inbox('unread'))
    await flush()
    expect(server.count('POST /v1/notify/inbox/ticket')).toBe(1)
    // The recipient changes while the first ticket is still being asked for.
    await notifications.signOut()
    await flush()
    release()
    await flush()
    expect(sockets).toHaveLength(1)
    expect(sockets[0]!.closed).toBe(false)
  })

  describe('registration never clears the token the server holds', () => {
    test('in Torq mode it waits for the answer of registerForPush', async () => {
      const { native, server, notifications } = setup()
      native.pushOptIn = true
      let answer!: (json: string) => void
      native.registerForPush = () => new Promise((resolve) => (answer = resolve))
      server.reply('GET /v1/notify/preferences', { body: { preferences: {} } })
      notifications.start()
      const read = notifications.preferences()
      await flush()
      expect(server.count('POST /v1/notify/installs')).toBe(0)
      answer(JSON.stringify({ provider: 'apns', kind: 'token', token: 'ab01', apnsEnvironment: 'production' }))
      await read
      const registrations = server.requests.filter((r) => r.path === '/v1/notify/installs')
      expect(registrations.map((r) => r.body.deviceToken)).toEqual(['ab01'])
    })

    test('in Torq mode a failed or empty answer registers without a token', async () => {
      const { native, server, notifications } = setup()
      native.pushOptIn = true
      native.registerForPush = async () => {
        throw new Error('no')
      }
      server.reply('GET /v1/notify/preferences', { body: { preferences: {} } })
      notifications.start()
      await notifications.preferences()
      expect(server.requests.find((r) => r.path === '/v1/notify/installs')!.body.deviceToken).toBeUndefined()
    })

    test('in external mode it waits for setDeviceToken', async () => {
      const { server, notifications } = setup({ mode: 'external' })
      server.reply('GET /v1/notify/preferences', { body: { preferences: {} } })
      const read = notifications.preferences()
      await flush()
      expect(server.count('POST /v1/notify/installs')).toBe(0)
      await notifications.setDeviceToken({ type: 'ios', data: 'deadbeef' })
      await read
      const registrations = server.requests.filter((r) => r.path === '/v1/notify/installs')
      expect(registrations.map((r) => r.body.deviceToken)).toEqual(['deadbeef'])
    })

    test('in external mode an app that never hands over a token registers without one after a few seconds', async () => {
      const { server, timers, notifications } = setup({ mode: 'external' })
      server.reply('GET /v1/notify/preferences', { body: { preferences: {} } })
      const read = notifications.preferences()
      await timers.advance(EXTERNAL_TOKEN_WAIT_MS - 1)
      expect(server.count('POST /v1/notify/installs')).toBe(0)
      await timers.advance(1)
      await read
      expect(server.requests.find((r) => r.path === '/v1/notify/installs')!.body.deviceToken).toBeUndefined()
    })
  })

  describe('a failed identity change leaves nothing of the previous user', () => {
    test('a failed sign-out still reads the inbox and the preferences again', async () => {
      const { server, notifications } = setup({ sockets: false })
      server.reply('GET /v1/notify/inbox', page([item('theirs')]))
      server.reply('GET /v1/notify/preferences', { body: { preferences: { marketing: true } } })
      server.reply('DELETE /v1/notify/identify', { status: 500, body: { error: 'down', message: 'down' } })
      const store = notifications.inbox('unread')
      subscribe(store)
      subscribe(notifications.preferencesStore)
      await notifications.preferencesStore.refresh()
      await flush()
      server.reply('GET /v1/notify/inbox', page([]))
      server.reply('GET /v1/notify/preferences', { body: { preferences: {} } })
      await expect(notifications.signOut()).rejects.toMatchObject({ code: 'down' })
      await flush()
      expect(store.getSnapshot().items).toEqual([])
      expect(notifications.preferencesStore.getSnapshot().preferences).toEqual({})
    })

    test('a failed identify does the same, and the sockets are opened again', async () => {
      const { server, sockets, notifications } = setup()
      server.reply('GET /v1/notify/inbox', page([]))
      server.reply('POST /v1/notify/inbox/ticket', ticket)
      server.reply('POST /v1/notify/identify', { status: 500, body: { error: 'down', message: 'down' } })
      subscribe(notifications.inbox('unread'))
      await flush()
      expect(sockets).toHaveLength(1)
      await expect(notifications.identify('u1', jwt)).rejects.toMatchObject({ code: 'down' })
      await flush()
      expect(sockets[0]!.closed).toBe(true)
      expect(sockets).toHaveLength(2)
    })
  })

  test('identify and then signOut without waiting ends signed out', async () => {
    const { server, notifications } = setup({ sockets: false })
    server.reply('GET /v1/notify/preferences', { body: { preferences: {} } })
    const identified = notifications.identify('u1', jwt)
    const signedOut = notifications.signOut()
    await Promise.all([identified, signedOut])
    expect(server.count('POST /v1/notify/identify')).toBe(0)
    expect(server.count('DELETE /v1/notify/identify')).toBe(1)
    await notifications.preferences()
    expect(server.requests.at(-1)!.headers.authorization).toBeUndefined()
  })

  test('signOut and then identify ends signed in', async () => {
    const { server, notifications } = setup({ sockets: false })
    server.reply('GET /v1/notify/preferences', { body: { preferences: {} } })
    const signedOut = notifications.signOut()
    const identified = notifications.identify('u1', jwt)
    await Promise.all([signedOut, identified])
    expect(server.count('DELETE /v1/notify/identify')).toBe(0)
    expect(server.count('POST /v1/notify/identify')).toBe(1)
    await notifications.preferences()
    expect(server.requests.at(-1)!.headers.authorization).toBe('Bearer jwt')
  })

  describe('the build mode is checked once the app uses notifications', () => {
    test('start alone reports nothing, and the first API call does, once', () => {
      const native = new FakeNative()
      native.mode = 'external'
      const { notifications } = setup({ native, mode: 'torq' })
      notifications.start()
      expect(native.events).toEqual([])
      notifications.onOpen(() => {})
      notifications.onMessage(() => {})
      expect(native.events).toEqual(['{"event":"js_error","reason":"push_conflict"}'])
    })

    test('an app that called configure is checked at start', () => {
      const native = new FakeNative()
      native.mode = 'external'
      const { notifications } = setup({ native, mode: 'torq', checkModeAtStart: true })
      notifications.start()
      expect(native.events).toEqual(['{"event":"js_error","reason":"push_conflict"}'])
    })

    test('an inbox hook counts as using notifications', async () => {
      const native = new FakeNative()
      native.mode = 'external'
      const { server, notifications } = setup({ native, mode: 'torq' })
      server.reply('GET /v1/notify/inbox', page([]))
      subscribe(notifications.inbox('unread'))
      expect(native.events).toHaveLength(1)
    })
  })

  describe('a lost install secret is recovered once', () => {
    test('two calls refused with the same install id make one new install id', async () => {
      const native = new FakeNative()
      native.installSecret = 'kept'
      const { server, notifications } = setup({ native, sockets: false })
      server.reply('POST /v1/notify/installs', { body: {} })
      const refused = { status: 401, body: { error: 'install_secret', message: 'no' } }
      server.reply('PUT /v1/notify/preferences', refused, refused, { body: { preferences: { a: 1 } } })
      const results = await Promise.all([
        notifications.setPreferences({ a: 1 }),
        notifications.setPreferences({ a: 1 }),
      ])
      expect(results).toEqual([{ a: 1 }, { a: 1 }])
      expect(native.calls.filter((call) => call === 'resetInstallId')).toHaveLength(1)
      const registered = server.requests.filter((r) => r.path === '/v1/notify/installs').map((r) => r.body.installId)
      expect(registered).toEqual([INSTALL, NEW_INSTALL])
    })
  })

  describe('a user token the server does not accept', () => {
    const refused = { status: 401, body: { error: 'user_token_invalid', message: 'send the user token' } }

    test('stops the connection and the polling until identify, and the inbox says it failed', async () => {
      const { server, timers, sockets, notifications } = setup()
      server.reply('GET /v1/notify/inbox', refused)
      server.reply('POST /v1/notify/inbox/ticket', refused)
      const store = notifications.inbox('unread')
      subscribe(store)
      await flush()
      expect(store.getSnapshot()).toMatchObject({ loading: false, error: 'user_token_invalid', items: [] })
      await timers.advance(POLL_MS * 5)
      expect(server.count('POST /v1/notify/inbox/ticket')).toBe(1)
      expect(server.count('GET /v1/notify/inbox')).toBe(1)
      expect(sockets).toHaveLength(0)
      server.reply('GET /v1/notify/inbox', page([item('mine')]))
      server.reply('POST /v1/notify/inbox/ticket', ticket)
      await notifications.identify('u1', jwt)
      await flush()
      expect(sockets).toHaveLength(1)
      expect(store.getSnapshot()).toMatchObject({ error: null, items: [expect.objectContaining({ id: 'mine' })] })
    })

    test('stops the polling of a runtime with no socket too', async () => {
      const { server, timers, notifications } = setup({ sockets: false })
      server.reply('GET /v1/notify/inbox', refused)
      const store = notifications.inbox('unread')
      subscribe(store)
      await flush()
      await timers.advance(POLL_MS * 5)
      expect(server.count('GET /v1/notify/inbox')).toBe(1)
      expect(store.getSnapshot().error).toBe('user_token_invalid')
    })

    test('a first read that fails with the network is an error, not an empty inbox', async () => {
      const { server, notifications } = setup({ sockets: false })
      server.reply('GET /v1/notify/inbox', { status: 500, body: { error: 'down', message: 'down' } })
      const store = notifications.inbox('all')
      subscribe(store)
      await flush()
      expect(store.getSnapshot()).toMatchObject({ loading: false, error: 'down' })
    })
  })

  test('an interaction counts as a read: the item leaves the unread list and the all list shows it read', async () => {
    const { server, notifications } = setup({ sockets: false })
    server.reply('GET /v1/notify/inbox', page([item('a'), item('b')]))
    server.reply('POST /v1/notify/inbox/status', { body: { unread: 1 } })
    const unread = notifications.inbox('unread')
    const all = notifications.inbox('all')
    subscribe(unread)
    subscribe(all)
    await flush()
    await unread.open(unread.getSnapshot().items[0]! as any)
    expect(unread.getSnapshot().items.map((i) => i.id)).toEqual(['b'])
    const a = all.getSnapshot().items.find((i) => i.id === 'a')!
    expect(a.readAt).not.toBeNull()
    expect(a.seenAt).not.toBeNull()
    expect(a.interactedAt).not.toBeNull()
    expect(all.getSnapshot().items.find((i) => i.id === 'b')!.interactedAt).toBeNull()
  })

  describe('a request that gets no answer', () => {
    test('fails with network after the timeout, aborts the fetch, and does not hold up the calls behind it', async () => {
      const { server, timers, notifications } = setup({ sockets: false })
      server.reply('GET /v1/notify/preferences', { body: { preferences: { ok: true } } })
      const release = server.hold('POST /v1/notify/installs')
      const failed = notifications.preferences().then(
        () => null,
        (error) => error,
      )
      await flush()
      const stuck = server.requests[0]!
      expect(stuck.signal?.aborted).toBe(false)
      await timers.advance(REQUEST_TIMEOUT_MS)
      expect(await failed).toMatchObject({ code: 'network' })
      expect(stuck.signal?.aborted).toBe(true)
      release()
      expect(await notifications.preferences()).toEqual({ ok: true })
    })

    test('a request that answers in time leaves no timer behind', async () => {
      const { server, timers, notifications } = setup({ sockets: false })
      server.reply('GET /v1/notify/preferences', { body: { preferences: {} } })
      await notifications.preferences()
      expect(timers.size).toBe(0)
    })
  })

  describe('the inbox connection after a runtime reload that did not happen', () => {
    test('start opens the connection that dispose closed', async () => {
      const { server, sockets, notifications } = setup()
      server.reply('GET /v1/notify/inbox', page([]))
      server.reply('POST /v1/notify/inbox/ticket', ticket)
      subscribe(notifications.inbox('unread'))
      await flush()
      sockets[0]!.open()
      notifications.dispose()
      expect(sockets[0]!.closed).toBe(true)
      notifications.start()
      await flush()
      expect(sockets).toHaveLength(2)
    })

    test('and polling starts again when the runtime has no socket', async () => {
      const { server, timers, notifications } = setup({ sockets: false })
      server.reply('GET /v1/notify/inbox', page([]))
      subscribe(notifications.inbox('unread'))
      await flush()
      notifications.dispose()
      const before = server.count('GET /v1/notify/inbox')
      await timers.advance(POLL_MS * 2)
      expect(server.count('GET /v1/notify/inbox')).toBe(before)
      notifications.start()
      await timers.advance(POLL_MS)
      expect(server.count('GET /v1/notify/inbox')).toBeGreaterThan(before)
    })
  })

  describe('edges', () => {
    test('a locale with Unicode extensions is sent without them, and never over 35 characters', async () => {
      const { server, notifications } = setup({ locale: 'en-US-u-ca-gregory-hc-h12-nu-latn', sockets: false })
      server.reply('GET /v1/notify/preferences', { body: { preferences: {} } })
      await notifications.preferences()
      expect(server.requests.find((r) => r.path === '/v1/notify/installs')!.body.locale).toBe('en-US')
      const long = setup({ locale: 'x'.repeat(60), sockets: false })
      long.server.reply('GET /v1/notify/preferences', { body: { preferences: {} } })
      await long.notifications.preferences()
      expect(long.server.requests.find((r) => r.path === '/v1/notify/installs')!.body.locale).toHaveLength(35)
    })

    test('marking an empty list sends nothing', async () => {
      const { server, notifications } = setup({ sockets: false })
      server.reply('GET /v1/notify/inbox', page([]))
      const store = notifications.inbox('all')
      await store.change([], 'read')
      expect(server.requests).toHaveLength(0)
    })
  })
})
