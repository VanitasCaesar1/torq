// The CLI against a gate that is written here, after protocol.ts: `torq sim check --host` and the commands beside it.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256Hex } from 'torq-protocol'
import { realCliDeps } from '../src/cli'
import { checkFileName, evidenceFileName, follow, HostClient } from '../src/sim/host/client'
import { readHosts, remoteArgs, saveHost } from '../src/sim/host/hosts'
import { LIMITS, parseStartOrder, type Mark, type Session, type StartOrder } from '../src/sim/host/protocol'
import type { SimResult } from '../src/sim/types'
import { PACKAGE, project, TOKEN, torq, world, type World, forwards, keeperAt } from './host-cli-helpers'
import { makeRnApp } from './rn-helpers'

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const stops: (() => void)[] = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
})

// ---- The fake gate ------------------------------------------------------------------------------------------------

interface Gate {
  url: string
  protocol: number
  /** Every request, as `METHOD path`. */
  asked: string[]
  origins: string[]
  stored: Map<string, Uint8Array>
  orders: StartOrder[]
  sessions: Map<string, Session>
  /** Refusals of `POST /v1/sessions` before one is taken. */
  busy: number
  /** Orders refused as too many before that. */
  tooMany: number
  uploadsRefused: number
  replaced: string | null
  noSim: boolean
  /** What the check comes to. Null leaves the session checking. */
  outcome: ((order: StartOrder, id: string) => Partial<Session>) | null
  marks: Mark[]
  /** Close the live connection after the first mark, once. */
  drop: boolean
  files: Map<string, string | Uint8Array>
  /** What the host's list says about a video, which may be anything. */
  moments: Map<string, object>
  /** How many of the next requests for a `METHOD path` get a 502. */
  fail: Map<string, number>
  /** The next order is taken and its answer is lost. */
  lose: boolean
  /** Live sockets that are open. */
  sockets: number
  /** Makes links. */
  links: boolean
  /** A person drives, so a session ends only with `force`. */
  driven: boolean
  memoryBytes?: number
  /** What `/v1/host` says the token is. An older host says nothing. */
  tokenKind?: 'person' | 'agent'
}

const resultOf = (order: StartOrder, id: string, more: Partial<SimResult> = {}): SimResult => ({
  v: 1,
  id,
  appId: order.build.appId,
  result: 'healthy',
  exitCode: 0,
  reason: null,
  explanation: 'The update ran on this build and passed its health window.',
  nativeCode: order.nativeCode,
  attempts: [{ result: 'healthy', reason: null }],
  update: {
    commit: null,
    dirty: false,
    codeSha256: order.update?.codeSha256 as string,
    assetsSha256: order.update?.assetsSha256 ?? null,
    frameworkId: order.build.frameworkId,
  },
  build: {
    commit: null,
    codeSha256: order.build.codeSha256,
    frameworkId: order.build.frameworkId,
    abi: 'x86_64',
    apkSha256: order.build.apkSha256,
    versionName: order.build.versionName,
    versionCode: order.build.versionCode,
  },
  sim: { kind: 'emulator', api: 35, abi: 'x86_64', image: 'google_apis', emulator: '37.3.10' },
  timings: { bootMs: null, firstContactMs: 900, downloadMs: 100, healthyMs: 6000 },
  steps: [],
  extras: [],
  then: null,
  files: ['result.json', 'report.html', 'shots/baseline.png'],
  session: { host: 'gate', id, watchUrl: null },
  startedAt: '2026-12-22T00:00:00.000Z',
  finishedAt: '2026-12-22T00:01:00.000Z',
  ...more,
})

const healthy: Gate['outcome'] = (order, id) => ({
  state: order.keep ? 'open' : 'ended',
  endedBy: order.keep ? null : 'finished',
  result: resultOf(order, id),
})

const session = (id: string, order: StartOrder | null, more: Partial<Session> = {}): Session => ({
  id,
  host: 'gate',
  kind: 'check',
  state: 'checking',
  slot: 'sim-1',
  app: { applicationId: PACKAGE, name: order?.app.name ?? 'App', versionName: '2.4.0', framework: 'React Native' },
  android: '15',
  update: null,
  startedBy: 'me@laptop',
  watchers: 0,
  createdAt: new Date().toISOString(),
  endsAt: '2026-12-22T02:00:00.000Z',
  endedAt: null,
  endedBy: null,
  message: null,
  result: null,
  evidenceUntil: '2026-12-29T00:00:00.000Z',
  ...more,
})

