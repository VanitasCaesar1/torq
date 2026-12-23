import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPair, sha256Hex } from 'torq-protocol'
import { readShipped } from '../src/assets/collect'
import type { MoveServerConfig, RunningMoveServer, StartServer } from '../src/commands/move-server'
import type { AdbProgram, AdbRunner } from '../src/sim/adb'
import type { Clock } from '../src/sim/check'
import {
  BINARY,
  decodePicture,
  decodeSettings,
  decodeShot,
  parseSlotMessage,
  type PackageOrder,
  type SlotMessage,
  type StartOrder,
} from '../src/sim/host/protocol'
import { startSlot, type Slot, type SlotOptions } from '../src/sim/host/slot/main'
import { LIVE_ENCODER } from '../src/sim/host/slot/screen'
import { bootAndroid, hostAvd, hostImage, SERIAL, watchProcess } from '../src/sim/host/slot/run'
import { makeSignedPackage } from '../src/sim/package'
import { hostPins } from '../src/sim/sdk/install'
import { PINS } from '../src/sim/sdk/pins'
import type { SignedPackage } from '../src/sim/types'
import { config, FakeStreams, picture, session } from './host-video-fake'
import { fakeRnDeps, installTorqPackage, makeRnApp, RN_ID } from './rn-helpers'
import { FakeSim, type FakeApp } from './sim-fake'

const APP_ID = 'dev-example-app'
const PACKAGE = 'dev.example.app'
const SERVER = join(import.meta.dir, '../../torq-server')
const SECRET = 'the-secret-of-this-slot-0123456789'
const APK = new TextEncoder().encode('an APK the fake sim only names')

const work = realpathSync(mkdtempSync(join(tmpdir(), 'torq-host-slot-')))
afterAll(() => rmSync(work, { recursive: true, force: true }))

let startServer: StartServer
let servers = 0
let pair: Awaited<ReturnType<typeof generateKeyPair>>
let update: SignedPackage

beforeAll(async () => {
  Object.assign(globalThis, { __TORQ_VERSION__: 'test', __TORQ_SCHEMA__: 0 })
  const entry = await import('../../torq-server/src/bun')
  startServer = async (_file, config: MoveServerConfig) => {
    servers++
    const running = (await entry.start(config as never)) as RunningMoveServer
    return {
      port: running.port,
      handle: (request, address) => running.handle(request, address),
      stop: async () => {
        servers--
        await running.stop()
      },
    }
  }
  const config = { appId: APP_ID, channel: 'production', server: 'https://torq.example.com', workerName: 'torq' }
  const root = await makeRnApp({ ...config, signedAnswers: true })
  await installTorqPackage(root)
  pair = await generateKeyPair()
  const rnBuild = fakeRnDeps({
    bundle: async (command) => {
      mkdirSync(join(command.tmp, 'assets/drawable-mdpi'), { recursive: true })
      writeFileSync(join(command.tmp, 'assets/drawable-mdpi/logo.png'), 'a picture')
      return { code: 'globalThis.__torqClient = {}\n', map: '{}', assetsDir: join(command.tmp, 'assets') }
    },
  }).deps
  update = await makeSignedPackage(
    {
      root,
      config: { ...config, signedAnswers: true },
      framework: 'react-native',
      expo: false,
      build: { appId: APP_ID, publicKey: `${pair.keyId}:${pair.publicSpkiBase64}`, privateKey: pair.privatePem },
    },
    { build: undefined as never, rnBuild },
  )
})

// ---- An order -----------------------------------------------------------------------------------------------------

const files = new Map<string, Uint8Array<ArrayBuffer>>()

async function store(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const sha256 = await sha256Hex(bytes)
  files.set(sha256, bytes)
  return sha256
}

async function packageOrder(item: SignedPackage): Promise<PackageOrder> {
  const assets = item.assets
  if (assets !== null) for (const file of assets.shipped) await store(await readShipped(file))
  return {
    releaseId: item.releaseId,
    manifest: item.manifest,
    signature: item.signature,
    bundle: await store(item.bytecode),
    assets: assets === null ? null : assets.list.files.map(({ key, ...file }) => ({ path: key, ...file })),
    frameworkId: item.frameworkId,
    codeSha256: item.codeSha256,
    assetsSha256: item.assetsSha256,
  }
}

