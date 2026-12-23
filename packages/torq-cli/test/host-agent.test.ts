// What an agent may do with a sim (docs/designs/sim-host.md, "Agents" and "Who is in control"): agent-device's real
// client, a whole gate, and a fake slot that runs the slot's own agent and proxy in front of a fake daemon.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createAgentDeviceClient } from 'agent-device'
import {
  AGENT_DEVICE_VERSION,
  COMMANDS,
  isAgentReadRoute,
  parseAgentRequest,
  REFUSED_COMMANDS,
  REFUSED_OPTIONS,
  DROPPED_FLAGS,
  LEASES,
} from '../src/sim/host/gate/agent-commands'
import { saveHost } from '../src/sim/host/hosts'
import { LIMITS, type AgentAccess, type LiveMessage, type PageMessage } from '../src/sim/host/protocol'
import { daemonStarter, SlotAgent, type Daemon } from '../src/sim/host/slot/agent'
import { project, torq, world } from './host-cli-helpers'
import {
  fakeSlot,
  ordered,
  rawRequest,
  settle,
  testGate,
  until,
  type FakeSlot,
  type LiveSocket,
  type TestGate,
} from './host-gate-fake'

const APP = 'com.example.beagle'
/** The name agent-device's client makes for a screenshot. */
const SHOT = '/tmp/agent-device-screenshot-1766397600000-k3j9x2.png'

interface Call {
  authorization: string | null
  text: string
  body: { params: { command?: string; meta?: Record<string, unknown>; token?: string } }
}

interface Made {
  ended: boolean
  /** Its process dies by itself: the connections close, and a moment later it is seen to be gone. */
  crash: (seenAfterMs?: number) => void
}

/** A daemon of agent-device's that answers everything, and holds a command whose name is in `held`. */
function daemons() {
  const calls: Call[] = []
  const held = new Set<string>()
  const made: Made[] = []
  const servers: { stop(force?: boolean): unknown }[] = []
  /** Lets every held command answer. */
  let released = Promise.withResolvers<void>()
  const release = (): void => {
    held.clear()
    released.resolve()
    released = Promise.withResolvers<void>()
  }
  /** While set, no daemon is up before it resolves. */
  const starting: { wait: Promise<void> | null } = { wait: null }
  const start = async (): Promise<Daemon> => {
    await starting.wait
    const one: Made = { ended: false, crash: () => undefined }
    made.push(one)
    const exited = Promise.withResolvers<void>()
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (request) => {
        const text = await request.text()
        const path = new URL(request.url).pathname
        if (path.startsWith('/artifacts')) return new Response('the bytes of a picture')
        const body = JSON.parse(text) as Call['body'] & { id: string; method: string }
        calls.push({ authorization: request.headers.get('authorization'), text, body })
        const { command } = body.params
        if (held.has(command ?? '')) await released.promise
        const data =
          command === 'press'
            ? { x: 270, y: 600, referenceWidth: 1080, referenceHeight: 2400 }
            : command === 'snapshot'
              ? { nodes: [], truncated: false }
              : {}
        return Response.json({ jsonrpc: '2.0', id: body.id, result: { ok: true, data } })
      },
    })
    servers.push(server)
    one.crash = (seenAfterMs = 0) => {
      void server.stop(true)
      setTimeout(() => exited.resolve(), seenAfterMs)
    }
    const end = (): void => {
      one.ended = true
      void server.stop(true)
      exited.resolve()
    }
    return { url: `http://127.0.0.1:${server.port}`, token: 'token-of-the-daemon', end, exited: exited.promise }
  }
  const stop = (): void => servers.forEach((server) => void server.stop(true))
  return { calls, held, release, starting, made, start, stop }
}

let gate: TestGate
let slot: FakeSlot
let person: string
let id: string
let daemon: ReturnType<typeof daemons>
let agent: SlotAgent
/** What the slot ran on the sim. */
let adb: string[]
/** Commands that fail on the sim, and what a command waits for there. */
let sim: { fails: string[]; wait: Promise<void> | null }

beforeEach(async () => {
  daemon = daemons()
  adb = []
  sim = { fails: [], wait: null }
  slot = fakeSlot()
  agent = new SlotAgent({
    startDaemon: daemon.start,
    adb: {
      run: async (args) => {
        const command = args.at(-1) as string
        adb.push(command)
        await sim.wait
        return { code: sim.fails.some((part) => command.includes(part)) ? 1 : 0, stdout: new Uint8Array(), stderr: '' }
      },
      background: () => ({ kill: () => undefined, exited: Promise.resolve() }),
    },
    // Fifty times as fast, so that the 5 seconds a command gets pass in a tenth of one. The 10 seconds a daemon gets to
    // start stay as they are: a test that holds the start may be slow to reach the take-over on a busy machine.
    clock: { now: Date.now, sleep: (ms) => Bun.sleep(ms === 10_000 ? ms : ms / 50) },
    lift: () => undefined,
    send: (message) => slot.send(message),
    log: () => undefined,
  })
  slot.agent = agent
  gate = await testGate({ slots: [slot] })
  person = await gate.token('person', 'owner')
  id = (await gate.claim(person, { update: null })).session.id
  await ordered(slot)
})
afterEach(async () => {
  await agent.close()
  await gate.stop()
  daemon.stop()
})

const open = async (): Promise<void> => {
  slot.send({ t: 'opened' })
  await gate.reaches(person, id, 'open')
}

const access = async (token = person): Promise<AgentAccess> =>
  (await (await gate.call(`/v1/sessions/${id}/agent`, token, { method: 'POST' })).json()) as AgentAccess

const route = (path: string): string => `/v1/sessions/${id}/agent-device/${path}`

/** A request as agent-device's client writes it. */
const rpc = (command: string, positionals: string[] = [], more: Record<string, unknown> = {}): string =>
  JSON.stringify({
    jsonrpc: '2.0',
    id: 'a1',
    method: 'agent_device.command',
    params: {
      session: `torq-${id}`,
      command,
      positionals,
      flags: { stateDir: '/home/me/.agent-device', daemonBaseUrl: 'https://sims.example.com' },
      meta: { requestId: 'a1', debug: false, cwd: '/home/me/app' },
      token: 'the-token-the-client-puts-here',
      ...more,
    },
  })