function fakeGate(): Gate {
  const gate: Gate = {
    ...{
      url: '',
      protocol: 1,
      asked: [],
      origins: [],
      orders: [],
      busy: 0,
      tooMany: 0,
      uploadsRefused: 0,
      replaced: null,
      noSim: false,
    },
    ...{
      drop: false,
      lose: false,
      fail: new Map(),
      moments: new Map(),
      sockets: 0,
      driven: false,
      links: true,
      stored: new Map(),
      sessions: new Map(),
      outcome: healthy,
    },
    marks: [
      { n: 1, at: 0, kind: 'step', text: 'Installed the sim build', tone: null },
      { n: 2, at: 5, kind: 'step', text: 'Healthy', tone: 'good' },
    ],
    files: new Map<string, string | Uint8Array>([
      ['session.json', '{}'],
      ['app.log', 'a line\n'],
      ['check/result.json', '{"stale":true}'],
      ['check/report.html', '<p>report</p>'],
      ['check/shots/baseline.png', PNG],
      // Names that no evidence has.
      ['../outside', 'no'],
      ['check/shots/../../x.png', 'no'],
    ]),
  }
  const refuse = (status: number, code: string, message: string, more: object = {}) =>
    Response.json({ error: { code, message, ...more } }, { status })
  let count = 0
  const server = Bun.serve<{ id: string }>({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request, serving) {
      const { pathname, search } = new URL(request.url)
      gate.asked.push(`${request.method} ${pathname}${search}`)
      const origin = request.headers.get('origin')
      if (origin !== null) gate.origins.push(origin)
      const key = `${request.method} ${pathname}`
      const failures = gate.fail.get(key) ?? 0
      if (failures > 0) {
        gate.fail.set(key, failures - 1)
        return new Response('', { status: 502 })
      }
      if (pathname === '/v1/health') return Response.json({ protocol: gate.protocol, version: 'test' })
      if (request.headers.get('authorization') !== `Bearer ${TOKEN}`)
        return refuse(401, 'not_signed_in', 'no such token')
      if (pathname === '/v1/host')
        return Response.json({
          ...{ protocol: 1, version: 'test', name: 'gate', origin: null, cpus: 8, emulator: '37.3.10' },
          memoryBytes: gate.memoryBytes ?? 16e9,
          diskFreeBytes: 100e9,
          tokenKind: gate.tokenKind,
          slots: [{ name: 'sim-1', state: 'ready', reason: null, android: '15', lines: [] }],
        })
      const file = /^\/v1\/files\/([0-9a-f]{64})$/.exec(pathname)?.[1]
      if (file !== undefined && request.method === 'HEAD')
        return new Response(null, { status: gate.stored.has(file) ? 204 : 404 })
      if (file !== undefined && request.method === 'PUT') {
        if (gate.uploadsRefused > 0) {
          gate.uploadsRefused--
          return refuse(429, 'too_many', 'Too many requests at once. Try again in a few seconds.')
        }
        const bytes = await request.bytes()
        if ((await sha256Hex(bytes)) !== file) return refuse(400, 'wrong_hash', 'wrong hash')
        gate.stored.set(file, bytes)
        return new Response(null, { status: 204 })
      }
      if (pathname === '/v1/sessions' && request.method === 'POST') {
        if (gate.noSim) return refuse(503, 'no_sim', 'This host has no sim that can be used (no_sdk)')
        if (gate.tooMany > 0) {
          gate.tooMany--
          return refuse(429, 'too_many', 'Too many requests at once. Try again in a few seconds.')
        }
        if (gate.busy > 0) {
          gate.busy--
          return refuse(409, 'busy', 'Every sim of this host is in use', { freeAt: '2026-12-22T15:00:00.000Z' })
        }
        const order = parseStartOrder(await request.json())
        gate.orders.push(order)
        const id = `s${String(++count).padStart(3, '0')}`
        const update = { releaseId: order.update?.releaseId as string, commit: null, subject: null, dirty: false }
        const made = session(id, order, { update })
        gate.sessions.set(id, made)
        if (gate.lose) {
          gate.lose = false
          Object.assign(made, gate.outcome?.(order, id))
          return new Response('', { status: 502 })
        }
        return Response.json({ session: made, replaced: gate.replaced }, { status: 201 })
      }
      if (pathname === '/v1/sessions') return Response.json([...gate.sessions.values()])
      const [, id = '', rest] = /^\/v1\/sessions\/([0-9a-z]{4})(\/.*)?$/.exec(pathname) ?? []
      const found = gate.sessions.get(id)
      if (found === undefined) return refuse(404, 'not_found', 'There is nothing here')
      if (rest === '/live')
        return serving.upgrade(request, { data: { id } }) ? undefined : new Response('', { status: 400 })
      if (rest === '/links')
        return gate.links
          ? Response.json({ url: `https://elsewhere.example/s/${id}#w.${'s'.repeat(43)}`, expiresAt: '' })
          : refuse(500, 'failed', 'The gate could not do this')
      if (rest === '/files')
        return Response.json(
          [...gate.files].map(([name, body]) => ({ name, size: body.length, ...gate.moments.get(name) })),
        )
      if (rest?.startsWith('/files/')) return new Response(gate.files.get(rest.slice(7)) ?? 'missing')
      if (request.method === 'DELETE') {
        if (gate.driven && !search.includes('force=1'))
          return refuse(409, 'person_in_control', 'A person is driving this sim')
        Object.assign(found, { state: 'ended', endedBy: 'stopped', endedAt: '2026-12-22T00:02:00.000Z' })
        return Response.json(found)
      }
      return Response.json(found)
    },
    websocket: {
      open(socket) {
        gate.sockets++
        const found = gate.sessions.get(socket.data.id) as Session
        const send = (message: object) => void socket.send(JSON.stringify(message))
        send({ t: 'hello', session: found, marks: gate.marks.slice(0, 1), shots: [], log: [], now: 0 })
        if (gate.drop) {
          gate.drop = false
          socket.close()
          return
        }
        if (gate.outcome === null) return
        Object.assign(found, gate.outcome(gate.orders.at(-1) as StartOrder, found.id))
        for (const mark of gate.marks) send({ t: 'mark', mark })
        send({ t: 'session', session: found })
      },
      close() {
        gate.sockets--
      },
      message() {},
    },
  })
  gate.url = `http://127.0.0.1:${server.port}`
  stops.push(() => void server.stop(true))
  return gate
}

// ---- The command ----------------------------------------------------------------------------------------------------

const check = (p: { root: string }, argv: string[] = [], on?: World, env?: Record<string, string>) =>
  torq(p.root, ['sim', 'check', '--host', 'vps', '--build', 'simbuild', '--out', 'evidence', ...argv], on, env)

const evidence = (root: string, file: string) => readFileSync(join(root, 'evidence', file), 'utf8')

// ---- torq sim check --host ------------------------------------------------------------------------------------------