async function orderFor(change: Partial<StartOrder> = {}): Promise<StartOrder> {
  const apk = await store(APK)
  return {
    v: 1,
    app: { name: 'Shop', framework: 'React Native 0.89' },
    build: {
      v: 1,
      appId: APP_ID,
      applicationId: PACKAGE,
      framework: 'react-native',
      frameworkId: RN_ID,
      abi: 'x86_64',
      apkSha256: apk,
      commit: null,
      dirty: false,
      codeSha256: 'd'.repeat(64),
      versionName: '2.4.0',
      versionCode: 45,
      publicKey: `${pair.keyId}:${pair.publicSpkiBase64}`,
      madeAt: '2026-12-22T00:00:00.000Z',
      torqVersion: 'test',
      apk,
    },
    update: await packageOrder(update),
    broken: null,
    git: { commit: null, subject: null, dirty: false },
    nativeCode: 'unknown',
    also: [],
    video: true,
    keep: false,
    ...change,
  }
}

// ---- A slot and its gate ------------------------------------------------------------------------------------------

const running: Slot[] = []
afterEach(async () => {
  for (const slot of running.splice(0)) await slot.stop()
  expect(servers).toBe(0)
})

interface Made {
  slot: Slot
  sim: FakeSim
  dir: string
  lines: string[]
  booted: number
  streams: FakeStreams
  /** Ends the emulator's process. */
  emulatorEnds: () => void
  call: (path: string, init?: RequestInit, secret?: string) => Promise<Response>
}

async function slot(
  options: { app?: Partial<FakeApp>; over?: Partial<SlotOptions>; adb?: (run: AdbRunner) => AdbRunner } = {},
): Promise<Made> {
  const sim = new FakeSim(SERIAL, {
    applicationId: PACKAGE,
    appId: APP_ID,
    frameworkId: RN_ID,
    framework: 'react-native',
    update: 'ok',
    ...options.app,
  })
  const dir = mkdtempSync(join(work, 'box-'))
  const gone = Promise.withResolvers<void>()
  const program: AdbProgram = { ...sim.program, run: options.adb?.(sim.adb) ?? sim.adb }
  const streams = new FakeStreams()
  const made = { sim, dir, streams, lines: [] as string[], booted: 0, emulatorEnds: () => gone.resolve() } as Made
  made.slot = await startSlot({
    secret: SECRET,
    hostname: '127.0.0.1',
    port: 0,
    dir,
    version: 'test',
    adb: program,
    boot: async () => void made.booted++,
    emulatorEnded: () => gone.promise,
    image: async () => 'google_apis',
    files: { bunFile: 'unused', migrationsDir: join(SERVER, 'migrations'), assetsDir: SERVER },
    startServer,
    startVideo: streams.start,
    startDaemon: () => Promise.reject(new Error('no agent-device here')),
    clock: sim.clock,
    log: (line) => made.lines.push(line),
    ...options.over,
  })
  made.call = (path, init = {}, secret = SECRET) =>
    fetch(`http://127.0.0.1:${made.slot.port}${path}`, { ...init, headers: { authorization: `Bearer ${secret}` } })
  running.push(made.slot)
  return made
}

interface Gate {
  socket: WebSocket
  messages: SlotMessage[]
  shots: string[]
  /** What came, in order: the `t` of each text, and `settings`, `picture` or `shot` for a binary message. */
  order: string[]
  /** Waits until this is so, looking after each message. */
  until(done: () => boolean): Promise<void>
  /** The first message that fits, waiting for it when it has not come. */
  next<T extends SlotMessage['t']>(
    t: T,
    fits?: (message: Extract<SlotMessage, { t: T }>) => boolean,
  ): Promise<Extract<SlotMessage, { t: T }>>
  closed: Promise<number>
}

