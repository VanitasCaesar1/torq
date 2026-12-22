// For tests of the sim host: a slot that speaks the slot's side over real HTTP and WebSocket and does what the test
// says, and a gate on a clock the test moves, with a client for its API.
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServerWebSocket } from 'bun'
import type { SlotAgent } from '../src/sim/host/slot/agent'
import { runToken, startGate, type Gate, type GateOptions } from '../src/sim/host/gate/main'
import {
  encodePicture,
  encodeSettings,
  encodeShot,
  PROTOCOL,
  type GateMessage,
  type Link,
  type LiveMessage,
  type Picture,
  type Session,
  type SlotMessage,
  type Started,
  type StartOrder,
  type StreamSettings,
} from '../src/sim/host/protocol'
import type { SimResult } from '../src/sim/types'

/** Waits, in real time, until `probe` answers with something. */
export async function until<T>(probe: () => T | Promise<T>, what = 'the condition'): Promise<NonNullable<T>> {
  for (let tries = 0; tries < 600; tries++) {
    const found = await probe()
    if (found) return found as NonNullable<T>
    await Bun.sleep(5)
  }
  throw new Error(`timed out waiting for ${what}`)
}

export const hashOf = (bytes: Uint8Array): string => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

/** Long enough for a few ticks of a test gate, for what must not happen. */
export const settle = (): Promise<void> => Bun.sleep(60)

export const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])

export interface FakeSlot {
  name: string
  url: string
  secret: string
  /** The id of this start. */
  boot: () => string
  /** What it was given since its last start. */
  files: Map<string, Uint8Array>
  order: () => StartOrder | null
  /** `end` messages, of all starts. */
  ends: () => number
  /** What else the gate sent, of all starts. */
  got: Exclude<GateMessage, { t: 'end' }>[]
  /** Whether it answers `stop-agent` at once. */
  obeys: boolean
  /** The answer to `GET /picture`, and how often it was asked. */
  screen: { png: Uint8Array<ArrayBuffer>; asked: number }
  connected: () => boolean
  send: (message: SlotMessage | Record<string, unknown>) => void
  sendRaw: (data: string | Uint8Array<ArrayBuffer>) => void
  shot: (name: string, png?: Uint8Array) => void
  settings: (settings: StreamSettings) => void
  picture: (picture: Picture) => void
  /** Says `hello` again with this state. */
  say: (state: 'no_sdk' | 'booting' | 'ready') => void
  /** As Docker does it: the connection closes, and the next one is a new start. */
  restart: (state?: 'no_sdk' | 'booting' | 'ready') => void
  /** Takes no connection until `back`. */
  away: () => void
  back: () => void
  /** An address in `redirect` is where the slot sends the gate's requests on to. */
  refuse: { files: boolean; start: boolean; redirect: string | null }
  /** agent-device in this slot: the real one of a slot, or a test's own. Without it there is none. */
  agent: Pick<SlotAgent, 'handle' | 'start' | 'stop' | 'free'> | null
  stop: () => Promise<void>
}

