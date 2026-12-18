// Shared by the notification tests: a server with a secrets key, the helpers that sign user tokens, and the calls the
// devices and backends make. The certificate in `fixtures/` is self-signed and used only by these tests (the fake APNs
// and FCM servers serve it); the server trusts it as `ca`.
import { Database } from 'bun:sqlite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { generateKeyPair, signManifest } from 'torq-protocol'
import { start, type RunningServer, type ServerConfig } from '../../src/bun'
import { sha256Url, toBase64Url } from '../../src/encoding'
import type { EngineHooks } from '../../src/notifications/engine'
import type { SocketOptions } from '../../src/notifications/sockets'
import { ASSETS, MIGRATIONS, cleanup, tempDir } from '../helpers'
import { createFakeApns, type FakeApns } from './fake-apns'
import { createFakeFcm, type FakeFcm } from './fake-fcm'

export const ADMIN = 'admin-token-for-tests'
export const adminHeaders = { authorization: `Bearer ${ADMIN}` }
export const APP = 'shop'

export const FIXTURE_CERT = readFileSync(new URL('./fixtures/cert.pem', import.meta.url), 'utf8')
export const FIXTURE_KEY = readFileSync(new URL('./fixtures/key.pem', import.meta.url), 'utf8')

/** A valid `TORQ_SECRETS_KEY`: 32 random bytes in base64url. */
export const newSecretsKey = (): string => toBase64Url(crypto.getRandomValues(new Uint8Array(32)))

export interface Started {
  server: RunningServer
  config: ServerConfig
  logs: string[]
}

/** Starts a server over a new data folder, with notifications on unless `secretsKey` is overridden. */
export async function startNotify(overrides: Partial<ServerConfig> = {}): Promise<Started> {
  const logs: string[] = []
  const config: ServerConfig = {
    publicUrl: 'https://torq.test',
    adminToken: ADMIN,
    authSecret: 'auth-secret-for-tests',
    secretsKey: newSecretsKey(),
    dataDir: tempDir(),
    port: 0,
    trustProxy: false,
    dev: false,
    migrationsDir: MIGRATIONS,
    consoleDir: ASSETS,
    timer: false,
    log: (line) => logs.push(line),
    notify: {
      apnsOrigin: 'https://127.0.0.1:1',
      fcmOrigin: 'https://127.0.0.1:1',
      oauthUrl: 'https://127.0.0.1:1/token',
      ca: FIXTURE_CERT,
      fetch,
    },
    ...overrides,
  }
  const server = await start(config)
  cleanup(() => server.stop())
  return { server, config, logs }
}

/** Marks the app as known, as a first release or a project row would. */
export async function seedApp(server: RunningServer, appId: string = APP): Promise<void> {
  await server.env.DB.prepare('INSERT OR IGNORE INTO project_settings (app_id) VALUES (?)').bind(appId).run()
}

/** One row of the server's database, for the tests that look at what was stored. */
export function row<T = Record<string, unknown>>(
  server: RunningServer,
  sql: string,
  ...binds: string[]
): Promise<T | null> {
  return server.env.DB.prepare(sql)
    .bind(...binds)
    .first<T>()
}

/** Every row of a query. */
export async function rows<T = Record<string, unknown>>(
  server: RunningServer,
  sql: string,
  ...binds: string[]
): Promise<T[]> {
  return (
    await server.env.DB.prepare(sql)
      .bind(...binds)
      .all<T>()
  ).results
}

let nextHost = 1
/** A request through the whole server, from an address of its own so the per-IP limits do not meet. */
export function send(
  server: RunningServer,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: unknown; ip?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...init.headers }
  let body: string | undefined
  if (init.body !== undefined) {
    body = typeof init.body === 'string' ? init.body : JSON.stringify(init.body)
    headers['content-type'] ??= 'application/json'
  }
  const ip = init.ip ?? `10.1.${Math.floor(nextHost / 250)}.${(nextHost++ % 250) + 1}`
  return server.handle(new Request(`https://torq.test${path}`, { method: init.method ?? 'GET', headers, body }), ip)
}

export const newInstallId = (): string => crypto.randomUUID()

