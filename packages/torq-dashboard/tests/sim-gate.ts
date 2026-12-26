/**
 * A small stand-in for a sim host's gate, for tests/sim.spec.ts: it serves the built live page under the design's
 * policy and plays the recorded stream of a real sim. The session's id picks the state the page is in.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import type { ServerWebSocket } from 'bun'
import {
  encodePicture,
  encodeSettings,
  FIRST_SETTINGS,
  parsePageMessage,
  type ControlState,
  type LiveMessage,
  type Mark,
  type Session,
} from '../../torq-cli/src/sim/host/protocol'
import { StreamReader } from '../../torq-cli/src/sim/scrcpy/packets'
import type { SimResult } from '../../torq-cli/src/sim/types'

const root = join(import.meta.dir, '..')
const PORT = Number(process.env.TORQ_SIM_PORT ?? 5473)

// The server's build makes this page too, so a run that made it first (TORQ_SCREENS_NO_BUILD) has it.
if (!process.env.TORQ_SCREENS_NO_BUILD) {
  const built = spawnSync('bunx', ['vite', 'build', '-c', 'vite.sim.config.ts'], { cwd: root, stdio: 'inherit' })
  if (built.status !== 0) process.exit(1)
}

/** One part of the recording, its settings and pictures: the first is upright, the second on its side. */
function recorded(part: number): Uint8Array<ArrayBuffer>[] {
  const stream = readFileSync(join(root, '../torq-cli/test/fixtures/sim/turned.scrcpy'))
  const messages: Uint8Array<ArrayBuffer>[] = []
  let size = { width: 0, height: 0 }
  let parts = -1
  for (const item of new StreamReader().feed(stream)) {
    if (item.kind === 'session') {
      if (++parts > part) break
      size = item
    } else if (parts < part) continue
    else if (item.config) messages.push(encodeSettings({ width: size.width, height: size.height, config: item.data }))
    else messages.push(encodePicture({ key: item.key, ptsUs: item.ptsUs as number, data: item.data }))
  }
  return messages
}
const STREAM = recorded(0)
const SIDEWAYS = recorded(1)