async function connect(made: Made): Promise<Gate> {
  const socket = new WebSocket(`ws://127.0.0.1:${made.slot.port}/socket`, {
    headers: { authorization: `Bearer ${SECRET}` },
  } as never)
  socket.binaryType = 'arraybuffer'
  const messages: SlotMessage[] = []
  const shots: string[] = []
  const order: string[] = []
  const waiting: (() => void)[] = []
  const closed = Promise.withResolvers<number>()
  socket.onmessage = ({ data }) => {
    // Every message is read as the gate reads it, which refuses what is not the protocol's.
    if (typeof data === 'string') {
      messages.push(parseSlotMessage(data))
      order.push(messages.at(-1)!.t)
    } else {
      const bytes = new Uint8Array(data as ArrayBuffer)
      if (bytes[0] === BINARY.shot) shots.push(decodeShot(bytes).name)
      else if (bytes[0] === BINARY.settings) decodeSettings(bytes)
      else decodePicture(bytes)
      order.push(bytes[0] === BINARY.shot ? 'shot' : bytes[0] === BINARY.settings ? 'settings' : 'picture')
    }
    for (const look of waiting.splice(0)) look()
  }
  socket.onclose = (event) => closed.resolve(event.code)
  const next: Gate['next'] = async (t, fits = () => true) => {
    for (;;) {
      const found = messages.find((message) => message.t === t && fits(message as never))
      if (found !== undefined) return found as never
      await new Promise<void>((done) => waiting.push(done))
    }
  }
  const until: Gate['until'] = async (done) => {
    while (!done()) await new Promise<void>((look) => waiting.push(look))
  }
  await new Promise((done, fail) => {
    socket.onopen = done
    socket.onerror = fail
  })
  return { socket, messages, shots, order, until, next, closed: closed.promise }
}

const ready = (gate: Gate) => gate.next('hello', (hello) => hello.state === 'ready')

const put = (made: Made, sha256: string, bytes: Uint8Array<ArrayBuffer>) =>
  made.call(`/files/${sha256}`, { method: 'PUT', body: bytes })

const post = (made: Made, order: unknown) => made.call('/start', { method: 'POST', body: JSON.stringify(order) })

async function send(made: Made, order: StartOrder): Promise<void> {
  for (const [sha256, bytes] of files) expect((await put(made, sha256, bytes)).status).toBe(204)
  expect((await post(made, order)).status).toBe(204)
}

const code = async (response: Response) => ({
  status: response.status,
  code: ((await response.json()) as { error: { code: string } }).error.code,
})

// ---- The routes ---------------------------------------------------------------------------------------------------