export function fakeSlot(name = 'sim-1', first: 'no_sdk' | 'booting' | 'ready' = 'ready'): FakeSlot {
  const secret = `secret-of-${name}-0123456789`
  let state = first
  let starts = 1
  let ends = 0
  let order: StartOrder | null = null
  let socket: ServerWebSocket<undefined> | null = null
  let reachable = true
  const files = new Map<string, Uint8Array>()
  const boot = (): string => `boot-${name}-${String(starts).padStart(10, '0')}`
  const hello = (): void => {
    const message: SlotMessage = {
      t: 'hello',
      protocol: PROTOCOL,
      version: '0.0.0',
      boot: boot(),
      android: '15',
      state,
      lines: [`a line of ${name}`],
    }
    socket?.send(JSON.stringify(message))
  }
  const got: FakeSlot['got'] = []
  const screen: FakeSlot['screen'] = { png: PNG, asked: 0 }
  const refuse: FakeSlot['refuse'] = { files: false, start: false, redirect: null }
  const server = Bun.serve<undefined>({
    hostname: '127.0.0.1',
    port: 0,
    maxRequestBodySize: 500 * 1024 * 1024,
    async fetch(request, serving) {
      if (request.headers.get('authorization') !== `Bearer ${secret}`) return new Response(null, { status: 401 })
      const path = new URL(request.url).pathname
      if (path === '/socket') {
        if (!reachable) return new Response(null, { status: 503 })
        return serving.upgrade(request, { data: undefined }) ? undefined : new Response(null, { status: 400 })
      }
      if (refuse.redirect !== null) return Response.redirect(refuse.redirect, 307)
      if (request.method === 'PUT' && path.startsWith('/files/')) {
        if (refuse.files) return new Response(null, { status: 500 })
        const bytes = new Uint8Array(await request.arrayBuffer())
        if (hashOf(bytes) !== path.slice('/files/'.length)) return new Response(null, { status: 400 })
        files.set(path.slice('/files/'.length), bytes)
        return new Response(null, { status: 204 })
      }
      if (request.method === 'POST' && path === '/start') {
        if (refuse.start) return new Response(null, { status: 500 })
        order = (await request.json()) as StartOrder
        return new Response(null, { status: 204 })
      }
      if (request.method === 'GET' && path === '/picture') {
        screen.asked++
        return new Response(screen.png)
      }
      if (path.startsWith('/agent-device/') && self.agent !== null)
        return self.agent.handle(request, path.slice('/agent-device/'.length))
      return new Response(null, { status: 404 })
    },
    websocket: {
      // A test may send more than a gate has read yet.
      backpressureLimit: 256 * 1024 * 1024,
      open(opened) {
        socket = opened
        hello()
      },
      message(_, data) {
        const message = JSON.parse(String(data)) as GateMessage
        if (message.t === 'end') return void ends++
        got.push(message)
        if (self.agent !== null) {
          if (message.t === 'start-agent') self.agent.start(message.session, (order as StartOrder).build.applicationId)
          if (message.t === 'stop-agent') void self.agent.stop(message.turn)
          if (message.t === 'free-agent') self.agent.free()
        } else if (message.t === 'stop-agent' && self.obeys)
          self.send({ t: 'stopped', turn: message.turn, daemonEnded: false })
      },
      close(closed) {
        if (socket === closed) socket = null
      },
    },
  })
  const self: FakeSlot = {
    name,
    secret,
    got,
    obeys: true,
    agent: null,
    screen,
    url: `http://127.0.0.1:${server.port}`,
    boot,
    files,
    refuse,
    order: () => order,
    ends: () => ends,
    connected: () => socket !== null,
    send: (message) => void socket?.send(JSON.stringify(message)),
    sendRaw: (data) => void socket?.send(data),
    shot: (shot, png = PNG) => void socket?.send(encodeShot(shot, png)),
    settings: (settings) => void socket?.send(encodeSettings(settings)),
    picture: (picture) => void socket?.send(encodePicture(picture)),
    say(next) {
      state = next
      hello()
    },
    restart(next = 'ready') {
      state = next
      starts++
      order = null
      files.clear()
      socket?.close()
      socket = null
    },
    away() {
      reachable = false
      socket?.close()
      socket = null
    },
    back() {
      reachable = true
    },
    stop: () => server.stop(true),
  }
  return self
}

export interface SampleFiles {
  apk: Uint8Array<ArrayBuffer>
  bundle: Uint8Array<ArrayBuffer>
  asset: Uint8Array<ArrayBuffer>
}

export const sampleFiles = (): SampleFiles => ({
  apk: new TextEncoder().encode('an apk'),
  bundle: new TextEncoder().encode('a bundle'),
  asset: new TextEncoder().encode('an asset'),
})

const HEX = (digit: string): string => digit.repeat(64)

export function sampleOrder(files: SampleFiles, changes: Partial<StartOrder> = {}): StartOrder {
  return {
    v: 1,
    app: { name: 'Beagle', framework: 'NitroUI 0.7' },
    build: {
      v: 1,
      appId: 'beagle',
      applicationId: 'com.example.beagle',
      framework: 'nitro-ui',
      frameworkId: HEX('f'),
      abi: 'x86_64',
      apkSha256: hashOf(files.apk),
      commit: null,
      dirty: false,
      codeSha256: HEX('5'),
      versionName: '1.0',
      versionCode: 1,
      publicKey: 'key:abc',
      madeAt: '2026-12-22T00:00:00.000Z',
      torqVersion: '0.6.2',
      apk: hashOf(files.apk),
    },
    update: {
      releaseId: '0193f000-0000-7000-8000-000000000001',
      manifest: '{}',
      signature: 'c2ln',
      bundle: hashOf(files.bundle),
      assets: [{ path: 'images/a.png', sha256: hashOf(files.asset), size: files.asset.length, from: 'update' }],
      frameworkId: HEX('f'),
      codeSha256: HEX('3'),
      assetsSha256: HEX('4'),
    },
    broken: null,
    git: { commit: 'abc123', subject: 'A change', dirty: false },
    nativeCode: 'unknown',
    also: [],
    video: true,
    keep: false,
    ...changes,
  }
}

