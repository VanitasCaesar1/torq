// A slot of a sim host (docs/designs/sim-host.md, "Between gate and slot"): HTTP and one WebSocket, both behind the
// secret it shares with the gate. It runs one session and ends, and Docker starts it again, so nothing of the session
// is there for the next one.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ServerWebSocket } from 'bun'
import { realStartServer, type StartServer } from '../../../commands/move-server'
import { maskAll } from '../../../ship/redact'
import { Adb, adbProgram, type AdbProgram } from '../../adb'
import { realClock, type Clock } from '../../check'
import { processStart } from '../../emulator'
import { recorderFile } from '../../evidence'
import type { LocalServer, LocalServerFiles } from '../../local-server'
import { startVideo } from '../../scrcpy/server'
import type { SimImage } from '../../sdk/pins'
import {
  encodeShot,
  filesOf,
  LIMITS,
  parseGateMessage,
  parseStartOrder,
  PROTOCOL,
  ProtocolError,
  sentAssets,
  SHA256,
  SLOT_PORT,
  type ErrorBody,
  type ErrorCode,
  type GateMessage,
  type SlotMessage,
  type StartOrder,
} from '../protocol'
import { daemonStarter, SlotAgent, type StartDaemon } from './agent'
import { realTimers, SlotInput } from './input'
import { PastePreview } from './preview'
import { bootAndroid, hostImage, runOrder, SERIAL, watchProcess } from './run'
import { Screen } from './screen'
import { settingsQueue } from './settings'

declare const __TORQ_CLI_VERSION__: string

const SDK_POLL_MS = 5000
/** The APK, and the bundle and assets of the update and of the safety net's. */
const STORED_BYTES = LIMITS.apkBytes + 2 * LIMITS.packageBytes
const STORED_FILES = 1 + 2 * (LIMITS.assets + 1)
const KEPT_LINES = 20
/** A paste waits no longer than this for the command that hides it. */
const PREVIEW_MS = 3000

export interface SlotOptions {
  secret: string
  hostname: string
  port: number
  /** `/data/box`. */
  dir: string
  version: string
  adb: AdbProgram
  /** Lets the emulator start and waits for Android. Fails when Android does not come up in time. */
  boot: () => Promise<void>
  /** Resolves when the emulator's process is gone. Asked once it was told to start. */
  emulatorEnded: () => Promise<void>
  /** The image in the SDK folder, or null while the folder is not filled. */
  image: () => Promise<SimImage | null>
  files: LocalServerFiles
  startServer: StartServer
  /** Starts scrcpy's stream. A test replaces it. */
  startVideo: typeof startVideo
  /** Starts agent-device's daemon. A test replaces it. */
  startDaemon: StartDaemon
  clock: Clock
  log: (line: string) => void
}

export interface Slot {
  port: number
  /** Resolves when the slot is over, and the container with it. */
  ended: Promise<void>
  stop(): Promise<void>
}

const refuse = (status: number, code: ErrorCode, message: string): Response =>
  Response.json({ error: { code, message } } satisfies ErrorBody, { status })

const digest = (text: string): Buffer => new Bun.CryptoHasher('sha256').update(text).digest() as Buffer