describe('torq sim check --host', () => {
  test('uploads, starts, follows and downloads, and prints as a local check does', async () => {
    const gate = fakeGate()
    const p = await project(gate)
    const ran = await check(p, ['--json'])
    expect(ran.err).toContain('Sim vps/s001')
    expect(ran.err.match(/Installed the sim build/g)).toHaveLength(1)
    expect(ran.err).toContain('Healthy')
    expect(ran.code).toBe(0)
    const result = JSON.parse(ran.out) as SimResult
    // The link leads to the host this checkout knows, whatever the host says.
    const watchUrl = `${gate.url}/s/s001#w.${'s'.repeat(43)}`
    // The host calls itself `gate`. The other commands take the name of this checkout.
    expect(result).toMatchObject({ result: 'healthy', session: { host: 'vps', id: 's001', watchUrl } })
    expect(ran.err).toContain(`Watch it: ${watchUrl}`)
    expect(JSON.parse(evidence(p.root, 'result.json'))).toEqual(result)
    // The report is made here, and names what is on the disk.
    expect(evidence(p.root, 'report.html')).toStartWith('<!doctype html>')
    expect(evidence(p.root, 'report.html')).toContain('a line')
    expect(result.files).toEqual(['shots/baseline.png', 'app.log', 'result.json', 'report.html', 'summary.md'])
    for (const file of result.files) expect(existsSync(join(p.root, 'evidence', file))).toBe(true)
    expect(statSync(join(p.root, 'evidence/app.log')).mode & 0o777).toBe(0o600)
    expect(gate.asked.some((one) => one.endsWith('.html'))).toBe(false)
    expect(evidence(p.root, 'app.log')).toBe('a line\n')
    expect(await Bun.file(join(p.root, 'evidence/shots/baseline.png')).bytes()).toEqual(PNG)
    expect(await Bun.file(join(p.root, 'outside')).exists()).toBe(false)
    expect(await Bun.file(join(p.root, 'evidence/session.json')).exists()).toBe(false)
    expect(gate.origins).toEqual([])

    const order = gate.orders[0] as StartOrder
    expect(order).toMatchObject({
      build: { apk: p.info.apkSha256, abi: 'x86_64' },
      nativeCode: 'same',
      video: true,
      keep: false,
      also: [],
      broken: null,
    })
    expect(order.app.framework).toStartWith('React Native')
    // Every file the order names is on the gate, and the signing key is nowhere.
    for (const sha of [order.build.apk, order.update?.bundle as string]) expect(gate.stored.has(sha)).toBe(true)
    const sent = JSON.stringify(order) + [...gate.stored.values()].map((bytes) => new TextDecoder().decode(bytes))
    expect(sent).not.toContain('PRIVATE KEY')
    expect(sent).not.toContain(p.info.privateKey.split('\n')[1] as string)
    expect(ran.out + ran.err).not.toContain(TOKEN)
    expect(gate.sockets).toBeLessThanOrEqual(1)
  })

  test('uploads only what the host lacks, --no-video says so, and safety-net sends the broken update', async () => {
    const gate = fakeGate()
    const p = await project(gate)
    await check(p, ['--json'])
    gate.asked.length = 0
    const ran = await check(p, ['--no-video', '--also', 'safety-net'])
    expect(ran.code).toBe(0)
    // The APK is there already.
    expect(gate.asked).not.toContain(`PUT /v1/files/${p.info.apkSha256}`)
    expect(gate.asked).toContain(`HEAD /v1/files/${p.info.apkSha256}`)
    expect(gate.orders[1]).toMatchObject({ video: false, also: ['safety-net'] })
    expect(gate.orders[1]?.broken).not.toBeNull()
    expect(ran.out).toContain('Healthy')
    expect(ran.out).toContain('evidence/report.html')
  })

  test('goes on without a link to watch when the host makes none', async () => {
    const gate = fakeGate()
    gate.links = false
    const p = await project(gate)
    const ran = await check(p, ['--json'])
    expect(ran.code).toBe(0)
    expect(ran.err).toContain('No link to watch: The gate could not do this')
    expect(JSON.parse(ran.out).session.watchUrl).toBeNull()
  })

  test('the exit code is the result', async () => {
    const gate = fakeGate()
    gate.outcome = (order, id) => ({
      state: 'ended',
      endedBy: 'finished',
      result: resultOf(order, id, { result: 'rolled_back', exitCode: 2, reason: 'js_error' }),
    })
    const ran = await check(await project(gate))
    expect(ran.code).toBe(2)
    expect(ran.out).toContain('Rolled back (js_error)')
  })

  test('a failed session prints its message and exits 1, as JSON too', async () => {
    const gate = fakeGate()
    gate.outcome = () => ({ state: 'ended', endedBy: 'failed', message: 'the app has no screen to open' })
    const p = await project(gate)
    const ran = await check(p, ['--json'])
    expect(ran.code).toBe(1)
    const message = 'the app has no screen to open\n`torq sim files vps/s001` downloads its log'
    expect(JSON.parse(ran.out)).toEqual({ v: 1, error: { message } })
    expect(JSON.parse(evidence(p.root, 'result.json'))).toMatchObject({ error: {} })
  })

  test.each([
    ['codeSha256', '9'.repeat(64)],
    ['assetsSha256', '9'.repeat(64)],
    ['frameworkId', '9'.repeat(64)],
  ])('refuses a result with another %s than the order had', async (key, value) => {
    const gate = fakeGate()
    gate.outcome = (order, id) => {
      const result = resultOf(order, id)
      return { state: 'ended', endedBy: 'finished', result: { ...result, update: { ...result.update, [key]: value } } }
    }
    const p = await project(gate)
    const ran = await check(p)
    expect(ran.code).toBe(1)
    expect(ran.err).toContain('another update than the one it was sent')
    expect(JSON.parse(evidence(p.root, 'result.json'))).toMatchObject({ error: {} })
  })

  test('downloads the check’s videos, and takes their moments from the list only when they are sound', async () => {
    const gate = fakeGate()
    const videos: [string, object][] = [
      ['check/video.mp4', { offsetMs: 400, seconds: 60 }],
      ['check/video-2.mp4', { offsetMs: '0" autoplay="', seconds: 1e99 }],
      ['session/video-1.mp4', { offsetMs: 90_000, seconds: 5 }],
    ]
    for (const [name, moment] of videos) {
      gate.files.set(name, 'MP4')
      gate.moments.set(name, moment)
    }
    const p = await project(gate)
    const ran = await check(p, ['--json'])
    expect(ran.code).toBe(0)
    const result = JSON.parse(ran.out) as SimResult
    expect(result.files).toContain('video.mp4')
    expect(result.files).toContain('video-2.mp4')
    expect(existsSync(join(p.root, 'evidence/video-2.mp4'))).toBe(true)
    expect(existsSync(join(p.root, 'evidence/session'))).toBe(false)
    const report = evidence(p.root, 'report.html')
    expect(report).toContain(`data-offset="400" src="data:video/mp4;base64,${btoa('MP4')}"`)
    expect(report.match(/<video /g)).toHaveLength(1)
    expect(report).not.toContain('autoplay="')

    const all = await torq(p.root, ['sim', 'files', 's001'])
    expect(all.code).toBe(0)
    const dir = join(p.root, '.torq/sim/runs/vps-s001')
    expect(existsSync(join(dir, 'session/video-1.mp4'))).toBe(true)
    expect(readFileSync(join(dir, 'check/report.html'), 'utf8')).toContain('data-offset="400"')
  })

  test('tries a download again when the host is away for a moment', async () => {
    const gate = fakeGate()
    gate.fail.set('GET /v1/sessions/s001/files', 1)
    gate.fail.set('GET /v1/sessions/s001/files/app.log', 2)
    const p = await project(gate)
    const ran = await check(p)
    expect(ran.code).toBe(0)
    expect(evidence(p.root, 'app.log')).toBe('a line\n')
    expect(ran.err).not.toContain('gets the rest')
  })

  test('saves the result when the files stay out of reach, and says how to get them', async () => {
    const gate = fakeGate()
    gate.replaced = null
    gate.fail.set('GET /v1/sessions/s001/files', 1000)
    const p = await project(gate)
    const on = world()
    const ran = await check(p, ['--keep'], on)
    expect(ran.code).toBe(0)
    expect(ran.err).toContain('`torq sim files vps/s001` gets the rest')
    expect(ran.err).toContain('The sim stays open as vps/s001')
    expect(JSON.parse(evidence(p.root, 'result.json'))).toMatchObject({
      result: 'healthy',
      files: ['result.json', 'report.html', 'summary.md'],
    })
    expect(on.time).toBeGreaterThanOrEqual(5 * 60_000)
  })

  test('--wait goes on past a host that is away for a moment', async () => {
    const gate = fakeGate()
    gate.fail.set('POST /v1/sessions', 2)
    const on = world()
    expect((await check(await project(gate), ['--wait', '1'], on)).code).toBe(0)
    expect(on.slept).toEqual([10_000, 10_000])
    // Without --wait it is the end.
    gate.fail.set('POST /v1/sessions', 1)
    expect((await check(await project(gate))).code).toBe(1)
  })

  test('--wait sends a file again that the host had too many of', async () => {
    const gate = fakeGate()
    gate.uploadsRefused = 2
    const on = world()
    expect((await check(await project(gate), ['--wait', '1'], on)).code).toBe(0)
    expect(on.slept).toEqual([10_000, 10_000])
    // Without --wait it is the end, with what the host said.
    const other = fakeGate()
    other.uploadsRefused = 1
    const ran = await check(await project(other))
    expect(ran.code).toBe(1)
    expect(ran.err).toContain('Too many requests at once')
  })

  test('--wait finds the session whose answer was lost, and orders no second one', async () => {
    const gate = fakeGate()
    gate.lose = true
    const ran = await check(await project(gate), ['--wait', '1'])
    expect(ran.code).toBe(0)
    expect(ran.err).toContain('Sim vps/s001')
    expect(gate.orders).toHaveLength(1)
  })

  test('connects again when the live connection drops, and tells each mark once', async () => {
    const gate = fakeGate()
    gate.drop = true
    const on = world()
    const ran = await check(await project(gate), [], on)
    expect(ran.code).toBe(0)
    expect(ran.err.match(/Installed the sim build/g)).toHaveLength(1)
    expect(on.slept).toContain(1000)
  })

  test('--keep leaves the session open and says how to end it', async () => {
    const gate = fakeGate()
    gate.replaced = 'old1'
    const ran = await check(await project(gate), ['--keep'])
    expect(ran.code).toBe(0)
    expect(gate.orders[0]?.keep).toBe(true)
    expect(ran.err).toContain('vps/old1 made room')
    expect(ran.err).toContain('The sim stays open as vps/s001 until')
    expect(ran.err).toContain('torq sim stop vps/s001')
    expect(ran.err).toContain('`torq sim open vps/s001` shows it')
    expect(gate.asked.some((one) => one.startsWith('DELETE'))).toBe(false)
  })

  test('--out is looked at before the host is asked and before the builds', async () => {
    const gate = fakeGate()
    const p = await project(gate)
    const ran = await check(p, ['--out', 'torq.json'])
    expect(ran.err).toContain('torq.json is a file. Name an empty or a new folder')
    mkdirSync(join(p.root, 'mine'))
    writeFileSync(join(p.root, 'mine/report.html'), 'my own')
    const held = await check(p, ['--out', 'mine'])
    expect(held.err).toContain('which no check wrote')
    expect(ran.err + held.err).not.toContain('Building the update')
    expect(gate.asked).toEqual([])
  })

  test('busy says who frees it when', async () => {
    const gate = fakeGate()
    gate.busy = 1
    const ran = await check(await project(gate))
    expect(ran.code).toBe(1)
    expect(ran.err).toMatch(/vps is busy: another session has the sim until \d\d:\d\d at the latest.*--wait/)
    expect(ran.err).not.toContain('torq sim list')
  })

  test.each([
    ['person', true],
    ['agent', false],
  ] as const)('busy points a %s token at the list only when it would show the session', async (kind, shows) => {
    const gate = fakeGate()
    gate.tokenKind = kind
    gate.busy = 100
    const p = await project(gate)
    expect((await check(p)).err.includes('`torq sim list` shows the session')).toBe(shows)
    expect((await check(p, ['--wait', '1'])).err.includes('Waited 1 min. `torq sim list` shows the session')).toBe(
      shows,
    )
  })

  test('--wait asks again every 10 seconds, and gives up after the minutes', async () => {
    const gate = fakeGate()
    gate.busy = 3
    const on = world()
    expect((await check(await project(gate), ['--wait', '1'], on)).code).toBe(0)
    expect(on.slept).toEqual([10_000, 10_000, 10_000])

    gate.busy = 100
    const late = await check(await project(gate), ['--wait', '1'])
    expect(late.code).toBe(1)
    expect(late.err).toContain('Waited 1 min')
  })

  test('--wait waits out a limit on starts too, and says so once', async () => {
    const gate = fakeGate()
    gate.tooMany = 2
    const on = world()
    const ran = await check(await project(gate), ['--wait', '1'], on)
    expect(ran.code).toBe(0)
    expect(on.slept).toEqual([10_000, 10_000])
    expect(ran.err.match(/Too many requests at once\. Try again in a few seconds\. Waiting/g)).toHaveLength(1)

    gate.tooMany = 100
    const late = await check(await project(gate), ['--wait', '1'])
    expect(late.code).toBe(1)
    expect(late.err).toContain('Waited 1 min')

    // Without --wait it is the end.
    gate.tooMany = 1
    expect((await check(await project(gate))).code).toBe(1)
  })

  test('a host without a sim names the doctor', async () => {
    const gate = fakeGate()
    gate.noSim = true
    const ran = await check(await project(gate))
    expect(ran.err).toContain('torq sim doctor --host vps')
    expect(ran.code).toBe(1)
  })

  test('Ctrl+C before a result ends the session', async () => {
    const gate = fakeGate()
    gate.outcome = null
    const p = await project(gate)
    const on = world()
    const running = check(p, [], on)
    while (gate.sockets === 0) await Bun.sleep(2)
    on.interrupt()
    const ran = await running
    expect(ran.code).toBe(1)
    expect(ran.err).toContain('stopped, and ended vps/s001')
    expect(gate.asked).toContain('DELETE /v1/sessions/s001')
  })

  test('Ctrl+C while waiting for a taken sim ends nothing', async () => {
    const gate = fakeGate()
    gate.busy = 100
    const on = world()
    on.deps.clock.sleep = async () => on.interrupt()
    const ran = await check(await project(gate), ['--wait', '5'], on)
    expect(ran.err).toContain('torq: stopped')
    expect(gate.asked.some((one) => one.startsWith('DELETE'))).toBe(false)
  })

  test('native code of another build is found before anything is uploaded', async () => {
    const gate = fakeGate()
    const ran = await check(await project(gate, { frameworkId: 'e'.repeat(64) }), ['--json'])
    expect(JSON.parse(ran.out)).toMatchObject({ result: 'needs_store_build', session: null })
    expect(ran.code).toBe(10)
    expect(gate.asked).toEqual(['GET /v1/health'])
  })

  test.each([
    [1, 'Update the host'],
    [3, 'Update torq-cli'],
  ])('a host with another protocol (%d apart) is refused before anything is built', async (_, side) => {
    const gate = fakeGate()
    gate.protocol = side === 'Update the host' ? 0 : 2
    const ran = await check(await project(gate))
    expect(ran.err).toContain(side)
    expect(gate.asked).toEqual(['GET /v1/health'])
    // The server's .env holds what `add` wrote there, so the copy must not replace it.
    if (side === 'Update the host')
      expect(ran.err).toContain('mkdir -p .torq/sim-host && scp user@server:torq-sim/.env .torq/sim-host/.env')
  })

  test.each([
    [['--serial', 'emulator-5554'], {}, '--serial does not work with --host'],
    [['--then', 'true'], {}, '--then does not work with --host'],
    [['--replace-app'], {}, '--replace-app does not work with --host'],
    [[], { GITHUB_ACTIONS: 'true' }, '--host does not work in GitHub Actions'],
  ])('refuses %p %p', async (argv, env, message) => {
    const gate = fakeGate()
    const ran = await check(await project(gate), argv as string[], world(), env as Record<string, string>)
    expect(ran.code).toBe(1)
    expect(ran.err).toContain(message)
    expect(gate.asked).toEqual([])
  })

  test('--wait goes with --host', async () => {
    const p = await project(fakeGate())
    expect((await torq(p.root, ['sim', 'check', '--wait', '1'])).err).toContain('--wait goes with --host')
  })
})

