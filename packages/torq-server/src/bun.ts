// The Docker entry (dashboard.md, "Docker"): one Bun process that serves what the device Worker and the console Worker
// serve on Cloudflare, on one origin, over SQLite and a folder. The handlers are the Workers' own; this file only gives
// them the bindings they expect:
//
//   DB, BUNDLES        `adapters/d1-sqlite.ts` over `<data>/torq.db`, and `adapters/r2-disk.ts` over `<data>/objects`
//   ASSETS             the console's files, with the headers from its `_headers`
//   *_LIMIT            in-memory limits with the same numbers as `wrangler-config.ts`
//   cf-connecting-ip   set here, by the client IP rule
//
// It also runs the checks from a 15-minute timer (the Worker's cron), applies the migrations before it listens, and
// sends alerts through the webhook guard.
//
// Nothing here is imported by `device.ts`, `console.ts` or `index.ts`, so the Worker bundles don't grow.
import { Database } from 'bun:sqlite'
import type { LaunchRequest } from 'torq-protocol'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createGuardedFetch } from './adapters/guard'
import { clientIp, withClientIp } from './adapters/client-ip'
import { limitKey } from './rate-limit'
import { createD1 } from './adapters/d1-sqlite'
import { migrate, type MigrateResult } from './adapters/migrate'
import { createRateLimit } from './adapters/rate-limit-memory'
import { createR2 } from './adapters/r2-disk'
import { createStaticFiles } from './adapters/static-files'
import { runChecks } from './checks/run'
import consoleWorker, { SECURITY_HEADERS } from './console'
import deviceWorker from './device'
import type { ConsoleEnv, DeviceEnv } from './env'
import { createEngine, type Engine, type EngineHooks } from './notifications/engine'
import { movingResponse } from './moving'
import { handleNotify, createNotifyState, type NotifyOrigins, type NotifyState } from './notifications/routes'
import { SOCKET_PATH, type SocketData, type SocketOptions } from './notifications/sockets'
import { checkSecrets, createSecrets, parseSecretsKey } from './notifications/secrets'

/** The checks run every 15 minutes, on the quarter hour, as the Worker's cron does. */
export const CHECK_INTERVAL_MS = 15 * 60_000

/** The routes the device Worker serves. Everything else, `/v1/health` included, is the console's. */
const DEVICE_ROUTES = /^\/v1\/(launch|feedback|feedback\/replies|bundles\/[^/]+|admin\/.*)$/

/** The notification routes (notifications.md, section 9): the devices' and backends', and the console's own. */
const NOTIFY_ROUTES = /^\/v1\/(dash\/)?notify\//

/** Where the notification senders connect, as `ServerConfig.notify` leaves them out. */
const PRODUCTION_NOTIFY = {
  apnsOrigin: 'https://api.push.apple.com',
  apnsSandboxOrigin: 'https://api.sandbox.push.apple.com',
  fcmOrigin: 'https://fcm.googleapis.com',
  oauthUrl: 'https://oauth2.googleapis.com/token',
}

/**
 * `sensitiveHeaders` needs Bun 1.4.3: earlier releases also send a literal `nodejs.http2.sensitiveheaders` header. The
 * inbox's sockets need 1.4.4, which fixed `Bun.serve` WebSocket bugs (the close code on `stop(true)`, a leak on reload).
 */
const MIN_BUN_FOR_NOTIFICATIONS = [1, 4, 4] as const

function bunIsOldForNotifications(version: string): boolean {
  const parts = version.split('.').map((part) => Number.parseInt(part, 10) || 0)
  for (let i = 0; i < 3; i++) {
    const have = parts[i] ?? 0
    const need = MIN_BUN_FOR_NOTIFICATIONS[i] as number
    if (have !== need) return have < need
  }
  return false
}

/** Cloudflare's request body limit on the free plan. */
const MAX_BODY_BYTES = 100 * 1024 * 1024
/** How long a stop lets in-flight requests finish. Docker waits 10 seconds after SIGTERM before it kills the process. */
const STOP_GRACE_MS = 8000