export function sampleResult(changes: Partial<SimResult> = {}): SimResult {
  return {
    v: 1,
    id: 'x',
    appId: 'beagle',
    result: 'healthy',
    exitCode: 0,
    reason: null,
    explanation: 'The update works.',
    nativeCode: 'unknown',
    attempts: [{ result: 'healthy', reason: null }],
    update: { commit: null, dirty: false, codeSha256: HEX('3'), assetsSha256: null, frameworkId: HEX('f') },
    build: {
      commit: null,
      codeSha256: HEX('5'),
      frameworkId: HEX('f'),
      abi: 'x86_64',
      apkSha256: HEX('a'),
      versionName: '1.0',
      versionCode: 1,
    },
    sim: { kind: 'emulator', api: 35, abi: 'x86_64', image: 'plain', emulator: '37.3.10' },
    timings: { bootMs: null, firstContactMs: 1100, downloadMs: 1, healthyMs: 6349 },
    steps: [{ at: 5, what: 'Installed the sim build', detail: '1.0 (1)' }],
    extras: [],
    then: null,
    files: [],
    session: null,
    startedAt: '2026-12-22T00:00:00.000Z',
    finishedAt: '2026-12-22T00:01:00.000Z',
    ...changes,
  }
}

export interface TestGate {
  url: string
  dataDir: string
  slots: FakeSlot[]
  logs: string[]
  now: () => number
  advance: (ms: number) => void
  freeBytes: (bytes: number) => void
  /** A token made as `torq-sim token` makes it. */
  token: (kind: 'person' | 'agent', name?: string) => Promise<string>
  command: (args: string[]) => Promise<{ code: number; out: unknown }>
  call: (path: string, token?: string | null, init?: RequestInit) => Promise<Response>
  upload: (token: string, bytes: Uint8Array<ArrayBuffer>) => Promise<Response>
  /** Stores the order's files and sends it. */
  order: (token: string, changes?: Partial<StartOrder>) => Promise<Response>
  /** `order`, which must be taken. */
  claim: (token: string, changes?: Partial<StartOrder>) => Promise<Started>
  session: (token: string, id: string) => Promise<Session>
  /** Waits until the session is in this state. */
  reaches: (token: string, id: string, state: Session['state']) => Promise<Session>
  live: (token: string, id: string, query?: string) => LiveSocket
  /** A browser's connection: a cookie, and the `Origin` that a browser sends. `query` is `?v=1` and such. */
  page: (cookie: string | null, id: string, query?: string) => LiveSocket
  /** Goes through a link as the page does it, and returns the cookie. */
  enter: (token: string, id: string, kind: 'w' | 'p') => Promise<string>
  /** Stops the gate and starts another on the same data. */
  restart: () => Promise<void>
  stop: () => Promise<void>
}

export interface Raw {
  /** The status of the answer, or 0 when none came within a second. */
  status: () => Promise<number>
  send: (text: string) => void
  close: () => void
}

/** A request over a bare socket, so a test says how long its body is and holds back what it likes. */
export async function rawRequest(
  url: string,
  path: string,
  headers: Record<string, string>,
  start: string,
  method = 'POST',
): Promise<Raw> {
  const { hostname, port, host } = new URL(url)
  const answered = Promise.withResolvers<number>()
  const socket = await Bun.connect({
    hostname,
    port: Number(port),
    socket: {
      data: (_, data) => answered.resolve(Number(String(data).split(' ')[1])),
      close: () => answered.resolve(0),
    },
  })
  const head = Object.entries({ host, ...headers }).map(([key, value]) => `${key}: ${value}\r\n`)
  socket.write(`${method} ${path} HTTP/1.1\r\n${head.join('')}\r\n${start}`)
  return {
    status: () => Promise.race([answered.promise, Bun.sleep(1000).then(() => 0)]),
    send: (text) => void socket.write(text),
    close: () => void socket.end(),
  }
}

export interface LiveSocket {
  messages: LiveMessage[]
  /** The binary ones. */
  pictures: Uint8Array[]
  closed: () => number | null
  send: (text: string) => void
  close: () => void
}