export function registration(installId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    appId: APP,
    installId,
    platform: 'ios',
    framework: 'nitro-ui',
    sdkVersion: '0.6.0',
    provider: 'apns',
    deviceToken: `token-${installId}`,
    apnsEnvironment: 'sandbox',
    permission: 'granted',
    locale: 'en-US',
    timezone: 'Europe/Berlin',
    channel: 'production',
    binaryVersion: '2.4.0/45',
    ...overrides,
  }
}

/** Registers an install and returns its secret. */
export async function register(
  server: RunningServer,
  installId: string,
  overrides: Record<string, unknown> = {},
  secret?: string,
): Promise<Response> {
  return send(server, '/v1/notify/installs', {
    method: 'POST',
    body: registration(installId, overrides),
    headers: secret === undefined ? {} : { 'x-torq-install-secret': secret },
  })
}

export async function registerFresh(
  server: RunningServer,
  overrides: Record<string, unknown> = {},
): Promise<{ installId: string; secret: string }> {
  const installId = newInstallId()
  const answer = (await (await register(server, installId, overrides)).json()) as { installSecret: string }
  return { installId, secret: answer.installSecret }
}

export function publicPem(spkiBase64: string): string {
  return `-----BEGIN PUBLIC KEY-----\n${(spkiBase64.match(/.{1,64}/g) ?? []).join('\n')}\n-----END PUBLIC KEY-----\n`
}

export interface UserKey {
  kid: string
  privatePem: string
  publicPem: string
}

/** Makes a user key pair and adds its public half to the app, as `torq notify keys add` does. */
export async function addUserKey(server: RunningServer, appId: string = APP): Promise<UserKey> {
  const pair = await generateKeyPair()
  const answer = await send(server, `/v1/notify/apps/${appId}/keys`, {
    method: 'POST',
    headers: adminHeaders,
    body: { publicKeyPem: publicPem(pair.publicSpkiBase64) },
  })
  if (answer.status !== 200) throw new Error(`adding a key answered ${answer.status}`)
  const { kid } = (await answer.json()) as { kid: string }
  return { kid, privatePem: pair.privatePem, publicPem: publicPem(pair.publicSpkiBase64) }
}

const text = (value: unknown) => toBase64Url(new TextEncoder().encode(JSON.stringify(value)))

/** A user token signed the way a team's backend signs it. `exp` and `iat` are Unix seconds. */
export async function userToken(
  key: Pick<UserKey, 'kid' | 'privatePem'>,
  claims: { sub?: string; aud?: string; iat?: number; exp?: number } = {},
  header: Record<string, unknown> = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  const head = text({ alg: 'ES256', kid: key.kid, ...header })
  const payload = text({ sub: 'user-1', aud: APP, iat: now, exp: now + 3600, ...claims })
  return `${head}.${payload}.${await signManifest(`${head}.${payload}`, key.privatePem)}`
}

/** The body of `PUT …/credentials/apns` with a real P-256 key, which is what an Apple `.p8` holds. */
export async function apnsBody(
  overrides: Record<string, unknown> = {},
): Promise<{ body: Record<string, unknown>; p8: string }> {
  const { privatePem } = await generateKeyPair()
  return {
    p8: privatePem,
    body: { keyP8: privatePem, keyId: 'ABC123DEFG', teamId: 'TEAM123456', topic: 'com.example.shop', ...overrides },
  }
}

function pem(label: string, der: ArrayBuffer): string {
  const base64 = btoa(String.fromCharCode(...new Uint8Array(der)))
  return `-----BEGIN ${label}-----\n${(base64.match(/.{1,64}/g) ?? []).join('\n')}\n-----END ${label}-----\n`
}

/** A service account object shaped like the file Firebase gives out, with a real RSA key. */
export async function serviceAccount(overrides: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )
  return {
    type: 'service_account',
    project_id: 'shop-1234',
    private_key_id: 'abcdef',
    private_key: pem('PRIVATE KEY', await crypto.subtle.exportKey('pkcs8', pair.privateKey)),
    client_email: 'push@shop-1234.iam.gserviceaccount.com',
    ...overrides,
  }
}