interface Answer {
  status: number
  code: string | undefined
  reason: string | undefined
  message: string
}

async function send(token: string | null, body: string, init: RequestInit = {}): Promise<Answer> {
  const response = await gate.call(route('rpc'), token, { method: 'POST', body, ...init })
  const { error } = (await response.json()) as {
    error?: { message: string; data?: { code: string; details?: { reason: string } } }
  }
  return {
    status: response.status,
    code: error?.data?.code,
    reason: error?.data?.details?.reason,
    message: error?.message ?? '',
  }
}

const run = (token: string, command: string, positionals: string[] = [], more: Record<string, unknown> = {}) =>
  send(token, rpc(command, positionals, more))

async function client(token?: string) {
  const got = await access()
  return createAgentDeviceClient({
    daemonBaseUrl: `${gate.url}/v1/sessions/${id}/agent-device`,
    daemonAuthToken: token ?? got.token,
    session: got.session,
    stateDir: await mkdtemp(join(tmpdir(), 'torq-agent-device-')),
  })
}

/** The page of a person, and it takes over. */
async function takeOver(): Promise<LiveSocket> {
  const page = gate.page(await gate.enter(person, id, 'p'), id)
  await until(() => page.messages.length > 0)
  page.send(JSON.stringify({ t: 'take' } satisfies PageMessage))
  return page
}
const controlOf = (page: LiveSocket) => {
  const last = page.messages.filter((message) => message.t === 'control').at(-1) as
    Extract<LiveMessage, { t: 'control' }> | undefined
  return last === undefined ? '' : `${last.by}${last.stopping ? ', stopping' : ''}`
}
const driving = (page: LiveSocket) => until(() => controlOf(page) === 'person', 'the person to drive')
const marks = (page: LiveSocket): string[] =>
  page.messages.flatMap((message) => (message.t === 'mark' ? [message.mark.text] : []))

describe('before the session is open', () => {
  test('the client is told the host is there, and every command is refused', async () => {
    const device = await client()
    await expect(device.capture.snapshot({ interactiveOnly: true })).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      details: { reason: 'not_open' },
    })
    await expect(device.command.home()).rejects.toMatchObject({ details: { reason: 'not_open' } })
    expect(daemon.made).toHaveLength(0)
    expect(slot.got.some((message) => message.t === 'start-agent')).toBeFalse()
  })

  test('a check refuses them too', async () => {
    const checking = await testGate()
    try {
      const owner = await checking.token('person', 'owner')
      const sid = (await checking.claim(owner)).session.id
      const made = await checking.call(`/v1/sessions/${sid}/agent`, owner, { method: 'POST' })
      const { token } = (await made.json()) as AgentAccess
      for (const command of ['snapshot', 'home']) {
        const path = `/v1/sessions/${sid}/agent-device/rpc`
        const answer = await checking.call(path, token, { method: 'POST', body: rpc(command) })
        expect([command, answer.status]).toEqual([command, 409])
      }
    } finally {
      await checking.stop()
    }
  })

  test('once it is open the daemon starts, and the commands run', async () => {
    const device = await client()
    await open()
    await until(() => daemon.made.length === 1, 'the daemon')
    await device.capture.snapshot({ interactiveOnly: true })
    await device.interactions.press({ ref: '@e1' })
    await device.devices.list()
    await device.apps.open({ app: APP })
    await device.command.home()
    expect(daemon.calls.map((call) => call.body.params.command)).toEqual([
      'snapshot',
      'press',
      'devices',
      'open',
      'home',
    ])
  })
})

describe('who may ask', () => {
  beforeEach(open)

  test("the lease that agent-device's command line takes before its first command", async () => {
    const { token } = await access()
    const lease = JSON.stringify({
      jsonrpc: '2.0',
      id: 'a1',
      method: 'agent_device.lease.allocate',
      params: {
        ...{
          session: `torq-${id}`,
          tenantId: 'proxy',
          runId: 'proxy-5240',
          leaseProvider: 'proxy',
          platform: 'android',
        },
        ...{ clientId: '5240', leaseId: '5f48', ttlMs: 300_000, backend: 'android-instance', sessionExplicit: true },
      },
    })
    expect((await send(token, lease)).status).toBe(200)
  })

  test('only a token in the header, and a session token only for its own session and these routes', async () => {
    const { token } = await access()
    expect((await send(null, rpc('snapshot'))).status).toBe(401)
    const cookie = await gate.enter(person, id, 'p')
    expect((await send(null, rpc('snapshot'), { headers: { cookie } })).status).toBe(401)
    const other = `/v1/sessions/${id === 'aaaa' ? 'bbbb' : 'aaaa'}/agent-device/rpc`
    expect((await gate.call(other, token, { method: 'POST', body: rpc('snapshot') })).status).toBe(404)
    expect((await gate.call('/v1/sessions', token)).status).toBe(403)
    expect((await gate.call(`/v1/sessions/${id}/agent`, token, { method: 'POST' })).status).toBe(403)
    const mine = await gate.token('agent', 'ci')
    expect((await gate.call(`/v1/sessions/${id}/agent`, mine, { method: 'POST' })).status).toBe(404)
  })

  test('a session token ends with the token that asked for it, and with the session', async () => {
    const second = await gate.token('person', 'second')
    const { token } = await access(second)
    expect((await run(token, 'snapshot')).status).toBe(200)
    await gate.command(['--revoke', 'second'])
    expect((await run(token, 'snapshot')).status).toBe(401)

    const { token: last } = await access()
    await gate.call(`/v1/sessions/${id}`, person, { method: 'DELETE' })
    await gate.reaches(person, id, 'ended')
    await until(async () => (await gate.call(route('health'), last)).status === 401, 'the token to end')
  })

  test('the slot gets the request written again, without the token and what the client says of itself', async () => {
    const { token } = await access()
    expect((await run(token, 'snapshot')).status).toBe(200)
    const [call] = daemon.calls
    expect(call?.authorization).toBe('Bearer token-of-the-daemon')
    for (const secret of [token, slot.secret, 'the-token-the-client-puts-here', '/home/me', 'sims.example.com'])
      expect(call?.text).not.toContain(secret)
    expect(call?.body.params.meta).toEqual({ requestId: 'a1' })
  })
})