describe('an SSH host', () => {
  /** A stand-in tunnel: the "free" port is the gate's own, so whatever `ssh` would forward reaches it. */
  function overSsh(gate: Gate) {
    const on = world()
    const ran = { ssh: 0, ended: 0, keepers: 0 }
    on.deps.tunnel = {
      ...realCliDeps.simHost.tunnel,
      ssh: (argv) => {
        const stop = forwards(argv, Number(new URL(gate.url).port))
        ran.ssh++
        const kill = () => {
          stop()
          ran.ended++
        }
        return { pid: 4242, exited: new Promise<number>(() => {}), kill }
      },
      keeper: (file) => {
        keeperAt(file, Number(new URL(gate.url).port))
        return { pid: 4343, unref: () => void ran.keepers++ }
      },
      processStart: async () => 'then',
      kill: () => {},
    }
    return { on, ran }
  }

  async function sshProject(gate: Gate) {
    const p = await project(gate)
    await saveHost(p.root, 'vps', { ssh: 'me@vps', dir: 'torq', token: TOKEN, tokenName: null })
    return p
  }

  test('a plain check ends its tunnel', async () => {
    const gate = fakeGate()
    const { on, ran } = overSsh(gate)
    expect((await check(await sshProject(gate), [], on)).code).toBe(0)
    expect(ran).toEqual({ ssh: 1, ended: 1, keepers: 0 })
  })

  test('--keep leaves one behind, which list shows and stop ends with the session', async () => {
    const gate = fakeGate()
    const { on, ran } = overSsh(gate)
    const p = await sshProject(gate)
    expect((await check(p, ['--keep'], on)).code).toBe(0)
    expect(ran.keepers).toBe(1)
    const listed = await torq(p.root, ['sim', 'list'], on)
    expect(listed.out).toContain(`Tunnel to vps on 127.0.0.1:${new URL(gate.url).port}, kept for s001`)
    expect((await torq(p.root, ['sim', 'stop', 's001'], on)).code).toBe(0)
    expect((await torq(p.root, ['sim', 'list'], on)).out).not.toContain('Tunnel')
  })
})