export interface ServerConfig {
  /** The server's address as people type it, such as `https://torq.example.com`. The device routes see it as their origin; the console routes too, unless `consoleUrl` is set. */
  publicUrl: string
  /**
   * The origin of the console routes when it differs from `publicUrl`: a moved server keeps its console at the host
   * members already use, so passkeys (bound to that host) stay valid. `TORQ_CONSOLE_URL`; the same shape as `publicUrl`.
   */
  consoleUrl?: string
  /** `TORQ_MOVING=1`: moving mode (`moving.ts`). The handlers serve only health and bundles, and no check runs. */
  moving?: boolean
  adminToken: string
  authSecret: string
  /** Holds `torq.db`, `objects/` and `backups/`. */
  dataDir: string
  /** 0 picks a free port (the tests). */
  port: number
  /** The address to listen on. Missing means every interface, as in the image; `torq move` listens on `127.0.0.1` only. */
  hostname?: string
  trustProxy: boolean
  /** `TORQ_DEV=1`: with a `localhost` public URL the cookies drop `Secure` and `__Host-`, as on a local Worker. */
  dev: boolean
  resendKey?: string
  /** The server key slots from `.env` (protocol-v2.md): each the base64 of a PKCS #8 DER, and `A` or `B`. Empty counts as unset. */
  serverKeyA?: string
  serverKeyB?: string
  serverKeyCurrent?: string
  /**
   * `TORQ_SECRETS_KEY`: 32 bytes in base64url, which seals the notification credentials (notifications.md, N5).
   * Missing, or not 32 bytes, means notifications are off.
   */
  secretsKey?: string
  /** Where the notification senders connect. Production values by default; the tests point them at fakes. */
  notify?: {
    apnsOrigin?: string
    apnsSandboxOrigin?: string
    fcmOrigin?: string
    oauthUrl?: string
    ca?: string
    fetch?: typeof fetch
    /** Test-only seams of the engine: a crash before or after a commit, and a clock for the slice budget. */
    engine?: EngineHooks
    /** The inbox sockets' idle timeout (120 s) and ping interval (30 s), which the tests shorten, and their clock. */
    sockets?: SocketOptions
  }
  /** Launches per minute per IP; off when absent. */
  launchLimit?: number
  migrationsDir: string
  consoleDir: string
  /** False in the tests, which call `tick()` themselves, and with `TORQ_CHECKS=0`. */
  timer: boolean
  log: (line: string) => void
}

export class ConfigError extends Error {}

const first = (...folders: string[]) => folders.find((folder) => existsSync(folder))

/** Reads the settings from the environment. `bundleDir` is where `bun.js` is: `/app` in the image, `dist/` in a build. */
export function readConfig(env: Record<string, string | undefined>, bundleDir: string): ServerConfig {
  const problems: string[] = []
  const need = (name: string) => {
    const value = env[name]?.trim()
    if (!value) problems.push(`${name} is not set`)
    return value ?? ''
  }
  const adminToken = need('TORQ_ADMIN_TOKEN')
  const authSecret = need('TORQ_AUTH_SECRET')
  /** An origin such as `https://torq.example.com`, or a problem and an empty text. */
  const origin = (name: string, value: string): string => {
    if (!value) return ''
    try {
      const url = new URL(value)
      if (
        (url.protocol !== 'https:' && url.protocol !== 'http:') ||
        url.pathname !== '/' ||
        url.search ||
        url.hash ||
        url.username
      ) {
        throw new Error('not an origin')
      }
      return url.origin
    } catch {
      problems.push(`${name} must be an address such as https://torq.example.com, with no path`)
      return value
    }
  }
  const publicUrl = origin('TORQ_PUBLIC_URL', need('TORQ_PUBLIC_URL'))
  const consoleUrl = origin('TORQ_CONSOLE_URL', env.TORQ_CONSOLE_URL?.trim() ?? '') || undefined
  const count = (name: string, fallback: number | undefined) => {
    const text = env[name]?.trim()
    if (!text) return fallback
    const value = Number(text)
    if (!Number.isInteger(value) || value < 0 || value > 65535 * 1000) problems.push(`${name} must be a whole number`)
    return value
  }
  const port = count('PORT', 8787) as number
  const launchLimit = count('TORQ_LAUNCH_LIMIT', undefined)
  if (launchLimit !== undefined && launchLimit < 1) problems.push('TORQ_LAUNCH_LIMIT must be 1 or more')
  const migrationsDir = first(join(bundleDir, 'migrations'), resolve(bundleDir, '../migrations'))
  if (!migrationsDir) problems.push(`no migrations folder next to ${bundleDir}`)
  const consoleDir = first(join(bundleDir, 'console'), resolve(bundleDir, '../assets'))
  if (!consoleDir) problems.push(`no console folder next to ${bundleDir}`)
  if (problems.length > 0) throw new ConfigError(problems.join('\n'))
  return {
    publicUrl,
    consoleUrl,
    moving: env.TORQ_MOVING === '1',
    adminToken,
    authSecret,
    dataDir: env.TORQ_DATA?.trim() || '/data',
    port,
    trustProxy: env.TORQ_TRUST_PROXY === '1',
    dev: env.TORQ_DEV === '1',
    // The compose file's `.env` has the key empty until `torq console email` stores one.
    resendKey: env.RESEND_API_KEY?.trim() || undefined,
    serverKeyA: env.TORQ_SERVER_KEY_A?.trim() || undefined,
    serverKeyB: env.TORQ_SERVER_KEY_B?.trim() || undefined,
    serverKeyCurrent: env.TORQ_SERVER_KEY_CURRENT?.trim() || undefined,
    secretsKey: env.TORQ_SECRETS_KEY?.trim() || undefined,
    launchLimit,
    migrationsDir: migrationsDir as string,
    consoleDir: consoleDir as string,
    // `TORQ_CHECKS=0` starts a server that runs no check, such as a moved one until cut-over; any other value runs them.
    timer: env.TORQ_CHECKS?.trim() !== '0',
    log: (line) => console.log(line),
  }
}