describe('what is refused', () => {
  let token: string
  beforeEach(async () => {
    await open()
    token = (await access()).token
  })

  test('commands that are not on the list, and options that name a file or stop the sim', async () => {
    const refused = [
      rpc('install', [APP, '/tmp/x.apk']),
      rpc('record', ['start']),
      rpc('batch'),
      rpc('clipboard', ['read']),
      rpc('frobnicate'),
      rpc('snapshot', [], { flags: { out: '/etc/passwd' } }),
      rpc('open', [APP], { flags: { saveScript: true } }),
      rpc('close', [], { flags: { shutdown: true } }),
      rpc('open', [APP], { runtime: { launchUrl: 'file:///data' } }),
      rpc('open', ['com.android.settings']),
      rpc('open', ['file:///sdcard/a']),
      rpc('open', ['intent:#Intent;end']),
      rpc('logs', ['path']),
      rpc('settings', ['location', 'on']),
      rpc('screenshot', ['/tmp/mine.png']),
      rpc('screenshot', [], { flags: { out: '/data/box/adbkey' } }),
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'agent_device.upload', params: {} }),
    ]
    for (const body of refused)
      expect(await send(token, body)).toMatchObject({ status: 403, code: 'UNSUPPORTED_OPERATION' })
    expect((await run(token, 'install')).message).toBe('This host does not allow install')
    expect(daemon.calls).toHaveLength(0)
  })

  test("a screenshot under the client's name, with the caller's own file beside it", async () => {
    const meta = { requestId: 'a1', clientArtifactPaths: { path: '/home/me/app/a.png' } }
    expect((await run(token, 'screenshot', [SHOT], { meta })).status).toBe(200)
    expect((await run(token, 'screenshot', [], { flags: { out: SHOT } })).status).toBe(200)
  })

  test('more than one request, and a body over 1 MB', async () => {
    expect((await send(token, `[${rpc('snapshot')},${rpc('snapshot')}]`)).status).toBe(400)
    expect((await send(token, 'not json')).status).toBe(400)
    const long = rpc('type', ['a'.repeat(1024 * 1024)])
    expect(await send(token, long)).toMatchObject({ status: 400, message: 'The request is larger than 1 MB' })
    expect(daemon.calls).toHaveLength(0)
  })

  test('a screenshot that would change the sim, so a read stays one', async () => {
    const shot = (flags: Record<string, unknown>) => run(token, 'screenshot', [SHOT], { flags })
    expect((await shot({ screenshotNormalizeStatusBar: true })).status).toBe(403)
    expect((await shot({ screenshotNoStabilize: false })).status).toBe(403)
    expect(daemon.calls).toHaveLength(0)
    expect((await shot({ screenshotNoStabilize: true })).status).toBe(200)
    // Set to false it asks for nothing.
    expect((await shot({ screenshotNormalizeStatusBar: false })).status).toBe(200)
  })

  test('routes that are not agent-device commands or what they left', async () => {
    expect((await gate.call(route('upload'), token, { method: 'POST', body: 'x' })).status).toBe(404)
    expect((await gate.call(route('rpc'), token)).status).toBe(404)
    expect((await gate.call(route('sessions/other%3Aone/requests/1/diagnostics'), token)).status).toBe(404)
    const file = await gate.call(route('artifacts/abc'), token)
    expect(file.headers.get('content-type')).toBe('application/octet-stream')
    expect(await file.text()).toBe('the bytes of a picture')
  })
})

describe('while a person drives', () => {
  beforeEach(open)

  test('a change is refused and reading still works', async () => {
    const device = await client()
    await device.command.home()
    const page = await takeOver()
    await driving(page)
    await expect(device.interactions.press({ ref: '@e1' })).rejects.toMatchObject({
      code: 'DEVICE_IN_USE',
      details: { reason: 'human_control_active' },
    })
    await device.capture.snapshot({ interactiveOnly: true })
    expect(daemon.calls.map((call) => call.body.params.command)).toEqual(['home', 'snapshot'])
    expect(daemon.made).toHaveLength(1)
    // The agent has used the sim, so its keyboard may be the one that is set.
    expect(adb).toEqual(['ime reset'])
  })

  test('a command that does not end is ended with the daemon', async () => {
    const { token } = await access()
    daemon.held.add('scroll')
    const running = run(token, 'scroll', ['down'])
    await until(() => daemon.calls.length === 1, 'the scroll')
    const page = await takeOver()
    expect(await running).toMatchObject({ status: 423, reason: 'human_control_active' })
    await driving(page)
    expect(daemon.made.map((one) => one.ended)).toEqual([true, false])
    expect(adb).toEqual([
      'am force-stop com.callstack.agentdevice.snapshothelper',
      'am force-stop com.callstack.agentdevice.imehelper',
      'ime reset',
    ])
    expect((await run(token, 'snapshot')).message).toContain('open the app again')

    page.send(JSON.stringify({ t: 'give' } satisfies PageMessage))
    await until(() => controlOf(page) === 'nobody')
    expect((await run(token, 'snapshot')).status).toBe(200)
  })

  test('a command whose caller gave up may go on, so the daemon is ended too', async () => {
    const { token } = await access()
    daemon.held.add('type')
    const stop = new AbortController()
    const given = gate
      .call(route('rpc'), token, { method: 'POST', body: rpc('type', ['hello']), signal: stop.signal })
      .catch(() => 'given up')
    await until(() => daemon.calls.length === 1, 'the typing')
    stop.abort()
    expect(await given).toBe('given up')
    // The slot hears of it from the gate.
    await Bun.sleep(100)
    await driving(await takeOver())
    expect(daemon.made[0]?.ended).toBeTrue()
  })
})

