// `torq sim check --host` from end to end with real parts: the CLI, the gate and a slot, over loopback HTTP and
// WebSockets. Only Android is simulated (`sim-fake.ts`). What is looked for here is what no part's own test can see.
import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256Hex } from 'torq-protocol'
import type { MoveServerConfig, RunningMoveServer, StartServer } from '../src/commands/move-server'
import { HostClient } from '../src/sim/host/client'
import { runToken, startGate, type Gate } from '../src/sim/host/gate/main'
import { saveHost } from '../src/sim/host/hosts'
import type { Mark, Session, SlotMessage, StartOrder } from '../src/sim/host/protocol'
import { startSlot, type Slot } from '../src/sim/host/slot/main'
import { SERIAL } from '../src/sim/host/slot/run'
import { StreamReader } from '../src/sim/scrcpy/packets'
import type { SimResult } from '../src/sim/types'
import { APP_ID, PACKAGE, project, torq, world, type World } from './host-cli-helpers'
import { until } from './host-gate-fake'
import { FakeStreams } from './host-video-fake'
import { fakeRnDeps, hermesBytes, RN_ID } from './rn-helpers'
import { FakeSim, type FakeApp } from './sim-fake'

const SERVER = join(import.meta.dir, '../../torq-server')
const SECRET = 'the-secret-of-this-slot-0123456789'
const PICTURE = 'a picture'
const VECTOR = '<vector>only the APK holds this</vector>'

let startServer: StartServer
let servers = 0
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
})

const stops: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop()
  expect(servers).toBe(0)
})

// ---- The host -------------------------------------------------------------------------------------------------------

/** Streams that send real pictures of one size, which the gate can record. */
function recorded(): FakeStreams {
  const items = new StreamReader().feed(readFileSync(join(import.meta.dir, 'fixtures/sim/turned.scrcpy')))
  const turn = items.findIndex((item, index) => index > 0 && item.kind === 'session')
  const streams = new FakeStreams()
  streams.first = () => items.slice(0, turn)
  return streams
}

/** A slot that is started again when it ends, as Docker does it, with a new sim and an empty folder each time. */
async function box(app: Partial<FakeApp>) {
  const root = mkdtempSync(join(tmpdir(), 'torq-host-box-'))
  const made = { port: 0, sims: [] as FakeSim[], dirs: [] as string[], lines: [] as string[] }
  let current: Slot
  let stopped = false
  const start = async (): Promise<void> => {
    const sim = new FakeSim(SERIAL, {
      applicationId: PACKAGE,
      appId: APP_ID,
      frameworkId: RN_ID,
      framework: 'react-native',
      update: 'ok',
      ...app,
    })
    const dir = join(root, String(made.dirs.length))
    made.sims.push(sim)
    made.dirs.push(dir)
    current = await startSlot({
      secret: SECRET,
      hostname: '127.0.0.1',
      port: made.port,
      dir,
      version: 'test',
      adb: sim.program,
      boot: async () => {},
      emulatorEnded: () => new Promise<void>(() => {}),
      image: async () => 'google_apis',
      files: { bunFile: 'unused', migrationsDir: join(SERVER, 'migrations'), assetsDir: SERVER },
      startServer,
      startVideo: recorded().start,
      startDaemon: () => Promise.reject(new Error('no agent-device here')),
      clock: sim.clock,
      log: (line) => made.lines.push(line),
    })
    made.port = current.port
    void current.ended.then(() => (stopped ? undefined : start()))
  }
  await start()
  stops.push(async () => {
    stopped = true
    await current.stop()
    rmSync(root, { recursive: true, force: true })
  })
  return made
}

/** Every message the gate gets from a slot, as it came. */
function tap(port: number): SlotMessage[] {
  const messages: SlotMessage[] = []
  const Real = globalThis.WebSocket
  globalThis.WebSocket = class extends Real {
    constructor(url: string | URL, options?: never) {
      super(url, options)
      if (String(url) === `ws://127.0.0.1:${port}/socket`)
        this.addEventListener('message', ({ data }) => {
          if (typeof data === 'string') messages.push(JSON.parse(data) as SlotMessage)
        })
    }
  } as typeof WebSocket
  stops.push(() => void (globalThis.WebSocket = Real))
  return messages
}