/** A plain screenshot: bands of blue, as a PNG. */
function png(width: number, height: number): Buffer {
  const rows = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) rows.set([40, 90 + ((y >> 5) % 4) * 30, 160], y * (width * 3 + 1) + 1 + x * 3)
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length)
    body.copy(out, 4)
    out.writeUInt32BE(crc32(body), body.length + 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header.set([8, 2, 0, 0, 0], 8)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
const SHOT = png(360, 760)

const HASH = 'a'.repeat(64)

const EXPLAINED = {
  healthy: 'The update works.',
  rolled_back: 'The update threw an error, and Torq went back to the code before it.',
  broken_before_update: 'The app as built died before Torq could publish the update, so the update was not tried.',
}

function result(name: keyof typeof EXPLAINED): SimResult {
  const healthy = name === 'healthy'
  return {
    v: 1,
    id: 'x',
    appId: 'tidewater',
    result: name,
    exitCode: healthy ? 0 : 2,
    reason: healthy ? null : 'js_error',
    explanation: EXPLAINED[name],
    nativeCode: 'same',
    attempts: [],
    update: { commit: null, dirty: false, codeSha256: HASH, assetsSha256: null, frameworkId: HASH },
    build: {
      commit: null,
      codeSha256: HASH,
      frameworkId: HASH,
      abi: 'x86_64',
      apkSha256: HASH,
      versionName: '1.0',
      versionCode: 1,
    },
    sim: null,
    timings: { bootMs: null, firstContactMs: 1100, downloadMs: 1, healthyMs: healthy ? 6900 : null },
    steps: [],
    extras: [],
    then: null,
    files: [],
    session: null,
    startedAt: '2026-12-22T15:00:00.000Z',
    finishedAt: '2026-12-22T15:00:52.000Z',
  }
}

type Step = [seconds: number, kind: Mark['kind'], text: string, tone?: Mark['tone']]
const marksOf = (steps: Step[]): Mark[] =>
  steps.map(([seconds, kind, text, tone = null], index) => ({ n: index + 1, at: seconds * 1000, kind, text, tone }))

const CHECKED: Step[] = [
  [6, 'step', 'Installed the sim build: 1.0 (1)'],
  [9, 'shot', 'As built'],
  [21, 'step', 'The app downloaded the update'],
  [31, 'step', 'Opened the app, launch 2 of at most 3'],
]
const HEALTHY: Step[] = [...CHECKED, [38, 'step', 'Healthy', 'good']]
const AGENT: Step[] = [...HEALTHY, [55, 'agent', 'snapshot -i'], [89, 'agent', 'press "See the week"']]

const LINE = (time: string, level: string, text: string): string =>
  `12-22 ${time}.000 4312 4330 ${level} ReactNativeJS: ${text}`
const LOG = [
  LINE('16:08:31', 'I', 'Torq: running 01KD3VQ8'),
  LINE('16:08:32', 'I', 'tides: loaded 14 entries for porthleven'),
  LINE('16:08:38', 'I', 'Torq: 01KD3VQ8 is healthy'),
  LINE('16:09:57', 'I', 'nav: Home to Spots'),
  LINE('16:10:58', 'W', 'slow frame, 41 ms in WeekRow'),
]
const BROKEN = [
  LINE('16:08:31', 'I', 'Torq: running 01KD3VQ8'),
  LINE('16:08:32', 'E', "TypeError: undefined is not an object (evaluating 'tide.days.length')"),
  LINE('16:08:32', 'E', 'at WeekRow (src/week/row.tsx:41)'),
  LINE('16:08:33', 'I', 'Torq: 01KD3VQ8 failed, back to the code in the build'),
]

interface Scene {
  state: Session['state']
  /** How long the session has had its slot. */
  seconds: number
  may?: 'watch' | 'control'
  control?: ControlState['by']
  marks: Step[]
  log?: string[]
  result?: SimResult
  watchers?: number
  sideways?: boolean
}

const SCENES: Record<string, Scene> = {
  agnt: { state: 'open', seconds: 134, control: 'agent', marks: AGENT, result: result('healthy'), watchers: 2 },
  drvr: { state: 'open', seconds: 150, control: 'agent', marks: AGENT, result: result('healthy') },
  chck: { state: 'checking', seconds: 34, marks: CHECKED },
  wtch: { state: 'open', seconds: 134, may: 'watch', control: 'agent', marks: AGENT, result: result('healthy') },
  back: {
    state: 'open',
    seconds: 84,
    control: 'agent',
    marks: [...CHECKED, [44, 'step', 'Rolled back', 'bad'], [62, 'agent', 'snapshot -i']],
    log: BROKEN,
    result: result('rolled_back'),
  },
  lost: { state: 'open', seconds: 134, control: 'agent', marks: AGENT, result: result('healthy') },
  brkn: {
    state: 'open',
    seconds: 84,
    control: 'agent',
    marks: [...CHECKED, [44, 'step', 'The app was broken before the update', 'bad']],
    result: result('broken_before_update'),
  },
  wide: { state: 'open', seconds: 134, control: 'agent', marks: AGENT, result: result('healthy'), sideways: true },
  // A gate that takes the connection and then says nothing.
  mute: { state: 'open', seconds: 1, marks: [] },
  strt: { state: 'starting', seconds: 12, marks: [], log: [] },
  endd: { state: 'ended', seconds: 840, marks: HEALTHY, result: result('healthy') },
  shrt: { state: 'open', seconds: 6900, control: 'nobody', marks: HEALTHY, result: result('healthy') },
}

function sessionOf(id: string, scene: Scene): Session {
  const created = Date.now() - scene.seconds * 1000
  const ended = scene.state === 'ended'
  return {
    id,
    host: 'vps',
    kind: 'check',
    state: scene.state,
    slot: 'sim-1',
    app: { applicationId: 'app.tidewater', name: 'Tidewater', versionName: '1.0', framework: 'React Native 0.89' },
    android: scene.state === 'starting' ? null : '15',
    update: { releaseId: '01KD3VQ8-aaaa', commit: '4e1c9f2aa', subject: 'Week view', dirty: false },
    startedBy: 'owner@laptop',
    watchers: scene.watchers ?? 0,
    createdAt: new Date(created).toISOString(),
    endsAt: ended ? null : new Date(created + 7_200_000).toISOString(),
    endedAt: ended ? new Date().toISOString() : null,
    endedBy: ended ? 'stopped' : null,
    message: null,
    result: scene.result ?? null,
    evidenceUntil: '2026-12-29T15:00:00.000Z',
  }
}

interface Data {
  id: string
  /** Its connection says nothing more, and does not close. */
  silent?: boolean
}

/** What pages sent, by session, and how often each connected. */
let received: Record<string, unknown[]> = {}
let connections: Record<string, number> = {}
const sockets = new Set<ServerWebSocket<Data>>()
/** The sessions a page has taken over, so that its next connection is told it still drives. */
const taken = new Set<string>()
/** While set, no new connection is taken. */
let away = false

const say = (socket: ServerWebSocket<Data>, message: LiveMessage): void => {
  socket.send(JSON.stringify(message))
}

const POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' blob: data:",
  "media-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
].join('; ')
const HEADERS = {
  'content-security-policy': POLICY,
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
}