describe('the tape', () => {
  beforeEach(open)

  test('has the agent’s commands, never what it typed or a whole address', async () => {
    const { token } = await access()
    const page = gate.live(person, id)
    await until(() => page.messages.length > 0)
    await run(token, 'type', ['my password 1234'])
    await run(token, 'fill', ['@e2', 'me@example.com'])
    await run(token, 'find', ['Password', 'fill', 'hunter2'])
    await run(token, 'open', [APP, 'beagle://reset?code=9911'])
    await run(token, 'press', ['@e1'])
    for (let times = 0; times < 3; times++) await run(token, 'snapshot')
    await run(token, 'back')
    await until(() => marks(page).includes('back'))
    expect(marks(page).filter((text) => !text.startsWith('Opened'))).toEqual(
      expect.arrayContaining([
        'type, typed 16 characters',
        'fill, typed 14 characters',
        'find Password, typed 7 characters',
        'open beagle:',
        'press @e1',
        'snapshot (3 times)',
        'back',
      ]),
    )
    const all = JSON.stringify(page.messages)
    for (const typed of ['password 1234', 'me@example.com', 'hunter2', '9911']) expect(all).not.toContain(typed)
    expect(gate.logs.join('\n')).not.toContain('hunter2')
  })

  test('a tap is shown where agent-device says it was', async () => {
    const { token } = await access()
    const page = gate.live(person, id)
    await until(() => page.messages.length > 0)
    await run(token, 'press', ['@e1'])
    const touch = await until(() => page.messages.find((message) => message.t === 'touch'))
    expect(touch).toEqual({ t: 'touch', x: 0.25, y: 0.25, by: 'agent' })
  })
})

describe('what the slot answers is not trusted', () => {
  beforeEach(open)

  test('a page instead of an answer, and the secret in one', async () => {
    const { token } = await access()
    let answer = (): Response => new Response(`<script>${slot.secret}</script>`, { headers: { 'set-cookie': 'a=b' } })
    slot.agent = { handle: async () => answer(), start: () => undefined, stop: async () => undefined, free: () => {} }
    const bad = await gate.call(route('rpc'), token, { method: 'POST', body: rpc('snapshot') })
    expect(bad.status).toBe(502)
    expect(await bad.text()).not.toContain(slot.secret)

    answer = () =>
      new Response(JSON.stringify({ said: slot.secret }), {
        headers: { 'content-type': 'text/html', 'set-cookie': 'a=b', 'x-agent-device-note': slot.secret },
      })
    const masked = await gate.call(route('rpc'), token, { method: 'POST', body: rpc('snapshot') })
    expect(masked.headers.get('content-type')).toBe('application/json')
    expect(masked.headers.get('set-cookie')).toBeNull()
    expect(masked.headers.get('x-agent-device-note')).toBe('***')
    expect(await masked.json()).toEqual({ said: '***' })
  })
})

describe('torq sim agent', () => {
  test('prints what an agent needs, and the token once', async () => {
    await open()
    const p = await project(gate)
    await saveHost(p.root, 'vps', { url: gate.url, token: person, tokenName: 'owner' })

    const ran = await torq(p.root, ['sim', 'agent', `vps/${id}`], world())
    expect(ran.code).toBe(0)
    const token = /torq_sim_[\w-]{43}/.exec(ran.out)?.[0] as string
    expect(ran.out).toMatch(
      new RegExp(
        `The agent can use sim vps/${id}\\. As things stand it ends at \\d\\d:\\d\\d\\. Using it moves that later, up to`,
      ),
    )
    expect(ran.out).toContain(`export AGENT_DEVICE_SESSION=torq-${id}`)
    expect(ran.out).toContain(
      `npx agent-device@0.22.8 connect proxy --daemon-base-url ${gate.url}/v1/sessions/${id}/agent-device`,
    )
    expect(ran.out).toContain(`npx agent-device@0.22.8 open ${APP} --platform android`)
    expect(ran.out).not.toContain(person)
    expect((await run(token, 'snapshot')).status).toBe(200)

    const json = await torq(p.root, ['sim', 'agent', id, '--json'], world())
    expect(JSON.parse(json.out)).toMatchObject({
      session: `torq-${id}`,
      applicationId: APP,
      version: '0.22.8',
      mcp: { command: 'npx', args: ['agent-device@0.22.8', 'mcp'] },
    })
    expect(JSON.parse(json.out).mcp.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN).toBe(JSON.parse(json.out).token)
  })
})

describe('the list of commands', () => {
  const dist = dirname(Bun.resolveSync('agent-device', import.meta.dir))
  const source = readdirSync(dist, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.js'))
    .map((file) => readFileSync(join(dist, file), 'utf8'))
    .join('\n')
  const found = (...patterns: RegExp[]): string[] =>
    [...new Set(patterns.flatMap((pattern) => [...source.matchAll(pattern)].map((match) => match[1] as string)))].sort()

  test('names every command of the pinned agent-device', () => {
    const commands = found(
      /\{name:`([a-z][a-z0-9_-]*)`,(?:deviceClaimPolicy|catalog|\.\.\.|carriesScreenGeometry|compositeResource|frameworkTier|recordingEffect|recordsSessionAction)/g,
      /name:`([a-z][a-z0-9_-]*)`,effect:`/g,
    )
    expect(commands.length).toBeGreaterThan(80)
    const listed = [...Object.keys(COMMANDS), ...Object.values(LEASES), ...REFUSED_COMMANDS]
    expect(commands.filter((name) => !listed.includes(name))).toEqual([])
  })

  test('names every option of it', () => {
    const options = found(/key:`([A-Za-z][A-Za-z0-9]*)`,names:\[`-/g)
    expect(options.length).toBeGreaterThan(160)
    const taken = (name: string): boolean =>
      DROPPED_FLAGS.includes(name) ||
      Object.values(COMMANDS).some((command) => Object.hasOwn(command.flags ?? {}, name)) ||
      ['platform', 'target', 'serial', 'deviceKey', 'runId', 'leaseId', 'leaseBackend', 'leaseProvider'].includes(
        name,
      ) ||
      ['clientId', 'tenant', 'sessionIsolation', 'session'].includes(name)
    expect(options.filter((name) => !taken(name) && !REFUSED_OPTIONS.includes(name))).toEqual([])
  })

  test('is made for the version that is installed here and in the image', () => {
    const read = (path: string) => JSON.parse(readFileSync(join(import.meta.dir, '..', path), 'utf8'))
    expect(read('docker/sim/agent-device/package.json').dependencies['agent-device']).toBe(AGENT_DEVICE_VERSION)
    expect(read('package.json').devDependencies['agent-device']).toBe(AGENT_DEVICE_VERSION)
    expect(read('package.json').devDependencies['@agent-device/proxy']).toBe(AGENT_DEVICE_VERSION)
  })

  test('a find that could be read as a change is one', () => {
    const change = (...positionals: string[]) =>
      parseAgentRequest(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'agent_device.command',
          params: { session: 's', command: 'find', positionals },
        }),
        { applicationId: APP },
      ).change
    expect(change('Save', 'exists')).toBeFalse()
    expect(change('text', 'Save', 'get', 'text')).toBeFalse()
    expect(change('Save')).toBeTrue()
    expect(change('any', 'exists')).toBeTrue()
    expect(change('any', 'Save', 'exists')).toBeTrue()
  })
})