export async function testGate(options: { slots?: FakeSlot[]; gate?: Partial<GateOptions> } = {}): Promise<TestGate> {
  const dataDir = await mkdtemp(join(tmpdir(), 'torq-gate-'))
  const slots = options.slots ?? [fakeSlot()]
  const logs: string[] = []
  let time = Date.parse('2026-12-22T10:00:00.000Z')
  let free = 100 * 1024 ** 3
  const files = sampleFiles()
  const settings: GateOptions = {
    dataDir,
    name: 'vps',
    pageDir: join(dataDir, 'no-page'),
    origin: null,
    slots: slots.map(({ name, url, secret }) => ({ name, url, secret })),
    hostname: '127.0.0.1',
    port: 0,
    idleMinutes: 30,
    maxMinutes: 120,
    keepDays: 7,
    keepBytes: 10 * 1024 ** 3,
    version: '0.6.2',
    emulator: '37.3.10',
    log: (line) => void logs.push(line),
    now: () => time,
    freeBytes: () => free,
    tickMs: 5,
    reconnectMs: 10,
    ...options.gate,
  }
  let gate: Gate = await startGate(settings)
  const sockets: WebSocket[] = []
  const connect = (id: string, query: string, headers: Record<string, string>): LiveSocket => {
    const socket = new WebSocket(`${test.url.replace('http', 'ws')}/v1/sessions/${id}/live${query}`, { headers })
    socket.binaryType = 'arraybuffer'
    sockets.push(socket)
    const messages: LiveMessage[] = []
    const pictures: Uint8Array[] = []
    let closed: number | null = null
    socket.onmessage = ({ data }) => {
      if (data instanceof ArrayBuffer) pictures.push(new Uint8Array(data))
      else messages.push(JSON.parse(String(data)) as LiveMessage)
    }
    socket.onclose = (event) => void (closed = event.code)
    return {
      messages,
      pictures,
      closed: () => closed,
      send: (text) => socket.send(text),
      close: () => socket.close(),
    }
  }

  const test: TestGate = {
    url: `http://127.0.0.1:${gate.port}`,
    dataDir,
    slots,
    logs,
    now: () => time,
    advance: (ms) => void (time += ms),
    freeBytes: (bytes) => void (free = bytes),
    async command(args) {
      const lines: string[] = []
      const code = await runToken(args, (line) => lines.push(line), dataDir)
      if (lines.length !== 1) throw new Error(`torq-sim token printed ${lines.length} lines`)
      return { code, out: JSON.parse(lines[0] as string) }
    },
    async token(kind, name) {
      const { out } = await test.command(['--kind', kind, ...(name === undefined ? [] : ['--name', name])])
      return (out as { token: string }).token
    },
    call(path, token = null, init = {}) {
      const headers = new Headers(init.headers)
      if (token !== null) headers.set('authorization', `Bearer ${token}`)
      return fetch(`${test.url}${path}`, { ...init, headers })
    },
    upload: (token, bytes) => test.call(`/v1/files/${hashOf(bytes)}`, token, { method: 'PUT', body: bytes }),
    async order(token, changes) {
      for (const bytes of [files.apk, files.bundle, files.asset]) await test.upload(token, bytes)
      return test.call('/v1/sessions', token, { method: 'POST', body: JSON.stringify(sampleOrder(files, changes)) })
    },
    async claim(token, changes) {
      const answer = await test.order(token, changes)
      if (answer.status !== 201) throw new Error(`the order was refused: ${answer.status} ${await answer.text()}`)
      return (await answer.json()) as Started
    },
    async session(token, id) {
      return (await (await test.call(`/v1/sessions/${id}`, token)).json()) as Session
    },
    reaches: (token, id, state) =>
      until(async () => {
        const session = await test.session(token, id)
        return session.state === state ? session : null
      }, `the session to be ${state}`),
    live: (token, id, query = '') => connect(id, query, { authorization: `Bearer ${token}` }),
    page: (cookie, id, query = '') => connect(id, query, { origin: test.url, ...(cookie === null ? {} : { cookie }) }),
    async enter(token, id, kind) {
      const made = await test.call(`/v1/sessions/${id}/links`, token, {
        method: 'POST',
        body: JSON.stringify({ kind }),
      })
      const { url } = (await made.json()) as Link
      const body = JSON.stringify({ session: id, secret: new URL(url).hash.slice(1) })
      const answer = await test.call('/v1/enter', null, { method: 'POST', body, headers: { origin: test.url } })
      const cookie = answer.headers.get('set-cookie')?.split(';')[0]
      if (cookie === undefined) throw new Error(`the link was refused: ${answer.status} ${await answer.text()}`)
      return cookie
    },
    async restart() {
      await gate.stop()
      gate = await startGate(settings)
      test.url = `http://127.0.0.1:${gate.port}`
    },
    async stop() {
      for (const socket of sockets) socket.close()
      await gate.stop()
      for (const slot of slots) await slot.stop()
    },
  }
  return test
}

/** The slot has the order: every file came, and the check or the app is under way. */
export const ordered = (slot: FakeSlot): Promise<StartOrder> => until(() => slot.order(), 'the slot to get the order')