describe('the slot', () => {
  test('answers nothing without its secret', async () => {
    const made = await slot()
    const routes: [string, string][] = [
      ['GET', '/socket'],
      ['PUT', `/files/${'a'.repeat(64)}`],
      ['POST', '/start'],
      ['GET', '/picture'],
      ['GET', '/anything'],
    ]
    for (const [method, path] of routes) {
      for (const secret of ['', 'another', `${SECRET}x`]) {
        const answer = await made.call(path, { method }, secret)
        expect(await code(answer)).toEqual({ status: 401, code: 'not_signed_in' })
      }
    }
    expect(readdirSync(join(made.dir, 'files'))).toEqual([])
    expect((await made.call('/anything')).status).toBe(404)
  })

  test('says hello first, boots when the gate has connected and not before, and says when Android is up', async () => {
    const boot = Promise.withResolvers<void>()
    let asked = 0
    const made = await slot({ over: { boot: () => (asked++, boot.promise) } })
    expect(asked).toBe(0)
    const gate = await connect(made)
    const first = await gate.next('hello')
    expect(first).toMatchObject({ protocol: 1, version: 'test', state: 'booting', android: null })
    expect(asked).toBe(1)
    boot.resolve()
    expect(await ready(gate)).toMatchObject({ android: '15', boot: first.boot })
  })

  test('takes one socket at a time', async () => {
    const made = await slot()
    await ready(await connect(made))
    expect(await code(await made.call('/socket'))).toEqual({ status: 409, code: 'busy' })
  })

  test('waits for the gate while it is unused, and boots once', async () => {
    const made = await slot()
    const one = await connect(made)
    const { boot } = await ready(one)
    one.socket.close()
    await one.closed
    // The close reaches the slot a moment after it reaches the gate.
    while ((await made.call('/socket')).status === 409) await Bun.sleep(5)
    const two = await connect(made)
    expect((await ready(two)).boot).toBe(boot)
    expect(made.booted).toBe(1)
  })

  test('has another boot id each start', async () => {
    const one = await connect(await slot())
    const two = await connect(await slot())
    expect((await one.next('hello')).boot).not.toBe((await two.next('hello')).boot)
  })

  test('ends with the connection once it has a file', async () => {
    const made = await slot()
    const gate = await connect(made)
    expect((await put(made, await store(APK), APK)).status).toBe(204)
    gate.socket.close()
    await made.slot.ended
    await expect(made.call('/picture')).rejects.toThrow()
  })

  test('ends when the gate says end', async () => {
    const made = await slot()
    const gate = await connect(made)
    gate.socket.send('{"t":"another"}')
    gate.socket.send('{"t":"end"}')
    await made.slot.ended
    expect(await gate.closed).toBe(1000)
  })

  test('stores a file under the SHA-256 it has, and nothing under another', async () => {
    const made = await slot()
    expect(await code(await put(made, await sha256Hex(APK), APK))).toEqual({ status: 409, code: 'failed' })
    await connect(made)
    expect(await code(await put(made, 'a'.repeat(64), APK))).toEqual({ status: 400, code: 'wrong_hash' })
    expect(await code(await put(made, 'short', APK))).toEqual({ status: 400, code: 'bad_request' })
    expect(readdirSync(join(made.dir, 'files'))).toEqual([])
    const sha256 = await sha256Hex(APK)
    expect((await put(made, sha256, APK)).status).toBe(204)
    expect(readdirSync(join(made.dir, 'files'))).toEqual([sha256])
  })

  test('refuses an order that is not one, lacks a file or gives it another size', async () => {
    const made = await slot()
    const order = await orderFor()
    expect(await code(await post(made, order))).toEqual({ status: 409, code: 'failed' })
    await ready(await connect(made))
    expect(await code(await made.call('/start', { method: 'POST', body: 'no JSON' }))).toEqual({
      status: 400,
      code: 'bad_request',
    })
    const withKey = { ...order, build: { ...order.build, privateKey: 'x' } }
    expect(await code(await post(made, withKey))).toEqual({ status: 400, code: 'bad_request' })
    expect(await code(await post(made, order))).toEqual({ status: 400, code: 'missing_files' })
    for (const [sha256, bytes] of files) await put(made, sha256, bytes)
    const asset = { ...order.update!.assets![0]!, size: 1 }
    const wrong = { ...order, update: { ...order.update!, assets: [asset] } }
    expect(await code(await post(made, wrong))).toEqual({ status: 400, code: 'bad_request' })
    expect(made.sim.installs).toBe(0)
  })

  test('takes one order, and no file after it', async () => {
    const made = await slot()
    const gate = await connect(made)
    await ready(gate)
    const order = await orderFor()
    await send(made, order)
    expect(await code(await post(made, order))).toEqual({ status: 409, code: 'busy' })
    expect(await code(await put(made, order.build.apk, APK))).toEqual({ status: 409, code: 'busy' })
    await gate.next('result')
  })

  test('takes no order while the SDK folder is empty, and starts again when it is filled', async () => {
    const tick = Promise.withResolvers<void>()
    const clock: Clock = { now: Date.now, sleep: () => tick.promise }
    let image: 'plain' | null = null
    const made = await slot({ over: { clock, image: async () => image } })
    const gate = await connect(made)
    expect(await gate.next('hello')).toMatchObject({ state: 'no_sdk' })
    expect((await gate.next('hello')).lines.join()).toContain('docker compose run --rm sdk')
    expect(made.booted).toBe(0)
    expect(await code(await post(made, await orderFor()))).toEqual({ status: 503, code: 'no_sim' })
    image = 'plain'
    tick.resolve()
    await made.slot.ended
  })
})

// ---- A check ------------------------------------------------------------------------------------------------------