/** A call to a backend route with the admin token. */
export const backend = (
  server: RunningServer,
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Response> =>
  send(server, `/v1/notify/apps/${APP}${path}`, { ...init, headers: { ...adminHeaders, ...init.headers } })

/** Inserts a service token (a `notifier` when asked, which is stored as a viewer) and returns its bearer headers. */
export async function seedServiceToken(
  server: RunningServer,
  role: 'viewer' | 'releaser' | 'notifier',
): Promise<{ authorization: string }> {
  const token = `torq_svc_${toBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`
  const id = toBase64Url(crypto.getRandomValues(new Uint8Array(9)))
  const at = new Date().toISOString()
  await server.env.DB.prepare(
    `INSERT INTO tokens (id, hash, kind, role, label, created_by, created_at) VALUES (?, ?, 'svc', ?, 'test', 'someone', ?)`,
  )
    .bind(id, await sha256Url(token), role === 'notifier' ? 'viewer' : role, at)
    .run()
  if (role === 'notifier')
    await server.env.DB.prepare('INSERT INTO notifier_tokens (token_id) VALUES (?)').bind(id).run()
  return { authorization: `Bearer ${token}` }
}

/** A personal token of a member with this role. */
export async function seedPersonalToken(
  server: RunningServer,
  role: 'viewer' | 'releaser' | 'owner',
): Promise<{ authorization: string }> {
  const token = `torq_pat_${toBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`
  const id = toBase64Url(crypto.getRandomValues(new Uint8Array(9)))
  const userId = toBase64Url(crypto.getRandomValues(new Uint8Array(9)))
  const at = new Date().toISOString()
  await server.env.DB.batch([
    server.env.DB.prepare('INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)').bind(userId, 'Member', at),
    server.env.DB.prepare('INSERT INTO members (user_id, role, created_at) VALUES (?, ?, ?)').bind(userId, role, at),
    server.env.DB.prepare(
      `INSERT INTO tokens (id, hash, kind, user_id, label, created_by, created_at) VALUES (?, ?, 'pat', ?, 'test', ?, ?)`,
    ).bind(id, await sha256Url(token), userId, userId, at),
  ])
  return { authorization: `Bearer ${token}` }
}

/** A signed-in member's cookie header, as the console's sign-in leaves one. */
export async function seedSession(server: RunningServer, role: 'viewer' | 'releaser' | 'owner'): Promise<string> {
  const raw = toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
  const userId = toBase64Url(crypto.getRandomValues(new Uint8Array(9)))
  const at = new Date()
  await server.env.DB.batch([
    server.env.DB.prepare('INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)').bind(
      userId,
      'Member',
      at.toISOString(),
    ),
    server.env.DB.prepare('INSERT INTO members (user_id, role, created_at) VALUES (?, ?, ?)').bind(
      userId,
      role,
      at.toISOString(),
    ),
    server.env.DB.prepare(
      'INSERT INTO sessions (id_hash, user_id, expires_at, refreshed_at, reauth_at) VALUES (?, ?, ?, ?, ?)',
    ).bind(
      await sha256Url(raw),
      userId,
      new Date(at.getTime() + 86_400_000).toISOString(),
      at.toISOString(),
      at.toISOString(),
    ),
  ])
  return `__Host-torq_session=${raw}`
}

export interface Pushing extends Started {
  apns: FakeApns
  fcm: FakeFcm
  /** The engine, which is always there: the server has a secrets key. */
  engine: { slice(now?: Date): Promise<void> }
}

/**
 * The slice budget the tests give the engine unless they pass hooks of their own. The real one is 6 ms of wall-clock
 * time, so on a busy CI runner a few slices could leave work undone and a test that settles a fixed number of times saw
 * fewer messages than it made. Tests of the budget itself pass `sliceBudgetMs` and a fake `monotonic` clock.
 */
const TEST_SLICE_BUDGET_MS = 60_000

/** A server wired to a fake APNs and a fake FCM, for the tests that send. The engine runs only when a test calls `slice`. */
export async function startPush(
  options: {
    /** The engine's hooks. Without them the slice budget is `TEST_SLICE_BUDGET_MS`. */
    engine?: EngineHooks
    dataDir?: string
    secretsKey?: string
    timer?: boolean
    apns?: Parameters<typeof createFakeApns>[0]
    sockets?: SocketOptions
    /** What the server's guarded fetch is in the test: the webhook sender and the FCM sender use it. */
    fetch?: typeof fetch
  } = {},
): Promise<Pushing> {
  const apns = await createFakeApns(options.apns)
  const fcm = createFakeFcm()
  cleanup(() => apns.close())
  cleanup(() => fcm.close())
  const started = await startNotify({
    ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
    ...(options.secretsKey === undefined ? {} : { secretsKey: options.secretsKey }),
    ...(options.timer === undefined ? {} : { timer: options.timer }),
    notify: {
      apnsOrigin: apns.origin,
      fcmOrigin: fcm.origin,
      oauthUrl: fcm.oauthUrl,
      ca: FIXTURE_CERT,
      fetch: options.fetch ?? fetch,
      engine: options.engine ?? { sliceBudgetMs: TEST_SLICE_BUDGET_MS },
      sockets: options.sockets,
    },
  })
  await seedApp(started.server)
  const { engine } = started.server
  if (!engine) throw new Error('the server has no engine')
  return { ...started, apns, fcm, engine }
}

export async function uploadApns(server: RunningServer, overrides: Record<string, unknown> = {}): Promise<void> {
  const { body } = await apnsBody(overrides)
  const answer = await backend(server, '/credentials/apns', { method: 'PUT', body })
  if (answer.status !== 200) throw new Error(`the APNs upload answered ${answer.status}`)
}

export async function uploadFcm(server: RunningServer): Promise<void> {
  const answer = await backend(server, '/credentials/fcm', {
    method: 'PUT',
    body: { serviceAccount: await serviceAccount() },
  })
  if (answer.status !== 200) throw new Error(`the FCM upload answered ${answer.status}`)
}

/** Registers an install that can be pushed to, and returns its id. */
export async function pushableInstall(
  server: RunningServer,
  overrides: Record<string, unknown> = {},
): Promise<{ installId: string; secret: string; token: string }> {
  const installId = newInstallId()
  const token = `token-${installId}`
  const answer = (await (await register(server, installId, { deviceToken: token, ...overrides })).json()) as {
    installSecret: string
  }
  return { installId, secret: answer.installSecret, token }
}

/**
 * `POST …/test` for an install; returns the message id. The run it writes is due from the server's clock when it
 * answers, so a test takes the `now` it passes to a slice after this returns, never before.
 */
export async function testPush(
  server: RunningServer,
  installId: string,
  body: Record<string, unknown> = {},
): Promise<string> {
  const answer = await backend(server, '/test', { method: 'POST', body: { installId, ...body } })
  if (answer.status !== 200) throw new Error(`the test push answered ${answer.status}`)
  return ((await answer.json()) as { messageId: string }).messageId
}

export interface DeliveryRow {
  status: string
  reason: string | null
  provider_id: string | null
  attempts: number
  next_at: string | null
}

export const deliveryOf = (server: RunningServer, messageId: string, installId: string) =>
  row<DeliveryRow>(
    server,
    'SELECT status, reason, provider_id, attempts, next_at FROM notify_deliveries WHERE message_id = ? AND install_id = ?',
    messageId,
    installId,
  )

/** A slice that sends, then one that writes the answers. */
export async function sendAndSettle(engine: Pushing['engine'], now: Date = new Date()): Promise<void> {
  await engine.slice(now)
  await engine.slice(now)
}

/** A second connection to the server's database, for what a test writes or reads behind the routes' backs. */
export function rawDb(config: ServerConfig): Database {
  const db = new Database(join(config.dataDir, 'torq.db'))
  db.exec('PRAGMA busy_timeout = 5000')
  cleanup(() => db.close())
  return db
}

/** A workflow definition for `APP`. */
export const workflowOf = (steps: unknown[], overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  key: 'order-shipped',
  app: APP,
  steps,
  ...overrides,
})