const HELPERS_STOPPED = [
  'am force-stop com.callstack.agentdevice.snapshothelper',
  'am force-stop com.callstack.agentdevice.imehelper',
  'ime reset',
]

const APP_OF = { applicationId: APP }
const parsed = (command: string, positionals: string[]) =>
  parseAgentRequest(
    JSON.stringify({ jsonrpc: '2.0', method: 'agent_device.command', params: { session: 's', command, positionals } }),
    APP_OF,
  )

describe('the arguments of a command', () => {
  test('an address that leads into the slot is refused, however it is written', () => {
    const hosts = [
      ...['localhost:7789', 'LOCALHOST:1', 'a.localhost:1', 'localhost.:1', '127.0.0.1:7789', '127.1:5554'],
      ...['127.255.0.9:1', '2130706433:1', '0x7f.0.0.1:1', '%31%32%37.0.0.1:1', '0.0.0.0:1', '0:1', '[::1]:1'],
      ...['[::]:1', '[0:0:0:0:0:0:0:1]:1', '[::ffff:127.0.0.1]:1', '[::ffff:0.0.0.0]:1', 'me@127.0.0.1:1'],
      // No port, so agent-device forwards nothing today. It is refused all the same.
      ...['localhost', '127.0.0.1'],
      // What can't be read, with a port.
      ...['[zz]:80', 'a%00b:80'],
    ]
    const addresses = hosts.flatMap((host) => [`beagle://${host}/x`, `http://${host}/`])
    for (const address of [...addresses, 'http:127.0.0.1:5555'])
      expect(() => parsed('open', [APP, address])).toThrow('This host does not allow open with these arguments')
  })

  test('other addresses pass, and none without the app', () => {
    for (const address of [
      ...['beagle://reset?code=1', 'beagle:home', 'https://example.com:8080/a', 'http://10.0.2.2:8081/'],
      ...['exp://192.168.1.4:8081', 'https://127.example.com/', 'https://localhost.example.com/'],
    ])
      expect(parsed('open', [APP, address]).command).toBe('open')
    expect(() => parsed('open', ['https://example.com/'])).toThrow('does not allow open')
  })

  test('logs mark takes one short argument, and is a change', () => {
    expect(parsed('logs', ['mark', 'a'.repeat(200)]).change).toBeTrue()
    expect(parsed('logs', ['mark']).change).toBeTrue()
    expect(parsed('logs', ['read']).change).toBeFalse()
    expect(() => parsed('logs', ['mark', 'a'.repeat(201)])).toThrow('logs with these arguments')
    expect(() => parsed('logs', ['mark', 'a', 'b'])).toThrow('logs with these arguments')
  })

  test('none holds a NUL, and no artifact’s name steps out of its folder', () => {
    expect(() => parsed('type', ['a\0b'])).toThrow('type with these arguments')
    expect(isAgentReadRoute('artifacts/a..b', 'abcd')).toBeFalse()
    expect(isAgentReadRoute('artifacts/a.b', 'abcd')).toBeTrue()
  })

  test('diagnostics are those of this session, under the tenant of its client or under none', () => {
    const route = (session: string) => isAgentReadRoute(`sessions/${session}/requests/r1/diagnostics`, 'abcd')
    for (const session of ['torq-abcd', 'proxy%3Atorq-abcd', 'proxy:torq-abcd'])
      expect([session, route(session)]).toEqual([session, true])
    for (const session of ['torq-efgh', 'proxy%3Atorq-efgh', 'a%3Ab%3Atorq-abcd', '..%3Atorq-abcd', 'x%2F%3Atorq-abcd'])
      expect([session, route(session)]).toEqual([session, false])
  })
})

/** A request to the slot's own agent, as the gate would send it. */
const toSlot = (route: string, command?: string): Promise<Response> =>
  agent.handle(
    new Request(`http://slot/agent-device/${route}`, {
      method: command === undefined ? 'GET' : 'POST',
      body: command === undefined ? undefined : rpc(command),
    }),
    route,
  )