/** The body as text, or null when it is longer than `max` bytes. */
async function bodyText(request: Request, max: number): Promise<string | null> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength
    if (size > max) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export async function startSlot(options: SlotOptions): Promise<Slot> {
  const { clock, dir } = options
  const uploads = join(dir, 'files')
  await mkdir(uploads, { recursive: true })
  const authorized = digest(`Bearer ${options.secret}`)
  const boot = randomBytes(24).toString('base64url')
  const lines: string[] = []
  const stored = new Map<string, number>()
  const servers: LocalServer[] = []

  const first = await options.image()
  let state: 'no_sdk' | 'booting' | 'ready' = first === null ? 'no_sdk' : 'booting'
  let android: string | null = null
  let socket: ServerWebSocket<unknown> | null = null
  /** It has taken a file or a start: it lives no longer than the connection to the gate. */
  let used = false
  let started = false
  let opened = false
  let over = false
  let work: Promise<void> | null = null
  let booting: Promise<number> | null = null
  const ended = Promise.withResolvers<void>()

  const masked = (text: string): string => maskAll(text, [options.secret])
  const log = (line: string): void => {
    const clean = masked(line).slice(0, LIMITS.lineLength)
    lines.push(clean)
    if (lines.length > KEPT_LINES) lines.shift()
    options.log(clean)
  }
  const send = (message: SlotMessage): void => {
    if (over) return
    if (message.t === 'opened') opened = true
    socket?.send(JSON.stringify(message))
  }
  const hello = (): void =>
    send({ t: 'hello', protocol: PROTOCOL, version: options.version, boot, android, state, lines })

  /** Once it is over, nothing more reaches the sim: what still runs sees a sim that is gone, and ends by itself. */
  let gone = false
  const adb: AdbProgram = {
    run: (args, timeoutMs) =>
      gone || over
        ? Promise.resolve({ code: 1, stdout: new Uint8Array(), stderr: 'error: device offline' })
        : options.adb.run(args, timeoutMs),
    background: (args, onText) =>
      gone || over ? { kill: () => undefined, exited: Promise.resolve() } : options.adb.background(args, onText),
  }

  const screen = new Screen({
    ...{ serial: SERIAL, adb, jar: recorderFile(), startVideo: options.startVideo },
    send: (message) => {
      if (!over) socket?.send(message)
    },
    onOpened: () => send({ t: 'opened' }),
    onStarted: () => input.restarted(),
    onAnswer: (answer) => input.answered(answer),
    onFailed: (message) => {
      const clean = masked(message).slice(0, 500)
      log(clean)
      send({ t: 'failed', message: clean })
    },
  })
  const preview = new PastePreview(
    async (command) => (await adb.run(['-s', SERIAL, 'shell', command], PREVIEW_MS)).code === 0,
    realTimers,
    log,
  )
  const input = new SlotInput(() => screen.target, { log, preview, dropped: (why) => send({ t: 'dropped', why }) })
  const setting = settingsQueue(new Adb(SERIAL, adb.run), log)
  const agent = new SlotAgent({ startDaemon: options.startDaemon, adb, clock, lift: () => input.lift(), send, log })
  /** The app of the order, which is the only one an agent may open. */
  let applicationId: string | null = null

  /** What the gate says. It passes input only from the person who drives. */
  const take = (message: GateMessage): void => {
    switch (message.t) {
      case 'input':
        // Nothing of a person's touches the sim during a check.
        if (!opened) return
        if (message.input.t === 'setting') return void setting(message.input)
        return input.apply(message.input)
      case 'start-agent':
        // The daemon can't start during a check.
        if (!opened || applicationId === null) return
        return agent.start(message.session, applicationId)
      case 'stop-agent':
        input.lift()
        return void agent.stop(message.turn)
      case 'free-agent':
        agent.free()
        return input.lift()
      case 'end':
        return void end()
    }
  }

  const end = async (): Promise<void> => {
    if (over) return ended.promise
    over = true
    input.close()
    socket?.close(1000)
    void server.stop()
    await Promise.all([
      agent.close(),
      screen.close(),
      ...servers.splice(0).map((one) => one.stop().catch(() => undefined)),
    ])
    ended.resolve()
  }

  /** Android starts when the gate has connected, not before. */
  const startAndroid = (): Promise<number> => {
    const began = clock.now()
    const up = options.boot()
    void options.emulatorEnded().then(async () => {
      if (over) return
      gone = true
      // A stream that ends with the sim is not started again.
      void screen.close()
      log('The emulator ended')
      // A check that runs has its own result for this. It goes out first. Without one, the gate sees the slot end.
      await work
      await end()
    })
    return up.then(async () => {
      const bootMs = clock.now() - began
      const release = await adb.run(['-s', SERIAL, 'shell', 'getprop ro.build.version.release'], 10_000)
      android = new TextDecoder().decode(release.stdout).trim().slice(0, 20) || null
      state = 'ready'
      log(`Android started in ${Math.round(bootMs / 1000)} s`)
      hello()
      return bootMs
    })
  }

  const putFile = async (request: Request, sha256: string): Promise<Response> => {
    if (socket === null) return refuse(409, 'failed', 'open /socket first')
    if (started) return refuse(409, 'busy', 'the order has started')
    if (!SHA256.test(sha256)) return refuse(400, 'bad_request', 'a file is named by its SHA-256')
    used = true
    if (stored.size >= STORED_FILES) return refuse(413, 'too_large', 'too many files')
    const room = STORED_BYTES - [...stored.values()].reduce((sum, size) => sum + size, 0)
    const max = Math.min(room, LIMITS.apkBytes)
    const part = join(uploads, `${sha256}.${randomBytes(6).toString('hex')}.part`)
    const hash = new Bun.CryptoHasher('sha256')
    let size = 0
    const file = await open(part, 'w')
    try {
      for await (const chunk of request.body ?? []) {
        size += chunk.byteLength
        if (size > max) return refuse(413, 'too_large', 'the file is too large')
        hash.update(chunk)
        await file.writeFile(chunk)
      }
      if (hash.digest('hex') !== sha256) return refuse(400, 'wrong_hash', 'the body is not the file of this SHA-256')
      await rename(part, join(uploads, sha256))
      stored.set(sha256, size)
      return new Response(null, { status: 204 })
    } finally {
      await file.close()
      await rm(part, { force: true })
    }
  }

  /** What the order says is too large or not here, or null. */
  const lacking = (order: StartOrder): Response | null => {
    if (filesOf(order).some(({ sha256 }) => !stored.has(sha256)))
      return refuse(400, 'missing_files', 'not every file of the order is here')
    if (filesOf(order).some(({ sha256, size }) => size !== null && stored.get(sha256) !== size))
      return refuse(400, 'bad_request', 'a file has another size than the order says')
    for (const item of [order.update, order.broken]) {
      if (item === null) continue
      const size = sentAssets(item).reduce((sum, asset) => sum + asset.size, stored.get(item.bundle) as number)
      if (size > LIMITS.packageBytes) return refuse(413, 'too_large', 'the package is too large')
    }
    return null
  }

  const start = async (request: Request): Promise<Response> => {
    if (socket === null) return refuse(409, 'failed', 'open /socket first')
    const image = await options.image()
    if (state === 'no_sdk' || image === null) return refuse(503, 'no_sim', 'the SDK folder is empty')
    const text = await bodyText(request, LIMITS.jsonBytes)
    if (text === null) return refuse(413, 'too_large', 'the order is too large')
    let order: StartOrder
    try {
      order = parseStartOrder(JSON.parse(text))
    } catch (error) {
      // A parser's own words can quote the body.
      const why = error instanceof ProtocolError ? error.message : 'the order is not JSON'
      return refuse(400, 'bad_request', why)
    }
    if (started) return refuse(409, 'busy', 'this slot has had its order')
    const wrong = lacking(order)
    if (wrong !== null) return wrong
    used = true
    started = true
    applicationId = order.build.applicationId
    work = (booting as Promise<number>)
      .then((bootMs) => {
        const { files, startServer } = options
        return runOrder(order, {
          ...{ dir, uploads, id: boot, program: adb, image, bootMs, files, startServer, clock, log, send, screen },
          shot: (name, png) => {
            if (!over) socket?.send(encodeShot(name, png))
          },
          keepServer: (one) => {
            if (over) void one.stop()
            else servers.push(one)
          },
        })
      })
      .catch((error: unknown) => {
        const message = masked(error instanceof Error ? error.message : String(error)).slice(0, 500)
        log(message)
        send({ t: 'failed', message })
      })
    return new Response(null, { status: 204 })
  }

  const picture = async (): Promise<Response> => {
    // Nothing may touch the sim during a check.
    if (!opened) return refuse(409, 'busy', 'the session is not open')
    const png = await new Adb(SERIAL, adb.run).screencap()
    return new Response(Uint8Array.from(png), { headers: { 'content-type': 'image/png' } })
  }

  const server = Bun.serve({
    hostname: options.hostname,
    port: options.port,
    maxRequestBodySize: LIMITS.apkBytes,
    idleTimeout: 255,
    fetch: async (request, self) => {
      if (!timingSafeEqual(digest(request.headers.get('authorization') ?? ''), authorized))
        return refuse(401, 'not_signed_in', 'wrong secret')
      const { pathname } = new URL(request.url)
      if (request.method === 'GET' && pathname === '/socket') {
        if (socket !== null) return refuse(409, 'busy', 'the socket is taken')
        return self.upgrade(request, { data: undefined })
          ? undefined
          : refuse(400, 'bad_request', 'this is a WebSocket')
      }
      if (request.method === 'PUT' && pathname.startsWith('/files/'))
        return putFile(request, pathname.slice('/files/'.length))
      if (request.method === 'POST' && pathname === '/start') return start(request)
      if (request.method === 'GET' && pathname === '/picture') return picture()
      if (pathname.startsWith('/agent-device/')) {
        // Commands can be long and quiet. The gate says when to give up.
        self.timeout(request, 0)
        return agent.handle(request, pathname.slice('/agent-device/'.length))
      }
      return refuse(404, 'not_found', 'no such route')
    },
    error: (error) => {
      log(`A request failed: ${error.message}`)
      return refuse(500, 'failed', 'the slot could not do that')
    },
    websocket: {
      // Screenshots wait here for a slow moment of the gate. None may be dropped.
      backpressureLimit: 128 * 1024 * 1024,
      idleTimeout: 60,
      open(ws) {
        // Two upgrades can pass the check above before either has opened.
        if (socket !== null) return ws.close(1008)
        socket = ws
        hello()
        if (state !== 'booting' || booting !== null) return
        booting = startAndroid()
        booting.catch(async (error: unknown) => {
          log(error instanceof Error ? error.message : String(error))
          hello()
          await end()
        })
      },
      message(_ws, raw) {
        try {
          take(parseGateMessage(String(raw)))
        } catch (error) {
          log(`The gate sent what the slot does not read: ${(error as Error).message}`)
        }
      },
      close(ws) {
        if (socket !== ws) return
        socket = null
        if (used) void end()
      },
    },
  })

  if (state === 'no_sdk') {
    log('The SDK folder is empty. Run `docker compose run --rm sdk` in the folder of the host')
    // `start.sh` prepares the emulator, so a filled folder needs a new start of the container.
    void (async () => {
      while (!over) {
        await clock.sleep(SDK_POLL_MS)
        if (!over && (await options.image()) !== null) await end()
      }
    })()
  }

  return { port: server.port as number, ended: ended.promise, stop: end }
}