describe('the client', () => {
  /** A host that sends `body` for every file. */
  function sends(body: () => ConstructorParameters<typeof Response>[0]) {
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(body()) })
    stops.push(() => void server.stop(true))
    return new HostClient(`http://127.0.0.1:${server.port}`, TOKEN)
  }

  const endless = () =>
    new ReadableStream({
      async pull(controller) {
        await Bun.sleep(1)
        controller.enqueue(new Uint8Array(64 * 1024))
      },
    })

  test('stops a file at the listed size and at the most its kind may be, and writes it for its owner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'torq-download-'))
    stops.push(() => rmSync(dir, { recursive: true, force: true }))
    const client = sends(endless)
    const at = join(dir, 'report.html')
    for (const size of [10, 1e12])
      await expect(client.download('s001', { name: 'crash.txt', size }, at)).rejects.toThrow('more of crash.txt')
    expect(readdirSync(dir)).toEqual([])
    // A log that grows while it is read stops at what was listed.
    await client.download('s001', { name: 'app.log', size: 10 }, join(dir, 'app.log'))
    expect(statSync(join(dir, 'app.log'))).toMatchObject({ size: 10 })
    expect(statSync(join(dir, 'app.log')).mode & 0o777).toBe(0o600)
  })

  test('gives up a file that stops coming', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'torq-download-'))
    stops.push(() => rmSync(dir, { recursive: true, force: true }))
    const client = sends(() => new ReadableStream({ start: (controller) => controller.enqueue(new Uint8Array(1)) }))
    await expect(client.download('s001', { name: 'app.log', size: 10 }, join(dir, 'app.log'), 100)).rejects.toThrow(
      'stopped sending app.log',
    )
    expect(readdirSync(dir)).toEqual([])
  })

  test('gives up on a host that stays lost for five minutes, and leaves the session', async () => {
    let time = 0
    const client = new HostClient('http://127.0.0.1:1', TOKEN)
    const following = follow(client, 's001', {
      onMark: () => {},
      sleep: async () => {},
      now: () => (time += 60_000),
      ensure: async () => {},
      signal: new AbortController().signal,
    })
    await expect(following).rejects.toThrow('lost the host')
  })

  test('keeps the name that it asked for, whatever the host calls the session', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => Response.json({ ...session('s001', null), state: 'ended', id: 'no-id' }),
    })
    stops.push(() => void server.stop(true))
    const ended = await follow(new HostClient(`http://127.0.0.1:${server.port}`, TOKEN), 's001', {
      onMark: () => {},
      sleep: async () => {},
      now: () => 0,
      ensure: async () => {},
      signal: new AbortController().signal,
    })
    expect(ended.id).toBe('s001')
  })

  test('takes a whole crash record in any script', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'torq-download-'))
    stops.push(() => rmSync(dir, { recursive: true, force: true }))
    // The gate takes this many letters, which have 3 bytes each.
    const text = '死'.repeat(LIMITS.crashBytes)
    const size = LIMITS.crashBytes * 3
    await sends(() => text).download('s001', { name: 'crash.txt', size }, join(dir, 'crash.txt'))
    expect(statSync(join(dir, 'crash.txt'))).toMatchObject({ size })
  })

  test('takes only the names that evidence has', () => {
    expect(checkFileName('check/result.json')).toBe('result.json')
    expect(checkFileName('check/shots/dark.png')).toBe('shots/dark.png')
    expect(checkFileName('crash.txt')).toBe('crash.txt')
    expect(checkFileName('session/report.html')).toBeNull()
    expect(evidenceFileName('session/video-1.mp4')).toBe('session/video-1.mp4')
    expect(evidenceFileName('tape.jsonl')).toBe('tape.jsonl')
    for (const name of ['../x', 'check/../x', '/etc/passwd', 'check/shots/nope.png', '.env', 'check/.torq/token'])
      expect([checkFileName(name), evidenceFileName(name)]).toEqual([null, null])
  })
})

// ---- The other commands -------------------------------------------------------------------------------------------