describe('a check on a slot', () => {
  test('sends its steps, the log, the screenshots and the result as they come', async () => {
    const made = await slot()
    const gate = await connect(made)
    await send(made, await orderFor())
    const { result, crash } = await gate.next('result')
    expect(result).toMatchObject({
      result: 'healthy',
      exitCode: 0,
      sim: { kind: 'emulator', api: 35, abi: 'x86_64', image: 'google_apis', emulator: PINS.emulator.title.slice(-7) },
      session: null,
      then: null,
    })
    expect(crash).toBeNull()
    const steps = gate.messages.flatMap((message) => (message.t === 'step' ? [message.what] : []))
    expect(steps).toEqual(result.steps.map((step) => step.what))
    expect(gate.shots).toEqual(['baseline', 'after-update'])
    const log = gate.messages.flatMap((message) => (message.t === 'log' ? message.lines : []))
    expect(log.join('\n')).toContain('Running "Shop" with token=***')
    // Without `keep` nothing is open, and the check's server has ended.
    expect(gate.messages.some((message) => message.t === 'opened')).toBe(false)
    expect((await made.call('/picture')).status).toBe(409)
    expect(servers).toBe(0)
    // The video is the gate's to record: its pictures come before the result, and no live stream follows.
    expect(existsSync(join(made.dir, 'check', 'video.mp4'))).toBe(false)
    expect(gate.order.indexOf('picture')).toBeGreaterThan(-1)
    expect(gate.order.lastIndexOf('picture')).toBeLessThan(gate.order.indexOf('result'))
    expect(made.streams.events).toEqual(['start check', 'stop check'])
  })

  test("records the check also when the order wants no video, which is the gate's to decide", async () => {
    const made = await slot()
    const gate = await connect(made)
    await send(made, await orderFor({ video: false }))
    await gate.next('result')
    expect(made.streams.events).toEqual(['start check', 'stop check'])
  })

  test('has its result, with the step, when the stream of the check never starts', async () => {
    const made = await slot()
    made.streams.fails = () => 'no recorder'
    const gate = await connect(made)
    await send(made, await orderFor())
    const { result } = await gate.next('result')
    expect(result.result).toBe('healthy')
    expect(result.steps[0]).toEqual({ at: 0, what: 'No video', detail: 'no recorder' })
    expect(await gate.next('step')).toMatchObject({ what: 'No video', detail: 'no recorder' })
  })

  test('sends the crash record of an update that fails', async () => {
    const made = await slot({ app: { update: 'crashes' } })
    const gate = await connect(made)
    await send(made, await orderFor())
    const { result, crash } = await gate.next('result')
    expect(result).toMatchObject({ result: 'rolled_back', reason: 'not_marked' })
    expect(crash).toContain('SIGABRT')
  })

  test('with keep, opens the session after the result, with the app and its server still there', async () => {
    const made = await slot()
    const gate = await connect(made)
    await send(made, await orderFor({ keep: true }))
    await gate.next('opened')
    // The session opens only once a picture of the live stream is sent.
    const after = gate.order.slice(gate.order.indexOf('result'))
    expect(after.filter((t) => t !== 'log')).toEqual(['result', 'settings', 'picture', 'opened'])
    expect(made.streams.events).toEqual(['start check', 'stop check', 'start live'])
    expect(servers).toBeGreaterThan(0)
    expect(made.sim.installed).not.toBeNull()
    expect(made.sim.reversed.has(47187)).toBe(true)
    const picture = await made.call('/picture')
    expect(picture.headers.get('content-type')).toBe('image/png')
    expect(new Uint8Array(await picture.arrayBuffer()).slice(1, 4)).toEqual(new TextEncoder().encode('PNG'))
    gate.socket.close()
    await made.slot.ended
    expect(servers).toBe(0)
    expect(made.streams.made.at(-1)?.stopped).toBe(true)
  })

  test('takes input only once open, and lifts the fingers when control changes hands', async () => {
    const made = await slot()
    made.streams.first = () => []
    const gate = await connect(made)
    await ready(gate)
    await send(made, await orderFor({ update: null }))
    const touch = (phase: string) =>
      gate.socket.send(JSON.stringify({ t: 'input', input: { t: 'touch', phase, id: 1, x: 0.5, y: 0.5 } }))
    while (made.streams.made.length === 0) await Bun.sleep(2)
    const live = made.streams.made[0]!
    live.send(session(576, 1280), config)
    touch('down')
    // The answer to what was sent after it shows that the slot has read it.
    gate.socket.send('{"t":"stop-agent","turn":1}')
    await gate.next('stopped')
    live.send(picture())
    await gate.next('opened')
    expect(live.written).toEqual([])

    touch('down')
    gate.socket.send('{"t":"stop-agent","turn":4}')
    expect(await gate.next('stopped', (one) => one.turn === 4)).toEqual({ t: 'stopped', turn: 4, daemonEnded: false })
    expect(live.written.map((bytes) => bytes[1])).toEqual([0, 1])

    touch('down')
    gate.socket.send('{"t":"free-agent"}')
    gate.socket.send('{"t":"input","input":{"t":"setting","name":"night","value":"on"}}')
    while (!made.sim.changes.includes('night=yes')) await Bun.sleep(2)
    expect(live.written.map((bytes) => bytes[1])).toEqual([0, 1, 0, 1])

    // A stream that starts again lifts what was down on the one before.
    touch('down')
    while (live.written.length < 5) await Bun.sleep(2)
    live.end()
    while (made.streams.made.length < 2) await Bun.sleep(2)
    const again = made.streams.made[1]!
    again.send(session(576, 1280), config)
    expect(again.written.map((bytes) => bytes[1])).toEqual([1])
  })

  test('pastes one text at a time, and drops what waits when the driver hands back', async () => {
    const made = await slot()
    made.streams.first = () => []
    const gate = await connect(made)
    await ready(gate)
    await send(made, await orderFor({ update: null }))
    while (made.streams.made.length === 0) await Bun.sleep(2)
    const live = made.streams.made[0]!
    live.send(session(576, 1280), config, picture())
    await gate.next('opened')
    const type = (text: string) => gate.socket.send(JSON.stringify({ t: 'input', input: { t: 'text', text } }))
    type('é')
    type('ü')
    while (live.written.length === 0) await Bun.sleep(2)
    // The server's two answers let the next one follow.
    live.options.onAnswer?.({ t: 'set', sequence: 1n })
    // The paste key, down and up, and the question.
    while (live.written.length < 4) await Bun.sleep(5)
    live.options.onAnswer?.({ t: 'clipboard' })
    while (live.written.length < 5) await Bun.sleep(5)
    live.options.onAnswer?.({ t: 'set', sequence: 2n })
    while (live.written.length < 8) await Bun.sleep(5)
    type('ö')
    gate.socket.send('{"t":"free-agent"}')
    live.options.onAnswer?.({ t: 'clipboard' })
    await Bun.sleep(900)
    expect(live.written.map((bytes) => bytes[0])).toEqual([9, 0, 0, 8, 9, 0, 0, 8])
    const texts = live.written.filter((bytes) => bytes[0] === 9)
    expect(texts.map((bytes) => new TextDecoder().decode(bytes.subarray(14)))).toEqual(['é', 'ü'])
  })

  test('starts agent-device for the gate only once the session is open', async () => {
    let started = 0
    const startDaemon = () => {
      started++
      return Promise.reject(new Error('no agent-device here'))
    }
    const made = await slot({ over: { startDaemon } })
    made.streams.first = () => []
    const gate = await connect(made)
    await ready(gate)
    await send(made, await orderFor({ update: null }))
    const startAgent = '{"t":"start-agent","session":"abcd"}'
    while (made.streams.made.length === 0) await Bun.sleep(2)
    // During a check, and until the sim is open, the daemon can't start.
    gate.socket.send(startAgent)
    gate.socket.send('{"t":"stop-agent","turn":1}')
    await gate.next('stopped')
    expect(started).toBe(0)
    made.streams.made[0]!.send(session(576, 1280), config)
    made.streams.made[0]!.send(picture())
    await gate.next('opened')
    gate.socket.send(startAgent)
    while (started === 0) await Bun.sleep(2)
  })

  test('fails the session when the live stream cannot be kept up', async () => {
    const made = await slot()
    made.streams.fails = () => 'no recorder'
    const gate = await connect(made)
    await send(made, await orderFor({ update: null }))
    expect((await gate.next('failed')).message).toBe('The screen recorder stopped and did not start again: no recorder')
    expect(made.streams.events).toHaveLength(4)
  })

  test('without an update installs the sim build and opens it, with a server that has nothing', async () => {
    const made = await slot()
    const gate = await connect(made)
    await send(made, await orderFor({ update: null }))
    await gate.next('opened')
    expect(made.sim.installs).toBe(1)
    expect(made.sim.calls.find((call) => call.startsWith('install'))).toStartWith('install -r -g ')
    expect(made.sim.launches).toBe(1)
    expect(servers).toBe(1)
    expect(gate.messages.some((message) => message.t === 'result')).toBe(false)
    expect((await made.call('/picture')).status).toBe(200)
  })

  test('says why it failed: an app without a screen to open', async () => {
    const made = await slot({ app: { applicationId: 'dev.example.other' } })
    const gate = await connect(made)
    await send(made, await orderFor())
    expect((await gate.next('failed')).message).toContain('has no screen to open')
  })

  test('refuses an asset list that is not the one the update names', async () => {
    const made = await slot()
    const gate = await connect(made)
    const order = await orderFor()
    await send(made, { ...order, update: { ...order.update!, assetsSha256: 'e'.repeat(64) } })
    expect((await gate.next('failed')).message).toContain('asset list')
    expect(made.sim.installs).toBe(0)
  })

  test('never says the secret', async () => {
    const made = await slot({
      adb: (run) => async (args, timeoutMs) => {
        if (args.includes('install')) throw new Error(`broke with ${SECRET}`)
        return run(args, timeoutMs)
      },
    })
    const gate = await connect(made)
    await send(made, await orderFor())
    expect((await gate.next('failed')).message).toBe('broke with ***')
    expect(made.lines.join('\n')).not.toContain(SECRET)
  })

  test('has a result when the emulator ends during it, then ends', async () => {
    let made: Made | null = null
    made = await slot({
      adb: (run) => (args, timeoutMs) => {
        if (args.includes('install')) made?.emulatorEnds()
        return run(args, timeoutMs)
      },
    })
    const gate = await connect(made)
    await send(made, await orderFor())
    expect((await gate.next('result')).result).toMatchObject({ result: 'inconclusive', reason: 'sim_died' })
    await made.slot.ended
  })

  test('ends without a word of its own when the emulator ends with no work', async () => {
    const made = await slot()
    const gate = await connect(made)
    await ready(gate)
    made.emulatorEnds()
    await made.slot.ended
    await gate.closed
    expect(gate.messages.map((message) => message.t)).not.toContain('failed')
    expect(made.lines).toContain('The emulator ended')
  })

  test('ends when Android does not come up', async () => {
    const made = await slot({ over: { boot: () => Promise.reject(new Error('Android was not up')) } })
    const gate = await connect(made)
    await made.slot.ended
    await gate.closed
    expect(made.lines).toContain('Android was not up')
  })
})