export interface RunningServer {
  /** The public URL the handlers see for every request. */
  url: string
  port: number
  /** The bindings both handlers get. Tests read and write through them. */
  env: ConsoleEnv & DeviceEnv
  migrated: MigrateResult
  /** Handles one request as the HTTP server would, from the given socket address. */
  handle(request: Request, socketAddress?: string | null): Promise<Response>
  /** The notification engine; absent with notifications off. With `timer: false` it never runs on its own. */
  engine?: { slice(now?: Date): Promise<void> }
  /** One pass of the checks, as the timer runs it. Skipped when a pass is still running. */
  tick(now?: Date): Promise<void>
  /** Stops listening, lets in-flight requests and a running check pass finish (open ones are closed after `graceMs`), then closes the database. */
  stop(graceMs?: number): Promise<void>
}

export async function start(config: ServerConfig): Promise<RunningServer> {
  mkdirSync(config.dataDir, { recursive: true })
  const db = new Database(join(config.dataDir, 'torq.db'), { create: true, strict: false })
  // WAL lets reads go on while a write commits. `foreign_keys` is on in D1 and the migrations rely on it.
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000')
  let migrated: MigrateResult
  try {
    migrated = migrate(db, {
      migrations: config.migrationsDir,
      backups: join(config.dataDir, 'backups'),
      log: config.log,
    })
  } catch (error) {
    db.close()
    throw error
  }

  const files = await createStaticFiles({ root: config.consoleDir, fallbackHeaders: SECURITY_HEADERS })
  const guarded = createGuardedFetch({ log: config.log })
  const limit = (count: number) => createRateLimit(count, 60)
  const env = {
    DB: createD1(db),
    BUNDLES: createR2(join(config.dataDir, 'objects')),
    TORQ_ADMIN_TOKEN: config.adminToken,
    TORQ_AUTH_SECRET: config.authSecret,
    TORQ_TARGET: 'docker',
    TORQ_MOVING: config.moving ? '1' : undefined,
    // The same numbers as `wrangler-config.ts`: feedback 5 per install and 10 per IP, replies 30 per IP, launches with
    // error frames 20 per IP, sign-in 30.
    FEEDBACK_INSTALL_LIMIT: limit(5),
    FEEDBACK_IP_LIMIT: limit(10),
    REPLIES_LIMIT: limit(30),
    ERRORS_IP_LIMIT: limit(20),
    AUTH_LIMIT: limit(30),
    ASSETS: { fetch: (request: Request) => files.fetch(request) } as unknown as Fetcher,
    TORQ_DEV: config.dev ? '1' : undefined,
    RESEND_API_KEY: config.resendKey,
    TORQ_SERVER_KEY_A: config.serverKeyA,
    TORQ_SERVER_KEY_B: config.serverKeyB,
    TORQ_SERVER_KEY_CURRENT: config.serverKeyCurrent,
    ALERT_FETCH: guarded,
  } satisfies ConsoleEnv & DeviceEnv
  const launchLimit = config.launchLimit === undefined ? null : limit(config.launchLimit)

  // Notifications run only with a valid secrets key. Without one every notification route answers 503.
  let notify: NotifyState | null = null
  let engine: Engine | null = null
  const secretsKey = parseSecretsKey(config.secretsKey)
  if (secretsKey && bunIsOldForNotifications(Bun.version)) {
    config.log(
      `notifications are off: they need Bun ${MIN_BUN_FOR_NOTIFICATIONS.join('.')} or later, this is ${Bun.version}`,
    )
  } else if (secretsKey) {
    try {
      const secrets = await createSecrets(secretsKey)
      const { engine: hooks, sockets, ...overrides } = config.notify ?? {}
      const origins: NotifyOrigins = {
        ...PRODUCTION_NOTIFY,
        ...overrides,
        // A test that points `apnsOrigin` at its fake means the sandbox too.
        apnsSandboxOrigin: overrides.apnsSandboxOrigin ?? overrides.apnsOrigin ?? PRODUCTION_NOTIFY.apnsSandboxOrigin,
        fetch: overrides.fetch ?? guarded,
      }
      notify = createNotifyState({ db, secrets, origins, log: config.log, sockets })
      engine = createEngine({ db, state: notify, hooks, timer: config.timer, log: config.log })
      if ((await checkSecrets(db, secrets, new Date())) === 'mismatch') {
        // The key changed. Notifications stay on; credentials sealed under the old key must be uploaded again.
        config.log(
          'notifications: TORQ_SECRETS_KEY differs from the key that sealed the stored credentials; upload them again',
        )
      }
    } catch (error) {
      db.close()
      throw error
    }
  } else {
    config.log(
      config.secretsKey === undefined
        ? 'notifications are off: TORQ_SECRETS_KEY is not set'
        : 'notifications are off: TORQ_SECRETS_KEY must be 32 bytes in base64url',
    )
  }
  if (notify) {
    const launches = notify.launches
    Object.assign(env, {
      NOTIFY_ENABLED: true as const,
      NOTIFY_LAUNCH: (launch: LaunchRequest) => launches.record(launch),
    })
  }

  async function handle(request: Request, socketAddress: string | null = null): Promise<Response> {
    const incoming = new URL(request.url)
    const ip = clientIp(request.headers, socketAddress, config.trustProxy)
    // Every request is handled as one for a configured origin, whatever Host it arrived with: the relying party and the
    // `Origin` check use it. The device routes get `publicUrl`; the console's routes get `consoleUrl` when it is set.
    // It is joined as text, so a path such as `//host/x` can't name another host.
    const device = DEVICE_ROUTES.test(incoming.pathname)
    const headers = withClientIp(request.headers, ip)
    headers.delete('host')
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
    // Notification routes: the console's (`/v1/dash/notify/`) are console routes; the rest are device and backend ones.
    const consoleNotify = incoming.pathname.startsWith('/v1/dash/notify/')
    const origin =
      device || (NOTIFY_ROUTES.test(incoming.pathname) && !consoleNotify)
        ? config.publicUrl
        : (config.consoleUrl ?? config.publicUrl)
    const inner = new Request(`${origin}${incoming.pathname}${incoming.search}`, {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      // A streamed body needs `duplex`.
      duplex: 'half',
    })
    if (NOTIFY_ROUTES.test(incoming.pathname)) {
      // Moving mode serves only health and bundles (`moving.ts`), and the notification routes write.
      if (config.moving) return movingResponse()
      return handleNotify(inner, env, db, notify)
    }
    if (device) {
      if (
        launchLimit &&
        incoming.pathname === '/v1/launch' &&
        !(await launchLimit.limit({ key: limitKey(ip) })).success
      ) {
        return Response.json(
          { error: 'rate_limited', message: 'too many requests; wait a minute and try again' },
          { status: 429 },
        )
      }
      return deviceWorker.fetch(inner as never, env)
    }
    return consoleWorker.fetch(inner as never, env) as Promise<Response>
  }

  let running = false
  // The pass in flight, so a stop can wait for it before it closes the database.
  let pass: Promise<void> | null = null
  function tick(now: Date = new Date()): Promise<void> {
    // A moving server runs no pass, even if a caller ticks it.
    if (config.moving) return Promise.resolve()
    // The lease already keeps two processes apart; this keeps a slow pass from starting a second one in this process.
    if (running) return Promise.resolve()
    running = true
    pass = runPass(now).finally(() => {
      pass = null
    })
    return pass
  }
  async function runPass(now: Date): Promise<void> {
    try {
      if (config.moving) return
      await runChecks(env, now, { fetch: guarded })
    } catch (error) {
      config.log(`checks failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      running = false
    }
  }

  let timer: ReturnType<typeof setTimeout> | null = null
  let stopping: Promise<void> | null = null
  let stopped = false
  const schedule = () => {
    if (stopped) return
    const at = Date.now()
    const next = (Math.floor(at / CHECK_INTERVAL_MS) + 1) * CHECK_INTERVAL_MS
    // tick() logs its own failures and never rejects, so the next pass is always scheduled.
    timer = setTimeout(() => void tick().then(schedule), next - at)
  }
  if (config.timer) schedule()

  const server = Bun.serve<SocketData>({
    port: config.port,
    ...(config.hostname === undefined ? {} : { hostname: config.hostname }),
    maxRequestBodySize: MAX_BODY_BYTES,
    idleTimeout: 30,
    // The inbox socket is answered here, before `handle()` rebuilds the request: `server.upgrade` needs the original.
    // A moving server leaves it to `handle()`, which refuses it as it refuses every notification route.
    fetch: (request, bunServer) =>
      notify && !config.moving && new URL(request.url).pathname === SOCKET_PATH
        ? notify.sockets.upgrade(request, bunServer)
        : handle(request, bunServer.requestIP(request)?.address ?? null),
    // With notifications off nothing upgrades, so the handlers are never used.
    websocket: notify?.sockets.handlers ?? { message() {} },
    error: () => Response.json({ error: 'internal', message: 'internal error' }, { status: 500 }),
  })
  notify?.sockets.attach(server)
  config.log(
    `torq ${__TORQ_VERSION__} (schema ${migrated.schema}) is listening on port ${server.port} for ${config.publicUrl}`,
  )

  // The engine starts once the server listens: recovery of what a crash left, then the loop (not in the tests).
  const notifying = engine
  // A moving server sends nothing and writes nothing (`moving.ts`); `TORQ_CHECKS=0` already keeps the loop off.
  if (!config.moving) notifying?.start()

  return {
    url: config.publicUrl,
    port: server.port as number,
    env,
    migrated,
    handle,
    tick,
    engine: notifying ? { slice: (now) => notifying.slice(now) } : undefined,
    stop(graceMs: number = STOP_GRACE_MS) {
      stopping ??= (async () => {
        stopped = true
        if (timer) clearTimeout(timer)
        // The engine ends its slice and its sends, writes their answers and closes the HTTP/2 sessions first, so what
        // is left of a send is at most a delivery that goes out again after the next start.
        await engine?.stop()
        // Without `true`, Bun stops listening and lets in-flight requests finish: a device downloading a bundle gets all
        // of it, and a publish does not lose its upload. Whatever is still open after the grace is closed.
        const closed = server.stop()
        // Open sockets do not end with `stop()`. They close now, before the grace, and the database closes after.
        notify?.sockets.closeAll()
        const grace = setTimeout(() => void server.stop(true), graceMs)
        try {
          await closed
        } finally {
          clearTimeout(grace)
        }
        // A scheduled pass uses the database, so it ends before the database closes.
        await pass
        // The launches that arrived while requests were finishing.
        engine?.flushLaunches()
        // Folds the write-ahead log into the database file.
        db.close()
      })()
      return stopping
    },
  }
}

async function main(): Promise<void> {
  let server: RunningServer
  try {
    server = await start(readConfig(process.env, import.meta.dir))
  } catch (error) {
    console.error(`torq could not start:\n${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
  const shutdown = () => void server.stop().then(() => process.exit(0))
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

if (import.meta.main) await main()