describe('sessions on a host', () => {
  test('list shows the open ones, and a host that is down by name', async () => {
    const gate = fakeGate()
    gate.sessions.set('aaaa', session('aaaa', null, { state: 'open' }))
    gate.sessions.set('bbbb', session('bbbb', null, { state: 'ended' }))
    const p = await project(gate)
    await saveHost(p.root, 'down', { url: 'http://127.0.0.1:1', token: TOKEN, tokenName: null })
    const ran = await torq(p.root, ['sim', 'list'])
    expect(ran.out).toContain('vps/aaaa  open, App')
    expect(ran.out).not.toContain('bbbb')
    expect(ran.out).toContain('down  could not reach the host')
    expect(ran.out).toContain('Check the address, and that `docker compose up -d` ran on the server')
  })

  test('stop ends one, by its whole name or alone, and --delete its evidence too', async () => {
    const gate = fakeGate()
    gate.sessions.set('aaaa', session('aaaa', null))
    const p = await project(gate)
    expect((await torq(p.root, ['sim', 'stop', 'aaaa'])).out).toBe('Stopped vps/aaaa')
    expect(gate.asked).toContain('DELETE /v1/sessions/aaaa')
    const ran = await torq(p.root, ['sim', 'stop', 'vps/aaaa', '--delete'])
    expect(ran.out).toBe('Stopped vps/aaaa and deleted its evidence')
    expect(gate.asked).toContain('DELETE /v1/sessions/aaaa?evidence=1')
    await saveHost(p.root, 'two', { url: gate.url, token: TOKEN, tokenName: null })
    expect((await torq(p.root, ['sim', 'stop', 'aaaa'])).err).toContain('say which host: vps/aaaa or two/aaaa')
    expect((await torq(p.root, ['sim', 'stop', 'local', '--delete'])).err).toContain('--delete is for a session')
  })

  test('stop leaves a sim that a person drives, and --force ends it', async () => {
    const gate = fakeGate()
    gate.driven = true
    gate.sessions.set('aaaa', session('aaaa', null))
    const p = await project(gate)
    const refused = await torq(p.root, ['sim', 'stop', 'aaaa'])
    expect(refused.code).toBe(1)
    expect(refused.err).toContain('a person is driving vps/aaaa. `torq sim stop vps/aaaa --force` ends it anyway')
    expect((await torq(p.root, ['sim', 'stop', 'aaaa', '--force'])).out).toBe('Stopped vps/aaaa')
    expect(gate.asked.at(-1)).toBe('DELETE /v1/sessions/aaaa?force=1')
    expect((await torq(p.root, ['sim', 'stop', 'local', '--force'])).err).toContain('--force is for a session')
  })

  test('stop with no host known says so, as files does', async () => {
    const root = await makeRnApp({})
    const none = 'this checkout knows no host. `torq sim-host add` saves one'
    expect((await torq(root, ['sim', 'stop', '7f3k'])).err).toContain(none)
    expect((await torq(root, ['sim', 'files', '7f3k'])).err).toContain(none)
    expect((await torq(root, ['sim', 'stop', 'emulator-5554'])).err).toContain('runs no emulator "emulator-5554"')
    // Outside an app there are no hosts to look in.
    const outside = mkdtempSync(join(tmpdir(), 'torq-no-app-'))
    expect((await torq(outside, ['sim', 'stop', '7f3k'])).err).toContain('no torq.json, app.json or package.json')
    rmSync(outside, { recursive: true, force: true })
  })

  test('files says 1 file', async () => {
    const gate = fakeGate()
    gate.sessions.set('aaaa', session('aaaa', null))
    gate.files = new Map([['app.log', 'one line']])
    const p = await project(gate)
    expect((await torq(p.root, ['sim', 'files', 'aaaa'])).out.split('\n')[0]).toBe(
      'Downloaded 1 file to .torq/sim/runs/vps-aaaa',
    )
  })

  test('files downloads every file under its own name, and keeps a person’s files', async () => {
    const gate = fakeGate()
    gate.sessions.set('aaaa', session('aaaa', null))
    const p = await project(gate)
    const ran = await torq(p.root, ['sim', 'files', 'aaaa'])
    // Without a result there is no report, and the host's is never taken.
    expect(ran.out).toBe('Downloaded 4 files to .torq/sim/runs/vps-aaaa')
    const dir = join(p.root, '.torq/sim/runs/vps-aaaa')
    expect(existsSync(join(dir, 'check/report.html'))).toBe(false)
    expect(readFileSync(join(dir, 'session.json'), 'utf8')).toBe('{}')
    // Torq's own folder is written again; a named one with these files is not.
    expect((await torq(p.root, ['sim', 'files', 'aaaa'])).code).toBe(0)
    mkdirSync(join(p.root, 'mine'))
    writeFileSync(join(p.root, 'mine/app.log'), 'my own')
    const refused = await torq(p.root, ['sim', 'files', 'aaaa', '--out', 'mine'])
    expect(refused.err).toContain('exists')
    expect(readFileSync(join(p.root, 'mine/app.log'), 'utf8')).toBe('my own')
  })

  test('files makes the report itself when the session has a result', async () => {
    const gate = fakeGate()
    const p = await project(gate)
    await check(p, ['--keep'])
    const ran = await torq(p.root, ['sim', 'files', 's001'])
    expect(ran.code).toBe(0)
    const report = join(p.root, '.torq/sim/runs/vps-s001/check/report.html')
    expect(readFileSync(report, 'utf8')).toStartWith('<!doctype html>')
    expect(ran.out).toContain('.torq/sim/runs/vps-s001/check/report.html')
    const result = JSON.parse(readFileSync(join(report, '../result.json'), 'utf8')) as SimResult
    expect(result.session).toMatchObject({ host: 'vps', id: 's001' })
    expect(result.files).toContain('report.html')
    mkdirSync(join(p.root, 'theirs/check'), { recursive: true })
    writeFileSync(join(p.root, 'theirs/check/result.json'), 'my own')
    gate.files.delete('check/result.json')
    expect((await torq(p.root, ['sim', 'files', 's001', '--out', 'theirs'])).err).toContain('exists')
    mkdirSync(join(p.root, 'mine/check'), { recursive: true })
    writeFileSync(join(p.root, 'mine/check/summary.md'), 'my own')
    expect((await torq(p.root, ['sim', 'files', 's001', '--out', 'mine'])).err).toContain('exists')
  })

  test('files makes the report of an ended session itself, with or without a check', async () => {
    const gate = fakeGate()
    gate.files.set('session/report.html', '<p>of the host</p>')
    gate.files.set('tape.jsonl', `${JSON.stringify(gate.marks[0])}\n`)
    gate.sessions.set(
      'aaaa',
      session('aaaa', null, { kind: 'open', state: 'ended', endedBy: 'stopped', endedAt: '2026-12-22T00:02:00.000Z' }),
    )
    const p = await project(gate)
    const ran = await torq(p.root, ['sim', 'files', 'aaaa'])
    const report = readFileSync(join(p.root, '.torq/sim/runs/vps-aaaa/session/report.html'), 'utf8')
    expect(report).toStartWith('<!doctype html>')
    expect(report).toContain('Installed the sim build')
    expect(report).toContain('vps/aaaa')
    expect(report).not.toContain('gate/aaaa')
    expect(ran.out).toContain('.torq/sim/runs/vps-aaaa/session/report.html')
    expect(existsSync(join(p.root, '.torq/sim/runs/vps-aaaa/check'))).toBe(true)

    await check(p, ['--keep'])
    await torq(p.root, ['sim', 'stop', 's001'])
    expect((await torq(p.root, ['sim', 'files', 's001'])).out).toContain('vps-s001/session/report.html')
    expect(existsSync(join(p.root, '.torq/sim/runs/vps-s001/check/report.html'))).toBe(true)

    mkdirSync(join(p.root, 'mine/session'), { recursive: true })
    writeFileSync(join(p.root, 'mine/session/report.html'), 'my own')
    expect((await torq(p.root, ['sim', 'files', 'aaaa', '--out', 'mine'])).err).toContain('exists')
    expect(readFileSync(join(p.root, 'mine/session/report.html'), 'utf8')).toBe('my own')
  })

  test('a session the host does not have is named, with where to look', async () => {
    const p = await project(fakeGate())
    for (const argv of [
      ['open', 'vps/zzzz'],
      ['agent', 'zzzz'],
      ['files', 'zzzz'],
      ['stop', 'zzzz'],
    ]) {
      const ran = await torq(p.root, ['sim', ...argv])
      expect(ran.code).toBe(1)
      expect(ran.err).toContain('the host has no session "zzzz", or it is another token\'s. `torq sim list`')
    }
  })

  test('doctor --host says whether the host can run a sim', async () => {
    const p = await project(fakeGate())
    const ran = await torq(p.root, ['sim', 'doctor', '--host', 'vps'])
    expect(ran.out).toContain('ok  sim-1 is ready, Android 15')
    expect(ran.out).toContain('A sim can run on this host.')
    expect(ran.out).not.toContain('Warning')
    expect(ran.code).toBe(0)
  })

  test.each([6.2e9, 5.5e9])('doctor --host warns and exits 0 with %d bytes of memory', async (memoryBytes) => {
    const gate = fakeGate()
    gate.memoryBytes = memoryBytes
    const p = await project(gate)
    const ran = await torq(p.root, ['sim', 'doctor', '--host', 'vps'])
    expect(ran.out).toContain(`ok  ${(memoryBytes / 1e9).toFixed(1)} GB of memory`)
    expect(ran.out).toContain('under the 10 GB it should have. A sim may be slow, or be ended for lack of memory')
    expect(ran.out).toContain('A sim can run on this host.')
    expect(ran.code).toBe(0)
  })

  test('doctor --host refuses a host with too little memory for a sim', async () => {
    const gate = fakeGate()
    gate.memoryBytes = 4.1e9
    const p = await project(gate)
    const ran = await torq(p.root, ['sim', 'doctor', '--host', 'vps'])
    expect(ran.out).toContain('no  4.1 GB of memory')
    expect(ran.out).toContain('Fix: a sim needs 5.5 GB')
    expect(ran.out).not.toContain('Warning')
    expect(ran.out).toContain('A sim can not run on this host yet.')
    expect(ran.code).toBe(1)
  })
})