async function host(app: Partial<FakeApp> = {}) {
  const slot = await box(app)
  const heard = tap(slot.port)
  const dataDir = mkdtempSync(join(tmpdir(), 'torq-host-gate-'))
  const logs: string[] = []
  const gate: Gate = await startGate({
    dataDir,
    name: 'vps',
    pageDir: join(dataDir, 'no-page'),
    origin: null,
    slots: [{ name: 'sim-1', url: `http://127.0.0.1:${slot.port}`, secret: SECRET }],
    hostname: '127.0.0.1',
    port: 0,
    idleMinutes: 30,
    maxMinutes: 120,
    keepDays: 7,
    keepBytes: 10 * 1024 ** 3,
    version: 'test',
    emulator: '37.3.10',
    log: (line) => logs.push(line),
    freeBytes: () => 100 * 1024 ** 3,
    tickMs: 5,
    reconnectMs: 10,
  })
  stops.push(async () => {
    await gate.stop()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const printed: string[] = []
  await runToken(['--kind', 'person', '--name', 'me@laptop'], (line) => printed.push(line), dataDir)
  const { token } = JSON.parse(printed[0] as string) as { token: string }
  const url = `http://127.0.0.1:${gate.port}`
  return { url, token, dataDir, logs, slot, heard, client: new HostClient(url, token) }
}

type Host = Awaited<ReturnType<typeof host>>

// ---- The developer --------------------------------------------------------------------------------------------------

/** A checkout whose update has a picture to send and an `.xml` file that only the APK holds. */
async function developer(on: Host, maps?: { map: string; hermes: string }) {
  const p = await project(on)
  await saveHost(p.root, 'vps', { url: on.url, token: on.token, tokenName: 'me@laptop' })
  const clock: World = world()
  clock.rnBuild = fakeRnDeps({
    bundle: async (command) => {
      mkdirSync(join(command.tmp, 'assets/drawable-mdpi'), { recursive: true })
      mkdirSync(join(command.tmp, 'assets/drawable'), { recursive: true })
      writeFileSync(join(command.tmp, 'assets/drawable-mdpi/logo.png'), PICTURE)
      writeFileSync(join(command.tmp, 'assets/drawable/Icon.xml'), VECTOR)
      return { code: 'globalThis.__torqClient = {}\n', map: maps?.map ?? '{}', assetsDir: join(command.tmp, 'assets') }
    },
    ...(maps === undefined ? {} : { compile: async () => ({ bytecode: hermesBytes(), map: maps.hermes }) }),
  }).deps
  const sim = (...argv: string[]) => torq(p.root, ['sim', ...argv], clock)
  const check = (...argv: string[]) =>
    sim('check', '--host', 'vps', '--build', 'simbuild', '--out', 'evidence', '--json', ...argv)
  return { ...p, sim, check }
}

const read = (...path: string[]): string => readFileSync(join(...path), 'utf8')
const tapeOf = (on: Host, id: string): Mark[] =>
  read(on.dataDir, 'evidence', id, 'tape.jsonl')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Mark)

const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((name) => join(dir, name))
    .filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile() === true)

/** The token and the key of the sim build are in no file of the gate's or the evidence, and in nothing printed. */
function expectNoSecrets(on: Host, privateKey: string, printed: string[], folders: string[]): void {
  const secrets = [on.token, ...privateKey.split('\n').filter((line) => line.length > 30 && !line.startsWith('-'))]
  expect(secrets.length).toBeGreaterThan(1)
  const texts = [...printed, ...on.logs, ...on.slot.lines]
  for (const folder of [on.dataDir, ...on.slot.dirs, ...folders])
    for (const file of filesUnder(folder)) texts.push(read(file))
  const all = texts.join('\n')
  for (const secret of [...secrets, 'PRIVATE KEY', SECRET]) expect(all.includes(secret)).toBe(false)
}

/** What the slot said the result was, with what the gate alone knows put in. */
function expectSlotsResult(on: Host, result: SimResult): void {
  const said = on.heard.filter((message) => message.t === 'result').at(-1)
  if (said?.t !== 'result') throw new Error('the slot sent no result')
  const id = result.session?.id as string
  const session = { host: 'vps', id, watchUrl: expect.stringContaining(`/s/${id}#w.`) }
  expect(result).toEqual({ ...said.result, id, session, files: result.files } as SimResult)
}