Bun.serve<Data>({
  port: PORT,
  async fetch(request, server) {
    const { pathname } = new URL(request.url)
    if (pathname === '/v1/health') return Response.json({ protocol: 1, version: 'test' })
    if (pathname === '/_test/reset') {
      received = {}
      connections = {}
      taken.clear()
      away = false
      return Response.json({})
    }
    if (pathname === '/_test/received') return Response.json({ received, connections })
    if (pathname === '/_test/away') {
      away = new URL(request.url).searchParams.get('on') === '1'
      return Response.json({})
    }
    // Every connection goes silent without closing, as when a network drops, and no new one is taken.
    if (pathname === '/_test/silent') {
      away = true
      for (const socket of sockets) socket.data.silent = true
      return Response.json({})
    }
    if (pathname === '/_test/say' && request.method === 'POST') {
      const message = (await request.json()) as LiveMessage
      for (const socket of sockets) say(socket, message)
      return Response.json({})
    }
    if (pathname === '/v1/enter') {
      const { secret } = (await request.json()) as { secret: string }
      if (secret.startsWith('w.used'))
        return Response.json({ error: { code: 'bad_link', message: 'used' } }, { status: 401 })
      return Response.json({})
    }
    const [, id, rest] = /^\/v1\/sessions\/([0-9a-z]{4})(?:\/(.*))?$/.exec(pathname) ?? []
    if (id !== undefined) {
      if (rest === 'live') {
        connections[id] = (connections[id] ?? 0) + 1
        // The connection of the `lost` scene breaks once and is not taken again.
        if (away || (id === 'lost' && connections[id] > 1)) return new Response('away', { status: 503 })
        return server.upgrade(request, { data: { id } }) ? undefined : new Response(null, { status: 400 })
      }
      if (rest === 'picture' || rest?.startsWith('shots/'))
        return new Response(new Uint8Array(SHOT), { headers: { 'content-type': 'image/png' } })
      if (rest === 'links') return Response.json({ url: `http://localhost:${PORT}/s/${id}#w.shared`, expiresAt: '' })
      if (rest === 'report') return Response.json({ url: `http://localhost:${PORT}/v1/health` })
      if (rest === undefined && request.method === 'DELETE') {
        received[id] = [...(received[id] ?? []), 'stop']
        return Response.json({})
      }
      return new Response(null, { status: 404 })
    }
    const file = pathname.startsWith('/s/') ? '/index.html' : pathname
    if (!/^\/(index\.html|assets\/[A-Za-z0-9._-]+)$/.test(file)) return new Response(null, { status: 404 })
    const body = Bun.file(join(root, 'dist-sim', file))
    return (await body.exists()) ? new Response(body, { headers: HEADERS }) : new Response(null, { status: 404 })
  },
  websocket: {
    open(socket) {
      const { id } = socket.data
      const scene = SCENES[id]
      // A link that has ended.
      if (scene === undefined) return socket.close(id === 'full' ? 4408 : 4401, '10 people are watching already')
      sockets.add(socket)
      if (id === 'mute') return
      const may = scene.may ?? 'control'
      say(socket, {
        t: 'hello',
        session: sessionOf(id, scene),
        you: { view: 'v', may },
        control: taken.has(id)
          ? { by: 'person', you: true, stopping: false }
          : { by: scene.control ?? 'nobody', you: false, stopping: false },
        settings: FIRST_SETTINGS,
        marks: marksOf(scene.marks),
        shots: scene.marks.length > 0 ? ['baseline'] : [],
        log: may === 'watch' ? null : (scene.log ?? LOG),
        now: Date.now(),
      })
      if (scene.state === 'ended') return socket.close(1000)
      if (scene.state !== 'starting')
        for (const message of scene.sideways ? SIDEWAYS : STREAM) socket.sendBinary(message)
      if (id === 'lost') setTimeout(() => socket.close(1011), 700)
    },
    message(socket, raw) {
      const message = parsePageMessage(String(raw))
      const { id } = socket.data
      received[id] = [...(received[id] ?? []), message]
      if (message.t === 'take') {
        taken.add(id)
        say(socket, { t: 'control', by: 'person', you: true, stopping: true })
        setTimeout(() => say(socket, { t: 'control', by: 'person', you: true, stopping: false }), 200)
      } else if (message.t === 'give') {
        taken.delete(id)
        say(socket, { t: 'control', by: 'nobody', you: false, stopping: false })
      } else if (message.t === 'setting') say(socket, message)
      else if (message.t === 'touch' && message.phase === 'down')
        say(socket, { t: 'touch', x: message.x, y: message.y, by: 'person' })
    },
    close(socket) {
      sockets.delete(socket)
    },
  },
})
// As often as the gate sends it to a person who drives.
setInterval(() => {
  for (const socket of sockets) if (socket.data.id !== 'mute' && !socket.data.silent) say(socket, { t: 'beat' })
}, 5000)
console.log(`sim gate stand-in on http://localhost:${PORT}`)