describe('torq sim-host', () => {
  const made = (command: string) =>
    command.includes('torq-sim token')
      ? { stdout: `a line of compose\n{"name":"me@my laptop","kind":"person","token":"${TOKEN}","expiresAt":null}\n` }
      : command.includes('-G')
        ? { stdout: 'user me\nhostname vps.example.com\nport 22\n' }
        : command.includes("sed -n 's/^SIM_BLOCK")
          ? { stdout: '168.63.129.16\n' }
          : {}

  test('add over SSH makes a person token, saves it privately and blocks the server’s address', async () => {
    const root = await makeRnApp({})
    const on = world(made)
    const ran = await torq(root, ['sim-host', 'add', 'vps', 'me@vps.example.com', '--dir', "~/it's here"], on)
    expect(ran.code).toBe(0)
    expect((await readHosts(root)).get('vps')).toEqual({
      ssh: 'me@vps.example.com',
      dir: "~/it's here",
      token: TOKEN,
      tokenName: 'me@my laptop',
    })
    expect(on.ssh[0]?.slice(-3, -1)).toEqual(['--', 'me@vps.example.com'])
    // What a person typed is one word for the shell on the server.
    expect(on.ssh[0]?.at(-1)).toBe(
      `cd -- 'it'\\''s here' && docker compose exec -T gate torq-sim token '--kind' 'person' '--name' 'me@my-laptop-s'`,
    )
    const write = on.ssh.at(-1)?.at(-1) as string
    expect(write).toContain(`printf 'SIM_BLOCK=%s\\n' '168.63.129.16,203.0.113.7' >> .env.new`)
    expect(write).toContain('docker compose up -d')
    expect(ran.out + ran.err).not.toContain(TOKEN)
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toContain('.torq/')
    expect((await Bun.file(join(root, '.torq/sim/hosts.json')).stat()).mode & 0o777).toBe(0o600)
  })

  test.skipIf(Bun.which('ssh') === null)('the real ssh takes the command, whatever the config says', async () => {
    const root = await makeRnApp({})
    const config = join(root, 'config')
    const lines = ['HostName 127.0.0.1', 'Port 1', 'RemoteCommand tmux', 'RequestTTY force', 'LocalForward 5432 x:1']
    writeFileSync(config, ['Host vps', ...lines, 'ExitOnForwardFailure yes', 'ForkAfterAuthentication yes'].join('\n'))
    const [, ...args] = remoteArgs('vps', 'true')
    const { stderr } = Bun.spawnSync(['ssh', '-F', config, ...args])
    // It got as far as the connection, where nothing listens.
    expect(stderr.toString()).toContain('port 1: Connection refused')
    const said = Bun.spawnSync(['ssh', '-G', '-F', config, ...args]).stdout.toString()
    expect(said).toContain('requesttty false')
    expect(said).toContain('forkafterauthentication no')
    expect(said).not.toContain('localforward')
  })

  test.each([
    ['100.82.1.2', true],
    ['8.8.8.8', false],
  ])('add says when the address %s is no public one', async (address, warns) => {
    const root = await makeRnApp({})
    const on = world(made)
    on.deps.ssh.lookup = async () => [address]
    const ran = await torq(root, ['sim-host', 'add', 'vps', 'me@vps'], on)
    expect(ran.err.includes('No public address found for me@vps')).toBe(warns)
    expect(ran.out.includes('so apps on the sim can not reach it')).toBe(!warns)
    expect(
      ran.out.includes(
        `Added ${address} to SIM_BLOCK on the server and started it again. Apps on the sim can still reach the server's public address until it is added there`,
      ),
    ).toBe(warns)
    expect((await readHosts(root)).get('vps')).toMatchObject({ dir: 'torq-sim' })
  })

  test('add says to add the public address by hand when it added none', async () => {
    const root = await makeRnApp({})
    const on = world(made)
    on.deps.ssh.lookup = async () => []
    const ran = await torq(root, ['sim-host', 'add', 'vps', 'me@vps'], on)
    expect(ran.err).toContain(
      "No public address found for me@vps. Add the server's public address to SIM_BLOCK in its .env yourself",
    )
    expect(ran.out).not.toContain('SIM_BLOCK')
  })

  test.each([
    ['10.0.0.1,100.82.1.2', true],
    ['10.0.0.1,8.8.8.8', false],
  ])('doctor --host warns while SIM_BLOCK %s names no public address', async (block, warns) => {
    const gate = fakeGate()
    const p = await project(gate)
    await saveHost(p.root, 'vps', { ssh: 'me@vps', dir: 'torq-sim', token: TOKEN, tokenName: null })
    const on = world(() => ({ stdout: `${block}\n` }))
    on.deps.tunnel = {
      ...realCliDeps.simHost.tunnel,
      ssh: (argv) => {
        const stop = forwards(argv, Number(new URL(gate.url).port))
        return { pid: 4242, exited: new Promise<number>(() => {}), kill: stop }
      },
    }
    const ran = await torq(p.root, ['sim', 'doctor', '--host', 'vps'], on)
    expect(ran.out.includes('SIM_BLOCK holds no public address')).toBe(warns)
  })

  const blocked = (line: string) => (command: string) =>
    command.includes("sed -n 's/^SIM_BLOCK") ? { stdout: `${line}\n` } : made(command)

  test('add reads a SIM_BLOCK line with quotes and a comment as compose does', async () => {
    const root = await makeRnApp({})
    const on = world(blocked('"1.2.3.4" # my server'))
    await torq(root, ['sim-host', 'add', 'vps', 'me@vps'], on)
    expect(on.ssh.at(-1)?.at(-1)).toContain(`'1.2.3.4,203.0.113.7' >> .env.new`)
  })

  test('add leaves a SIM_BLOCK that holds no address, and names the entry', async () => {
    const root = await makeRnApp({})
    const on = world(blocked('1.2.3.4,myserver'))
    const ran = await torq(root, ['sim-host', 'add', 'vps', 'me@vps'], on)
    expect(ran.err).toContain('holds "myserver"')
    expect(on.ssh.some((argv) => argv.join(' ').includes('.env.new'))).toBe(false)
  })

  test('add refuses a target that ssh would read as an option, and says what the gate said', async () => {
    const root = await makeRnApp({})
    const on = world(() => ({ code: 1, stdout: '{"error":"there is no gate"}\n' }))
    expect((await torq(root, ['sim-host', 'add', 'vps', '--', '-oProxyCommand=x'], on)).err).toContain(
      'not an SSH target',
    )
    expect(on.ssh).toEqual([])
    expect((await torq(root, ['sim-host', 'add', 'vps', 'me@vps'], on)).err).toContain('there is no gate')
    expect(await readHosts(root)).toEqual(new Map())
  })

  test('add with an address and no terminal names TORQ_SIM_TOKEN, not torq login', async () => {
    const root = await makeRnApp({})
    const ran = await torq(root, ['sim-host', 'add', 'vps', 'https://sims.example.com'])
    expect(ran.err).toContain('Set TORQ_SIM_TOKEN to the token instead')
    expect(ran.err).not.toContain('torq login')
  })

  test('add with an address takes the token from the prompt or TORQ_SIM_TOKEN, and saves only a good one', async () => {
    const gate = fakeGate()
    const root = await makeRnApp({})
    const https = (input: string) => String(input).replace('https://sims.example.com', gate.url)
    const real = globalThis.fetch
    globalThis.fetch = ((input: string, init?: RequestInit) => real(https(input), init)) as typeof fetch
    try {
      const bad = `torq_sim_${'z'.repeat(43)}`
      const refused = await torq(root, ['sim-host', 'add', 'vps', 'https://sims.example.com'], world(), {}, bad)
      expect(refused.err).toContain('does not take this token')
      expect(refused.out + refused.err).not.toContain(bad)
      expect(await readHosts(root)).toEqual(new Map())
      expect((await torq(root, ['sim-host', 'add', 'vps', 'https://sims.example.com'], world(), {}, TOKEN)).code).toBe(
        0,
      )
      const env = { TORQ_SIM_TOKEN: TOKEN }
      expect((await torq(root, ['sim-host', 'add', 'two', 'https://sims.example.com'], world(), env)).code).toBe(0)
    } finally {
      globalThis.fetch = real
    }
    expect((await readHosts(root)).get('two')).toEqual({
      url: 'https://sims.example.com',
      token: TOKEN,
      tokenName: null,
    })
    for (const [address, said] of [
      ['http://sims.example.com', "the host's address must start with https://"],
      ['https://sims.example.com/torq', "the host's address must have no path"],
    ] as const)
      expect((await torq(root, ['sim-host', 'add', 'vps', address])).err).toContain(said)
  })

  test('list shows the hosts without their tokens, and remove forgets one', async () => {
    const root = await makeRnApp({})
    await saveHost(root, 'vps', { ssh: 'me@vps', dir: 'torq', token: TOKEN, tokenName: 'me@laptop' })
    const listed = await torq(root, ['sim-host', 'list'])
    expect(listed.out).toBe('vps  me@vps, folder torq')
    const removed = await torq(root, ['sim-host', 'remove', 'vps'])
    expect(removed.out).toContain('Unless you revoked it, its token me@laptop still works on the host')
    // The line works without the checkout's knowledge of the host.
    expect(removed.out).toContain(
      `To revoke it: ssh me@vps 'cd -- '\\''torq'\\'' && docker compose exec -T gate torq-sim token --revoke '\\''me@laptop'\\'''`,
    )
    expect(await readHosts(root)).toEqual(new Map())
    await saveHost(root, 'web', { url: 'https://sims.example.com', token: TOKEN, tokenName: null })
    expect((await torq(root, ['sim-host', 'remove', 'web'])).out).toContain(
      'through a host saved over SSH: `torq sim-host token <ssh host> --revoke <token name>`',
    )
  })

  test('a refusal of the gate over SSH is told as one, not as a gate that is away', async () => {
    const root = await makeRnApp({})
    await saveHost(root, 'vps', { ssh: 'me@vps', dir: 'torq', token: TOKEN, tokenName: null })
    const on = world(() => ({ code: 1, stdout: '{"error":"there is no token of that name"}\n' }))
    const ran = await torq(root, ['sim-host', 'token', 'vps', '--revoke', 'nobody'], on)
    expect(ran.err).toContain(
      'the gate on me@vps refused: there is no token of that name. `torq sim-host token vps --list`',
    )
    expect(ran.err).not.toContain('docker compose')
    const away = world(() => ({ code: 255, stderr: 'no route' }))
    const lost = await torq(root, ['sim-host', 'token', 'vps', '--list'], away)
    expect(lost.err).toContain('did not answer: no route')
    expect(lost.err).toContain('`torq sim-host add <name> <target> --dir <dir>`')
  })

  test('token prints the one it makes, unmasked, on standard output alone', async () => {
    const root = await makeRnApp({})
    await saveHost(root, 'vps', { ssh: 'me@vps', dir: 'torq', token: TOKEN, tokenName: null })
    const fresh = `torq_sim_${'n'.repeat(43)}`
    const on = world(() => ({
      stdout: `{"name":"agent-1","kind":"agent","token":"${fresh}","expiresAt":"2027-03-22T00:00:00.000Z"}\n`,
    }))
    const ran = await torq(root, ['sim-host', 'token', 'vps', '--agent', '--expires', '7'], on)
    expect(ran.out).toBe(fresh)
    expect(ran.err).toContain('agent-1')
    expect(ran.err).toContain('2027-03-22')
    expect(ran.err).not.toContain(fresh)
    expect(on.ssh[0]?.at(-1)).toContain("torq-sim token '--kind' 'agent' '--expires' '7'")
  })

  test('token lists and revokes, and needs an SSH host', async () => {
    const root = await makeRnApp({})
    await saveHost(root, 'vps', { ssh: 'me@vps', dir: 'torq', token: TOKEN, tokenName: null })
    const list = world(() => ({
      stdout:
        '{"tokens":[{"name":"agent-1","kind":"agent","createdAt":"2026-12-22T00:00:00Z","expiresAt":"2027-03-22T00:00:00Z","lastUsedAt":null,"revokedAt":null}]}',
    }))
    expect((await torq(root, ['sim-host', 'token', 'vps', '--list'], list)).out).toBe(
      'agent-1  agent  expires 2027-03-22, last used -',
    )
    const gone = world(() => ({ stdout: '{"revoked":"agent-1"}' }))
    expect((await torq(root, ['sim-host', 'token', 'vps', '--revoke', 'agent-1'], gone)).out).toContain(
      'Revoked agent-1',
    )
    expect(gone.ssh[0]?.at(-1)).toContain("token '--revoke' 'agent-1'")
    expect((await torq(root, ['sim-host', 'token', 'vps', '--list', '--agent'])).err).toContain('go alone')
    await saveHost(root, 'web', { url: 'https://sims.example.com', token: TOKEN, tokenName: null })
    expect((await torq(root, ['sim-host', 'token', 'web'])).err).toContain('over SSH')
  })
})