/** As the gate keeps it: without the link, whose secret is the developer's. */
const kept = (result: SimResult): SimResult => ({
  ...result,
  session: result.session === null ? null : { ...result.session, watchUrl: null },
})

/** Standard error has the tape's marks, each once and in its order. */
function expectMarks(on: Host, id: string, err: string): void {
  const marks = tapeOf(on, id).map((mark) => mark.text)
  expect(marks.length).toBeGreaterThan(3)
  const lines = err.split('\n')
  const [name, link] = [lines.indexOf(`Sim vps/${id}`), lines.findIndex((line) => line.startsWith('Watch it: '))]
  expect(link).toBe(name + 1)
  const after = lines.slice(link + 1)
  expect(after.slice(0, marks.length)).toEqual(marks)
  for (const extra of after.slice(marks.length)) expect(marks).not.toContain(extra)
}

// ---- The checks -----------------------------------------------------------------------------------------------------

describe('torq sim check --host, with a real gate and slot', () => {
  test('a healthy update, with a picture that is sent and an .xml file that only the APK holds', async () => {
    const on = await host()
    const dev = await developer(on)
    // With the safety net, so a second package crosses both hops.
    const ran = await dev.check('--also', 'safety-net')
    expect(ran.code).toBe(0)
    const result = JSON.parse(ran.out) as SimResult
    expect(result).toMatchObject({ result: 'healthy', exitCode: 0, nativeCode: 'same' })
    expect(result.extras).toMatchObject([{ name: 'safety-net', passed: true }])
    const id = result.session?.id as string
    expectSlotsResult(on, result)

    const out = join(dev.root, 'evidence')
    expect(JSON.parse(read(out, 'result.json'))).toEqual(result)
    expect(await on.client.session(id)).toMatchObject({ state: 'ended', endedBy: 'finished', result: kept(result) })
    for (const file of result.files) expect([file, existsSync(join(out, file))]).toEqual([file, true])
    for (const file of ['report.html', 'summary.md', 'app.log', 'shots/baseline.png', 'shots/after-update.png'])
      expect(result.files).toContain(file)
    expect(read(out, 'app.log')).toContain('Running "Shop" with token=***')
    expect(read(out, 'app.log')).toBe(read(on.slot.dirs[0] as string, 'check/app.log'))
    expectMarks(on, id, ran.err)

    // The picture went to the host. The .xml file did not, and the slot still made the update's asset list.
    const [picture, vector] = await Promise.all([PICTURE, VECTOR].map((t) => sha256Hex(new TextEncoder().encode(t))))
    expect(await on.client.hasFile(picture as string)).toBe(true)
    expect(await on.client.hasFile(vector as string)).toBe(false)
    expectNoSecrets(on, dev.info.privateKey, [ran.out, ran.err], [out])
  })

  test('a rolled-back update exits 2, with the crash record', async () => {
    const on = await host({ update: 'crashes' })
    const dev = await developer(on)
    const ran = await dev.check()
    expect(ran.code).toBe(2)
    const result = JSON.parse(ran.out) as SimResult
    expect(result).toMatchObject({ result: 'rolled_back', reason: 'not_marked' })
    expectSlotsResult(on, result)
    expect(result.files).toContain('crash.txt')
    expect(read(dev.root, 'evidence/crash.txt')).toContain('SIGABRT')
    expectMarks(on, result.session?.id as string, ran.err)
    expectNoSecrets(on, dev.info.privateKey, [ran.out, ran.err], [join(dev.root, 'evidence')])
  })

  test('the host says places in the compiled code, and this machine says which lines they are', async () => {
    const on = await host({ update: 'throws', error: null, places: '3204' })
    const maps = join(import.meta.dir, 'fixtures/maps')
    const dev = await developer(on, { map: read(maps, 'app.map.json'), hermes: read(maps, 'main.hbc.map') })
    const ran = await dev.check()
    expect(ran.code).toBe(2)
    const result = JSON.parse(ran.out) as SimResult
    expect(result.explanation).toEndWith('The error came from src/cart.ts:7:37.')
    expect(read(dev.root, 'evidence/summary.md')).toContain('src/cart.ts:7:37')
    // The source map did not go to the host, nor did what it says.
    for (const folder of [on.dataDir, ...on.slot.dirs])
      for (const file of filesUnder(folder)) expect([file, read(file).includes('cart.ts')]).toEqual([file, false])
  })

  test('--keep leaves a session that list shows, files downloads and stop ends', async () => {
    const on = await host()
    const dev = await developer(on)
    const ran = await dev.check('--keep')
    expect(ran.code).toBe(0)
    const result = JSON.parse(ran.out) as SimResult
    const id = result.session?.id as string
    expectSlotsResult(on, result)
    expectMarks(on, id, ran.err)
    expect(ran.err).toContain(`The sim stays open as vps/${id} until`)
    expect(await on.client.session(id)).toMatchObject({ state: 'open', result: kept(result) })
    expect(on.slot.sims[0]?.installed).not.toBeNull()

    expect((await dev.sim('list')).out).toContain(`vps/${id}  open`)
    const got = await dev.sim('files', id)
    expect(got.code).toBe(0)
    const dir = join(dev.root, `.torq/sim/runs/vps-${id}`)
    for (const file of ['session.json', 'tape.jsonl', 'app.log', 'check/report.html', 'check/shots/baseline.png'])
      expect([file, existsSync(join(dir, file))]).toEqual([file, true])
    expect(JSON.parse(read(dir, 'check/result.json'))).toEqual(kept(result))

    const stopped = await dev.sim('stop', `vps/${id}`)
    expect(stopped.out).toBe(`Stopped vps/${id}`)
    expect(await on.client.session(id)).toMatchObject({ state: 'ended', endedBy: 'stopped', result: kept(result) })
    expect((await dev.sim('list')).out).toContain('vps  no open session')
    // The slot is another start after it.
    await until(() => on.slot.sims.length === 2, 'the slot to start again')
    const printed = [ran.out, ran.err, got.out, got.err, stopped.out, stopped.err]
    expectNoSecrets(on, dev.info.privateKey, printed, [dir, join(dev.root, 'evidence')])
  })

  test('a second check of the same token replaces the open session', async () => {
    const on = await host()
    const dev = await developer(on)
    const first = JSON.parse((await dev.check('--keep')).out) as SimResult
    const old = first.session?.id as string
    const ran = await dev.check()
    expect(ran.code).toBe(0)
    const result = JSON.parse(ran.out) as SimResult
    expect(result.result).toBe('healthy')
    expect(result.session?.id).not.toBe(old)
    expect(ran.err).toContain(`Your session vps/${old} made room`)
    expectSlotsResult(on, result)
    expectMarks(on, result.session?.id as string, ran.err)
    expect(await on.client.session(old)).toMatchObject({ state: 'ended', endedBy: 'replaced', result: kept(first) })
    expect(on.slot.sims.filter((sim) => sim.installs > 0)).toHaveLength(2)
  })

  test('an order without an update ends open, with the app there', async () => {
    const on = await host()
    const dev = await developer(on)
    const { privateKey: _, ...info } = dev.info
    const apk = await Bun.file(join(dev.buildDir, 'app.apk')).bytes()
    await on.client.putFile(info.apkSha256, apk)
    const order: StartOrder = {
      v: 1,
      app: { name: 'Shop', framework: 'React Native 0.89' },
      build: { ...info, apk: info.apkSha256 },
      update: null,
      broken: null,
      git: { commit: null, subject: null, dirty: false },
      nativeCode: 'unknown',
      also: [],
      video: true,
      keep: false,
    }
    const { session } = await on.client.start(order)
    expect(session).toMatchObject({ kind: 'open', update: null })
    const open = await until<Session | null>(async () => {
      const now = await on.client.session(session.id)
      return now.state === 'open' ? now : null
    }, 'the session to be open')
    expect(open).toMatchObject({ result: null, android: '15' })
    const [sim] = on.slot.sims
    expect(sim?.installed).not.toBeNull()
    expect(sim?.launches).toBe(1)
    await on.client.end(session.id)
    expect(await on.client.session(session.id)).toMatchObject({ state: 'ended', endedBy: 'stopped', result: null })
  })
})