// ---- Android and the SDK folder -----------------------------------------------------------------------------------

describe('bootAndroid', () => {
  const machine = (ups: {
    listensAt?: number
    packagesAt?: number
    disablesAt?: number
    stopsAt?: number
    bootsAt?: number
  }) => {
    let time = 0
    const at = (when: number | undefined, out: string) => (time >= (when ?? 0) ? out : '')
    const calls: string[] = []
    const adb: AdbRunner = async (args) => {
      calls.push(args.join(' '))
      const out = args.includes('getprop')
        ? at(ups.bootsAt ?? Number.POSITIVE_INFINITY, '1\n')
        : args.includes('disable-user')
          ? at(ups.disablesAt, `Package ${args.at(-1)} new state: disabled-user\n`)
          : args.at(-1)?.includes('dhcpclient_wifi')
            ? at(ups.stopsAt, 'stopped\n')
            : at(ups.packagesAt, 'package:/x.apk\n')
      return { code: 0, stdout: new TextEncoder().encode(out), stderr: '' }
    }
    const boot = bootAndroid({
      adb,
      go: async () => void calls.push('go'),
      listening: async () => time >= (ups.listensAt ?? Number.POSITIVE_INFINITY),
      clock: { now: () => time, sleep: async (ms) => void (time += ms) },
    })
    return { boot, calls, at: () => time }
  }

  test('lets the emulator start, then starts adb only once the emulator listens', async () => {
    const on = machine({ listensAt: 3000, bootsAt: 9000 })
    await on.boot
    expect(on.calls.slice(0, 2)).toEqual(['go', 'start-server'])
    expect(on.calls[2]).toBe(`-s ${SERIAL} shell pm path android`)
    expect(on.calls.at(-1)).toBe(`-s ${SERIAL} shell getprop sys.boot_completed`)
    expect(on.at()).toBe(9000)
  })

  // A slot has no Bluetooth hardware, and Android's app for it crashes over the app under test.
  test("ends Android's Bluetooth app before Android is up, and asks again until that worked", async () => {
    const on = machine({ listensAt: 0, packagesAt: 4000, disablesAt: 6000, bootsAt: 9000 })
    await on.boot
    const asked = on.calls.filter((call) => call.includes('disable-user'))
    expect(asked.length).toBe(6)
    expect(new Set(asked)).toEqual(
      new Set(
        ['com.google.android.bluetooth', 'com.android.bluetooth'].map(
          (app) => `-s ${SERIAL} shell pm disable-user --user 0 ${app}`,
        ),
      ),
    )
    expect(on.at()).toBe(9000)
  })

  // With two of them the sim may lose its routes for good, and it has no other network.
  test("ends the image's second DHCP client before Android is up, and asks again until that worked", async () => {
    const on = machine({ listensAt: 0, stopsAt: 4000, bootsAt: 9000 })
    await on.boot
    const asked = on.calls.filter((call) => call.includes('dhcpclient_wifi'))
    expect(asked).toHaveLength(5)
    expect(asked[0]).toStartWith(`-s ${SERIAL} shell su 0 sh -c "setprop ctl.stop dhcpclient_wifi;`)
    expect(on.at()).toBe(9000)
  })

  for (const [name, ups] of [
    ['that never listens', {}],
    ['that never boots', { listensAt: 0 }],
  ] as const)
    test(`gives up 5 minutes after it started an emulator ${name}`, async () => {
      const on = machine(ups)
      await expect(on.boot).rejects.toThrow('not up 5 minutes')
      expect(on.at()).toBe(300_000)
    })
})