describe('a take-over', () => {
  beforeEach(open)

  test('before the agent touched anything runs nothing on the sim', async () => {
    await access()
    await until(() => daemon.made.length === 1, 'the daemon')
    await driving(await takeOver())
    expect(adb).toEqual([])
  })

  test('a keyboard that can’t be put back beside a daemon that stays is only logged', async () => {
    const { token } = await access()
    await run(token, 'home')
    sim.fails = ['ime reset']
    await driving(await takeOver())
    expect(adb).toEqual(['ime reset'])
  })

  for (const failing of ['force-stop', 'ime reset']) {
    test(`says nothing when the daemon was ended and ${failing} fails`, async () => {
      const { token } = await access()
      daemon.held.add('scroll')
      const running = run(token, 'scroll', ['down'])
      await until(() => daemon.calls.length === 1, 'the scroll')
      sim.fails = [failing]
      const page = await takeOver()
      await running
      await until(() => adb.length === 3, 'the commands on the sim')
      await settle()
      expect(controlOf(page)).toBe('person, stopping')
    })
  }

  test('runs what it needs on the sim all at once, so a slow sim costs one limit and not three', async () => {
    const { token } = await access()
    daemon.held.add('scroll')
    const running = run(token, 'scroll', ['down'])
    await until(() => daemon.calls.length === 1, 'the scroll')
    const slow = Promise.withResolvers<void>()
    sim.wait = slow.promise
    const page = await takeOver()
    await running
    await until(() => adb.length === 3, 'all three at once')
    expect(adb).toEqual(HELPERS_STOPPED)
    slow.resolve()
    await driving(page)
  })

  test('while the daemon starts, refuses the command that waits for it', async () => {
    const starting = Promise.withResolvers<void>()
    daemon.starting.wait = starting.promise
    const { token } = await access()
    const waiting = run(token, 'press', ['@e1'])
    await until(() => slot.got.some((message) => message.t === 'start-agent'), 'the start')
    await settle()
    const page = await takeOver()
    await driving(page)
    starting.resolve()
    const refused = await waiting
    expect(refused).toMatchObject({ status: 423, reason: 'human_control_active' })
    expect(refused.message).toContain('person_in_control')
    expect(daemon.calls).toHaveLength(0)
  })

  test('after one that ended the daemon for a command its caller gave up, the next leaves it running', async () => {
    const { token } = await access()
    daemon.held.add('type')
    const stop = new AbortController()
    const given = gate
      .call(route('rpc'), token, { method: 'POST', body: rpc('type', ['hello']), signal: stop.signal })
      .catch(() => 'given up')
    await until(() => daemon.calls.length === 1, 'the typing')
    stop.abort()
    await given
    // The slot hears of it from the gate.
    await Bun.sleep(100)
    const page = await takeOver()
    await driving(page)
    daemon.release()
    page.send(JSON.stringify({ t: 'give' } satisfies PageMessage))
    await until(() => controlOf(page) === 'nobody')
    adb.length = 0
    page.send(JSON.stringify({ t: 'take' } satisfies PageMessage))
    await driving(page)
    expect(daemon.made.map((one) => one.ended)).toEqual([true, false])
    expect(adb).toEqual(['ime reset'])
  })

  test('while the next daemon starts, ends that one too and uses a third', async () => {
    const { token } = await access()
    daemon.held.add('scroll')
    const running = run(token, 'scroll', ['down'])
    await until(() => daemon.calls.length === 1, 'the scroll')
    daemon.made[0]!.crash()
    await running
    await until(() => daemon.made[0]!.ended, 'the end of its process group')
    const starting = Promise.withResolvers<void>()
    daemon.starting.wait = starting.promise
    const waiting = run(token, 'snapshot')
    await settle()
    await driving(await takeOver())
    starting.resolve()
    expect(await waiting).toMatchObject({ status: 423, reason: 'human_control_active' })
    await until(() => daemon.made.length === 3, 'the third')
    await settle()
    expect(daemon.made.map((one) => one.ended)).toEqual([true, true, false])
  })

  for (const [when, seenAfterMs] of [
    ['is seen to be gone first', 0],
    ['is seen to be gone after its connection closed', 3],
  ] as const) {
    test(`cleans up after a daemon that died under a change and ${when}`, async () => {
      const { token } = await access()
      daemon.held.add('scroll')
      const running = run(token, 'scroll', ['down'])
      await until(() => daemon.calls.length === 1, 'the scroll')
      daemon.made[0]!.crash(seenAfterMs)
      expect((await running).status).toBeGreaterThanOrEqual(500)
      await until(() => daemon.made[0]!.ended, 'the end of its process group')
      await driving(await takeOver())
      expect(adb).toEqual(HELPERS_STOPPED)
      expect((await run(token, 'snapshot')).message).toContain('open the app again')
    })
  }
})

describe('a request that outlives what allowed it', () => {
  beforeEach(open)

  /** Sends the head and the start of the body, and the rest when told. */
  function heldBack(token: string) {
    const body = rpc('type', ['after the revoke'])
    const rest = Promise.withResolvers<void>()
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode(body.slice(0, 10)))
        await rest.promise
        controller.enqueue(new TextEncoder().encode(body.slice(10)))
        controller.close()
      },
    })
    const answer = gate.call(route('rpc'), token, { method: 'POST', body: stream, duplex: 'half' } as RequestInit)
    return { answer, send: rest.resolve }
  }

  test('a token revoked while the body came is refused', async () => {
    const { token } = await access(await gate.token('person', 'second'))
    await until(() => daemon.made.length === 1, 'the daemon')
    const held = heldBack(token)
    await settle()
    await gate.command(['--revoke', 'second'])
    held.send()
    expect((await held.answer).status).toBe(401)
    expect(daemon.calls).toHaveLength(0)
  })

  test('the server’s limit on a quiet request is lifted only once the body is here', async () => {
    const probe = Bun.serve({ port: 0, fetch: () => new Response() })
    const lifted = spyOn(Object.getPrototypeOf(probe) as typeof probe, 'timeout')
    try {
      const { token } = await access()
      const held = heldBack(token)
      await settle()
      expect(lifted).not.toHaveBeenCalled()
      held.send()
      expect((await held.answer).status).toBe(200)
      expect(lifted).toHaveBeenCalled()
    } finally {
      lifted.mockRestore()
      await probe.stop(true)
    }
  })

  test('a revoke ends the command that runs', async () => {
    const { token } = await access(await gate.token('person', 'second'))
    daemon.held.add('type')
    const running = run(token, 'type', ['hello'])
    await until(() => daemon.calls.length === 1, 'the typing')
    await gate.command(['--revoke', 'second'])
    expect((await running).status).toBe(401)
  })

  test('the end of the session ends the command that runs, also one of a token that lives on', async () => {
    await access()
    daemon.held.add('type')
    const running = run(person, 'type', ['hello'])
    await until(() => daemon.calls.length === 1, 'the typing')
    await gate.call(`/v1/sessions/${id}`, person, { method: 'DELETE' })
    expect((await running).status).toBe(502)
  })

  test('15 minutes end a command', async () => {
    const real = AbortSignal.timeout.bind(AbortSignal)
    const limit = spyOn(AbortSignal, 'timeout').mockImplementation((ms) => real(ms === 15 * 60_000 ? 50 : ms))
    try {
      const { token } = await access()
      daemon.held.add('type')
      expect((await run(token, 'type', ['hello'])).status).toBe(502)
    } finally {
      limit.mockRestore()
    }
  })
})

describe('at most four requests of a session at once', () => {
  beforeEach(open)

  test('a fifth is told to try again, and in words the client shows', async () => {
    const device = await client()
    const { token } = await access()
    daemon.held.add('wait')
    const held = [1, 2, 3, 4].map(() => run(token, 'wait', ['1']))
    await until(() => daemon.calls.length === 4, 'four commands')
    await expect(device.capture.snapshot({ interactiveOnly: true })).rejects.toMatchObject({
      message: expect.stringContaining('Try again'),
      details: { reason: 'busy' },
    })
    expect((await run(token, 'snapshot')).status).toBe(429)
    expect((await gate.call(route('artifacts/abc'), token)).status).toBe(429)
    expect(daemon.calls).toHaveLength(4)
    daemon.release()
    await Promise.all(held)
    expect((await run(token, 'snapshot')).status).toBe(200)
  })
})