/** `PUT …/workflows/:key`. */
export const putWorkflow = (server: RunningServer, definition: Record<string, unknown>): Promise<Response> =>
  backend(server, `/workflows/${definition.key as string}`, { method: 'PUT', body: { definition } })

/** Pushes a workflow and fails the test when the server refuses it. */
export async function pushWorkflow(server: RunningServer, definition: Record<string, unknown>): Promise<void> {
  const answer = await putWorkflow(server, definition)
  if (answer.status !== 200) throw new Error(`pushing the workflow answered ${answer.status}: ${await answer.text()}`)
}

/** `POST …/workflows/:key/trigger`. */
export const triggerWorkflow = (
  server: RunningServer,
  key: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<Response> => backend(server, `/workflows/${key}/trigger`, { method: 'POST', body, headers })

/** Triggers and returns the answer, failing the test on anything but 202. */
export async function trigger(
  server: RunningServer,
  key: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ triggerId: string; runs?: number; skipped?: { unknownUser: number; noInstall: number } }> {
  const answer = await triggerWorkflow(server, key, body, headers)
  if (answer.status !== 202) throw new Error(`the trigger answered ${answer.status}: ${await answer.text()}`)
  return (await answer.json()) as { triggerId: string }
}

/** Signs an install in as a user, with a token from a key the app has. */
export async function signIn(
  server: RunningServer,
  install: { installId: string; secret: string },
  userId: string,
  key: UserKey,
): Promise<void> {
  const answer = await send(server, '/v1/notify/identify', {
    method: 'POST',
    headers: {
      'x-torq-install-secret': install.secret,
      authorization: `Bearer ${await userToken(key, { sub: userId })}`,
    },
    body: { appId: APP, installId: install.installId },
  })
  if (answer.status !== 204) throw new Error(`identify answered ${answer.status}`)
}

/** The runs of an app, oldest first. */
export const runsOf = (server: RunningServer) =>
  rows<{
    id: string
    state: string
    step: number
    recipient: string
    installs: string | null
    wake_at: string | null
    log: string | null
  }>(server, 'SELECT id, state, step, recipient, installs, wake_at, log FROM notify_runs ORDER BY created_at, id')

/** The reasons a run logged, in order. */
export const logOf = (run: { log: string | null }): { step: number; outcome: string; reason?: string; at: string }[] =>
  JSON.parse(run.log ?? '[]') as { step: number; outcome: string; reason?: string; at: string }[]

/** One slice that moves runs and a second that settles the sends. */
export async function settle(engine: Pushing['engine'], now: Date = new Date(), times = 2): Promise<void> {
  for (let n = 0; n < times; n++) await engine.slice(now)
}

// ---- The inbox ---------------------------------------------------------------------------------------------------

export interface Device {
  installId: string
  secret: string
}

/** The headers a device call carries: the install secret, and the user token when the install is signed in. */
export const deviceHeaders = (install: Pick<Device, 'secret'>, token?: string): Record<string, string> => ({
  'x-torq-install-secret': install.secret,
  ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
})

export interface InboxAnswer {
  items: {
    id: string
    workflow: string | null
    title: string | null
    body: string | null
    seenAt: string | null
    readAt: string | null
    archivedAt: string | null
    interactedAt: string | null
    createdAt: string
  }[]
  unread: number
  unseen: number
  next: string | null
}

/** `GET /v1/notify/inbox`. */
export const readInbox = (server: RunningServer, device: Device, token?: string, query = ''): Promise<Response> =>
  send(server, `/v1/notify/inbox?appId=${APP}&installId=${device.installId}${query}`, {
    headers: deviceHeaders(device, token),
  })

/** The inbox's answer, failing the test on anything but 200. */
export async function inboxOf(server: RunningServer, device: Device, token?: string, query = ''): Promise<InboxAnswer> {
  const answer = await readInbox(server, device, token, query)
  if (answer.status !== 200) throw new Error(`the inbox answered ${answer.status}`)
  return (await answer.json()) as InboxAnswer
}

/** `POST /v1/notify/inbox/status`. */
export const changeInbox = (
  server: RunningServer,
  device: Device,
  body: Record<string, unknown>,
  token?: string,
): Promise<Response> =>
  send(server, '/v1/notify/inbox/status', {
    method: 'POST',
    headers: deviceHeaders(device, token),
    body: { appId: APP, installId: device.installId, ...body },
  })

/** `POST /v1/notify/inbox/ticket`. */
export const askTicket = (server: RunningServer, device: Device, token?: string): Promise<Response> =>
  send(server, '/v1/notify/inbox/ticket', {
    method: 'POST',
    headers: deviceHeaders(device, token),
    body: { appId: APP, installId: device.installId },
  })

/** A ticket, failing the test when the server refuses one. */
export async function ticketFor(server: RunningServer, device: Device, token?: string): Promise<string> {
  const answer = await askTicket(server, device, token)
  if (answer.status !== 200) throw new Error(`the ticket answered ${answer.status}`)
  return ((await answer.json()) as { ticket: string }).ticket
}

export const socketUrl = (server: RunningServer, ticket: string): string =>
  `ws://127.0.0.1:${server.port}/v1/notify/inbox/socket?ticket=${encodeURIComponent(ticket)}`

/** A WebSocket to the test server that keeps every frame it gets. */
export interface TestSocket {
  ws: WebSocket
  frames: Record<string, unknown>[]
  /** The first frame of this type not taken yet, or a failure after `ms`. */
  next(type: string, ms?: number): Promise<Record<string, unknown>>
  /** Resolves with the close code. */
  closed: Promise<number>
}

/** Opens a socket with a ticket; rejects when the server refuses the upgrade. */
export function openSocket(server: RunningServer, ticket: string): Promise<TestSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(socketUrl(server, ticket))
    const frames: Record<string, unknown>[] = []
    const waiting: (() => void)[] = []
    const closed = new Promise<number>((done) => ws.addEventListener('close', (event) => done(event.code)))
    ws.addEventListener('message', (event) => {
      frames.push(JSON.parse(String(event.data)) as Record<string, unknown>)
      for (const wake of waiting.splice(0)) wake()
    })
    ws.addEventListener('error', () => reject(new Error('the socket did not open')))
    ws.addEventListener('open', () => {
      cleanup(() => ws.close())
      resolve({
        ws,
        frames,
        closed,
        async next(type, ms = 2000) {
          const deadline = Date.now() + ms
          for (;;) {
            const found = frames.findIndex((frame) => frame.type === type)
            if (found >= 0) return frames.splice(found, 1)[0] as Record<string, unknown>
            const left = deadline - Date.now()
            if (left <= 0) throw new Error(`no ${type} frame within ${ms} ms`)
            await new Promise<void>((wake) => {
              waiting.push(wake)
              setTimeout(wake, left)
            })
          }
        },
      })
    })
  })
}