/** Whether something listens on the emulator's `adb` port. */
async function emulatorListens(): Promise<boolean> {
  try {
    const connection = await Bun.connect({ hostname: '127.0.0.1', port: 5555, socket: { data: () => undefined } })
    connection.end()
    return true
  } catch {
    return false
  }
}

/** `torq-sim slot`: the container's first process, as `start.sh` leaves it. */
export async function runSlot(env: Record<string, string | undefined>): Promise<number> {
  const { SIM_SECRET: secret, ...rest } = env
  if (!secret) {
    console.error('SIM_SECRET is not set')
    return 1
  }
  const dir = '/data/box'
  const share = '/data/share'
  const adb = adbProgram('/sdk/tools/adb', {
    ...rest,
    // A socket file that only this user can open, so no port leads to `adb`.
    ADB_SERVER_SOCKET: `localfilesystem:${dir}/adb.sock`,
    ADB_VENDOR_KEYS: `${dir}/adbkey`,
  })
  const server = (path: string): string => fileURLToPath(new URL(`./server/${path}`, import.meta.url))
  const slot = await startSlot({
    secret,
    hostname: '0.0.0.0',
    port: SLOT_PORT,
    dir,
    version: typeof __TORQ_CLI_VERSION__ === 'string' ? __TORQ_CLI_VERSION__ : 'dev',
    adb,
    boot: () =>
      bootAndroid({
        adb: adb.run,
        go: () => writeFile(join(share, 'go'), ''),
        listening: emulatorListens,
        clock: realClock,
      }),
    emulatorEnded: () => watchProcess(join(share, 'emulator.pid'), processStart, realClock.sleep),
    image: () => hostImage(),
    files: { bunFile: server('bun.js'), migrationsDir: server('migrations'), assetsDir: server('assets') },
    startServer: realStartServer,
    startVideo,
    startDaemon: daemonStarter({
      dir,
      clock: realClock,
      env: {
        ...rest,
        PATH: `/sdk/tools:${rest.PATH ?? ''}`,
        ADB_SERVER_SOCKET: `localfilesystem:${dir}/adb.sock`,
        ADB_VENDOR_KEYS: `${dir}/adbkey`,
      },
    }),
    clock: realClock,
    log: (line) => console.log(`slot: ${line}`),
  })
  // The first process of a container gets no default for this signal.
  process.on('SIGTERM', () => void slot.stop())
  await slot.ended
  return 0
}