describe('bodies of a token that are on the way', () => {
  beforeEach(open)

  test('are 8 at most, so slow ones do not pile up in memory', async () => {
    const { token } = await access()
    const body = rpc('snapshot')
    const headers = { authorization: `Bearer ${token}`, 'content-length': String(body.length) }
    const held = await Promise.all(
      Array.from({ length: 8 }, () => rawRequest(gate.url, route('rpc'), headers, body.slice(0, 10))),
    )
    await settle()
    expect(await run(token, 'snapshot')).toMatchObject({ status: 429, reason: 'busy' })
    for (const one of held) one.close()
    await until(async () => (await run(token, 'snapshot')).status === 200, 'room for the next one')
  })

  test('are counted for the token that asked for the session token, not for each of those', async () => {
    const first = (await access()).token
    const second = (await access()).token
    const body = rpc('snapshot')
    const headers = { authorization: `Bearer ${first}`, 'content-length': String(body.length) }
    const held = await Promise.all(
      Array.from({ length: 8 }, () => rawRequest(gate.url, route('rpc'), headers, body.slice(0, 10))),
    )
    await settle()
    expect(await run(second, 'snapshot')).toMatchObject({ status: 429, reason: 'busy' })
    for (const one of held) one.close()
    await until(async () => (await run(second, 'snapshot')).status === 200, 'room for the next one')
  })

  test('are not waited for when one says it is larger than 1 MB', async () => {
    const { token } = await access()
    const headers = { authorization: `Bearer ${token}`, 'content-length': '50000000' }
    const announced = await rawRequest(gate.url, route('rpc'), headers, '{')
    expect(await announced.status()).toBe(400)
    announced.close()
  })
})

describe('the tape and who drives', () => {
  beforeEach(open)

  const watching = async (): Promise<LiveSocket> => {
    const page = gate.live(person, id)
    await until(() => page.messages.length > 0)
    return page
  }

  test('a token is masked before the text is cut', async () => {
    const { token } = await access()
    const page = await watching()
    await run(token, 'press', [`label="aaaaaaaaaaaaaa ${token}"`])
    await run(token, 'find', [`aaaaaaaaaaaaaaaaaaaa ${token}`, 'click'])
    await until(() => marks(page).some((text) => text.startsWith('find')))
    expect(marks(page).join()).toContain('***')
    expect(marks(page).join()).not.toContain('torq_sim_')
  })

  test('an agent without a command for 60 seconds drives no more, but not while one runs', async () => {
    const { token } = await access()
    const page = await watching()
    daemon.held.add('type')
    const running = run(token, 'type', ['hello'])
    await until(() => controlOf(page) === 'agent')
    gate.advance(61_000)
    await settle()
    expect(controlOf(page)).toBe('agent')
    daemon.release()
    await running
    gate.advance(61_000)
    await until(() => controlOf(page) === 'nobody', 'the agent to be done')
  })

  test('a tap that ends after a person has taken over is not shown as the agent’s', async () => {
    const { token } = await access()
    const page = await watching()
    daemon.held.add('press')
    const running = run(token, 'press', ['@e1'])
    await until(() => daemon.calls.length === 1, 'the tap')
    const driver = await takeOver()
    await until(() => controlOf(driver) === 'person, stopping')
    daemon.release()
    await running
    await driving(driver)
    await settle()
    expect(page.messages.some((message) => message.t === 'touch')).toBeFalse()
  })

  test('reads are marked 1000 times at most, and do not count towards the 5000 marks that end a session', async () => {
    const { token } = await access()
    const page = await watching()
    for (let times = 0; times < 1100; times++) await run(token, 'wait', [String(1 + (times % 2))])
    for (let times = 0; times < 4500; times += 4) await Promise.all([1, 2, 3, 4].map(() => run(token, 'back')))
    await until(() => marks(page).filter((text) => text === 'back').length === 4500, 'the marks')
    expect(marks(page).filter((text) => text.startsWith('wait'))).toHaveLength(1000)
    expect((await gate.session(person, id)).state).toBe('open')
  }, 60_000)
})