test('watchProcess resolves when the process of the pid file is gone, or is another one', async () => {
  const file = join(work, 'emulator.pid')
  writeFileSync(file, '4242\n')
  const starts = ['boot:1', 'boot:1', 'boot:1', 'boot:2']
  const asked: number[] = []
  let slept = 0
  await watchProcess(
    file,
    async (pid) => (asked.push(pid), starts.shift() ?? null),
    async () => void slept++,
  )
  expect({ asked: asked.length, slept, pid: asked[0] }).toEqual({ asked: 4, slept: 2, pid: 4242 })
  await watchProcess(
    join(work, 'no-file'),
    async () => 'x',
    async () => undefined,
  )
})

describe("the slot's SDK folder", () => {
  const sdkWith = (packages: ('emulator' | 'platformTools' | 'plain')[]): string => {
    const sdk = mkdtempSync(join(work, 'sdk-'))
    const pins = hostPins()
    for (const name of packages) {
      const pin = name === 'plain' ? pins.images.plain : pins[name]
      mkdirSync(join(sdk, pin.path), { recursive: true })
      writeFileSync(join(sdk, pin.path, '.torq-pin.json'), JSON.stringify({ sha1: pin.sha1 }))
    }
    return sdk
  }

  test('is there only with all three packages', async () => {
    expect(await hostImage(sdkWith(['emulator', 'platformTools', 'plain']))).toBe('plain')
    expect(await hostImage(sdkWith(['emulator', 'plain']))).toBeNull()
    expect(await hostImage(sdkWith(['platformTools', 'plain']))).toBeNull()
    expect(await hostAvd({ HOME: work }, sdkWith(['emulator', 'platformTools']))).toEqual([])
  })

  test('`torq-sim avd` writes the device and gives the emulator its command', async () => {
    const sdk = sdkWith(['emulator', 'platformTools', 'plain'])
    const home = mkdtempSync(join(work, 'emu-'))
    const command = await hostAvd({ HOME: home, SIM_DNS: '9.9.9.9' }, sdk)
    // The variable and the flag belong together: without the other, each leaves the slow renderer.
    expect(command.slice(0, 2)).toEqual(['/usr/bin/env', 'ANDROID_EMU_LAVAPIPE_GL_MODE_LLVMPIPE=1'])
    expect(command[command.indexOf('-gpu') + 1]).toBe('lavapipe')
    expect(command[2]).toBe(join(sdk, 'android/emulator/emulator'))
    expect(command.slice(3, 7)).toEqual(['-avd', 'torq', '-port', '5554'])
    expect(command.slice(-4, -2)).toEqual(['-dns-server', '9.9.9.9'])
    // The program that emulates these is behind the slot's firewall, and the emulator would wait for it.
    expect(command.slice(-2)).toEqual(['-feature', '-BluetoothEmulation,-WiFiPacketStream'])
    const config = await Bun.file(join(home, 'avd/torq.avd/config.ini')).text()
    // Under the SDK folder that `start.sh` makes for the emulator, which has no `android/` in it.
    expect(config).toContain('image.sysdir.1=system-images/android-35/default/x86_64/\n')
    // No more pictures than the live video has.
    expect(config).toContain(`hw.lcd.vsync=${LIVE_ENCODER.maxFps}\n`)
    expect((await hostAvd({ HOME: home }, sdk)).slice(-4, -2)).toEqual(['-dns-server', '1.1.1.1'])
  })
})