/** What the server answers to an upgrade request, with the headers a WebSocket client sends. */
export function rawUpgrade(server: RunningServer, ticket: string): Promise<Response> {
  return fetch(socketUrl(server, ticket).replace('ws://', 'http://'), {
    headers: {
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    },
  })
}

// ---- Webhooks ------------------------------------------------------------------------------------------------------

export const HOOK_HOST = 'https://hooks.example.com'

export interface HookCall {
  url: string
  headers: Record<string, string>
  body: string
  redirect: string | undefined
}

/** A fetch that answers for `HOOK_HOST` from a script and records the calls, and passes every other request on. */
export function fakeHooks(answer: (call: HookCall, n: number) => number | 'fail' = () => 200) {
  const calls: HookCall[] = []
  const hooked = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (!url.startsWith(HOOK_HOST)) return fetch(input, init)
    const call: HookCall = {
      url,
      headers: Object.fromEntries(new Headers(init?.headers as Record<string, string>).entries()),
      body: String(init?.body),
      redirect: init?.redirect,
    }
    calls.push(call)
    const result = answer(call, calls.length)
    if (result === 'fail') throw new TypeError('connection refused')
    return new Response(null, { status: result })
  }) as unknown as typeof fetch
  return { calls, fetch: hooked }
}

/** `POST …/webhooks`; returns the id and the secret. */
export async function addWebhook(
  server: RunningServer,
  events: string[],
  path = '/torq',
): Promise<{ id: string; secret: string }> {
  const answer = await backend(server, '/webhooks', { method: 'POST', body: { url: `${HOOK_HOST}${path}`, events } })
  if (answer.status !== 200) throw new Error(`adding a webhook answered ${answer.status}: ${await answer.text()}`)
  return (await answer.json()) as { id: string; secret: string }
}