describe('between the gate and the slot', () => {
  beforeEach(open)

  /** A slot that answers as the test says, and keeps the headers it got. */
  function answers(answer: () => Response): Headers[] {
    const got: Headers[] = []
    slot.agent = {
      handle: async (request) => {
        got.push(request.headers)
        return answer()
      },
      start: () => undefined,
      stop: async () => undefined,
      free: () => undefined,
    }
    return got
  }
  const ask = (token: string, path = 'rpc', headers: Record<string, string> = {}) =>
    gate.call(route(path), token, path === 'rpc' ? { method: 'POST', body: rpc('snapshot'), headers } : { headers })

  test('a session holds 20 tokens, and the oldest makes room', async () => {
    const tokens: string[] = []
    for (let made = 0; made < 21; made++) tokens.push((await access()).token)
    expect((await ask(tokens[0] as string, 'health')).status).toBe(401)
    expect((await ask(tokens[1] as string, 'health')).status).toBe(200)
  })

  test('the client’s token and tenant headers are not passed on, its others are', async () => {
    const got = answers(() => Response.json({}))
    const headers = { 'x-agent-device-token': 'mine', 'x-agent-device-tenant': 'other', 'x-agent-device-note': 'ok' }
    expect((await ask((await access()).token, 'rpc', headers)).status).toBe(200)
    expect(got[0]?.get('x-agent-device-token')).toBeNull()
    expect(got[0]?.get('x-agent-device-tenant')).toBeNull()
    expect(got[0]?.get('x-agent-device-note')).toBe('ok')
  })

  test('a file is asked for under the tenant its client names, and nothing else is', async () => {
    const got = answers(() => Response.json({}))
    const { token } = await access()
    const tenant = (value: string) => ({ 'x-agent-device-tenant': value })
    await ask(token, 'artifacts/a1', tenant('proxy'))
    await ask(token, 'artifacts/a1', tenant('a b'))
    await ask(token, 'artifacts', tenant('proxy'))
    expect(got.map((headers) => headers.get('x-agent-device-tenant'))).toEqual(['proxy', null, null])
  })

  test('a file that holds the slot’s secret is not passed on, and the others are sandboxed', async () => {
    let body = 'a picture'
    answers(() => new Response(body))
    const { token } = await access()
    const good = await ask(token, 'artifacts/abc')
    expect(good.headers.get('content-security-policy')).toBe('sandbox')
    expect(good.headers.get('x-content-type-options')).toBe('nosniff')
    body = `bytes ${slot.secret} bytes`
    const bad = await ask(token, 'artifacts/abc')
    expect(bad.status).toBe(409)
    expect(await bad.text()).not.toContain(slot.secret)
  })

  test('a request’s diagnostics, lines of JSON, come through as bytes', async () => {
    const lines = '{"a":1}\n{"a":2}\n'
    answers(() => new Response(lines, { headers: { 'content-type': 'application/x-ndjson' } }))
    const { token } = await access()
    const got = await ask(token, `sessions/proxy%3Atorq-${id}/requests/r1/diagnostics`)
    expect([got.status, got.headers.get('content-type')]).toEqual([200, 'application/octet-stream'])
    expect(await got.text()).toBe(lines)
  })

  test('an answer over the limit is dropped', async () => {
    answers(() => new Response(new Uint8Array(2 * LIMITS.shotBytes + 1)))
    expect((await ask((await access()).token, 'artifacts/abc')).status).toBe(409)
  })

  test('a redirect is not followed', async () => {
    let followed = 0
    const other = Bun.serve({ port: 0, fetch: () => Response.json({ followed: ++followed }) })
    try {
      const { token } = await access()
      slot.refuse.redirect = `http://127.0.0.1:${other.port}/`
      expect((await ask(token)).status).toBe(502)
      expect(followed).toBe(0)
    } finally {
      await other.stop(true)
    }
  })

  test('a second agent that is refused a lease is told why', async () => {
    const data = { code: 'DEVICE_IN_USE', message: 'Device is already leased' }
    answers(() => Response.json({ jsonrpc: '2.0', id: 'a1', error: { code: -32_000, data } }, { status: 500 }))
    const lease = JSON.stringify({ jsonrpc: '2.0', id: 'a1', method: 'agent_device.lease.allocate', params: {} })
    const answer = await send((await access()).token, lease)
    expect(answer).toMatchObject({ status: 500, code: 'DEVICE_IN_USE' })
    expect(answer.message).toContain('another agent holds this sim')
    // Any other command is refused for one that took no lease.
    expect((await run((await access()).token, 'open', [APP])).message).toContain('through the MCP server')
  })
})

describe('the slot’s own checks', () => {
  beforeEach(async () => {
    await open()
    await access()
    await until(() => daemon.made.length === 1, 'the daemon')
  })

  test('it looks at a read route again', async () => {
    for (const path of ['upload', 'sessions/torq-zzzz/requests/1/diagnostics'])
      expect((await toSlot(path)).status).toBe(403)
  })

  test('an answer of the daemon’s over the limit is dropped', async () => {
    const big = Bun.serve({
      port: 0,
      fetch: () => Response.json({ jsonrpc: '2.0', id: 'a1', result: 'a'.repeat(2 * LIMITS.shotBytes) }),
    })
    try {
      const own = new SlotAgent({
        startDaemon: async () => ({
          url: `http://127.0.0.1:${big.port}`,
          token: 'of-the-daemon',
          end: () => undefined,
          exited: Promise.resolve(),
        }),
        adb: { run: async () => ({ code: 0, stdout: new Uint8Array(), stderr: '' }) } as never,
        clock: { now: Date.now, sleep: (ms) => Bun.sleep(ms) },
        lift: () => undefined,
        send: () => undefined,
        log: () => undefined,
      })
      own.start(id, APP)
      const request = new Request('http://slot/agent-device/rpc', { method: 'POST', body: rpc('snapshot') })
      expect((await own.handle(request, 'rpc')).status).toBe(502)
    } finally {
      await big.stop(true)
    }
  })
})

test('ending the daemon ends the whole group of processes it started', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-daemon-'))
  const script = `sleep 30 & echo $! > ${dir}/child
    echo '{"httpPort":1,"token":"t"}' > "$AGENT_DEVICE_STATE_DIR/daemon.json"; wait`
  const clock = { now: Date.now, sleep: (ms: number) => Bun.sleep(ms) }
  const started = await daemonStarter({ dir, clock, env: {}, program: ['/bin/sh', '-c', script] })()
  const child = Number(readFileSync(join(dir, 'child'), 'utf8'))
  const lives = (): boolean => {
    try {
      return process.kill(child, 0)
    } catch {
      return false
    }
  }
  expect(lives()).toBeTrue()
  started.end()
  await started.exited
  await until(() => !lives(), 'the child to be gone')
})

test('a daemon that starts while another does reads its own address, and leaves no folder', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-daemon-'))
  const script =
    'sleep 0.2; echo "{\\"httpPort\\":1,\\"token\\":\\"$$\\"}" > "$AGENT_DEVICE_STATE_DIR/daemon.json"; exec sleep 30'
  const clock = { now: Date.now, sleep: (ms: number) => Bun.sleep(ms) }
  const start = daemonStarter({ dir, clock, env: { PATH: process.env.PATH }, program: ['/bin/sh', '-c', script] })
  const first = start()
  await Bun.sleep(100)
  const both = await Promise.all([first, start()])
  expect(both[0].token).not.toBe(both[1].token)
  for (const one of both) one.end()
  await Promise.all(both.map((one) => one.exited))
  await until(() => readdirSync(dir).length === 0, 'the folders to be gone')
})

test('the image and the notices carry the licences of what is added to them', () => {
  const read = (path: string) => readFileSync(join(import.meta.dir, '..', path), 'utf8')
  const notices = read('THIRD_PARTY_NOTICES.md')
  const licence = readFileSync(
    join(dirname(Bun.resolveSync('@agent-device/proxy', import.meta.dir)), '../LICENSE'),
    'utf8',
  )
  expect(notices).toContain(`### @agent-device/proxy ${AGENT_DEVICE_VERSION} and agent-device ${AGENT_DEVICE_VERSION}`)
  expect(notices).toContain(licence.trim())
  const image = read('docker/sim/Dockerfile')
  for (const line of ['COPY --from=agent /usr/local/LICENSE ', 'COPY THIRD_PARTY_NOTICES.md ', 'RUN node --version'])
    expect(image).toContain(line)
})
