import { afterEach, describe, expect, test } from 'bun:test'
import type { EventEmitter } from 'node:events'
import { existsSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { accepts, holdPort, socketFolder } from '../src/sim/host/forward'
import { saveHost } from '../src/sim/host/hosts'
import { pidSpace } from '../src/sim/host/pid-space'
import {
  dropSession,
  endTunnel,
  keepTunnel,
  listTunnels,
  openTunnel,
  realTunnelDeps,
  runKeeper,
  sshArgs,
  sweepFolders,
  type TunnelDeps,
} from '../src/sim/host/tunnel'
import { makeApp } from './helpers'

const TOKEN = `torq_sim_${'t'.repeat(43)}`
const TARGET = 'me@vps'
const stops: (() => void)[] = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
})

interface World {
  deps: TunnelDeps
  /** The `ssh` processes started, each with the socket it is to make. */
  ssh: {
    pid: number
    socket: string
    argv: string[]
    running: boolean
    signIn: () => void
    end: (code?: number) => void
  }[]
  keepers: Promise<void>[]
  /** pid to start time: the processes that run. */
  table: Map<number, string>
  /** What the gate says its sessions are. */
  sessions: { id: string; state: string }[]
  /** The token the gate takes. */
  token: string
  /** Lets the machine of the keeper that was started last sleep. */
  asleep: (ms: number) => void
  answers: boolean
  /** Health fails; everything else is answered. */
  unhealthy: boolean
  /** An `ssh` that is started is still signing in: it has made no socket. */
  signsIn: boolean
  /** An `ssh` that is started signs in and can not make its socket. It goes on. */
  unbound: boolean
  /** An `ssh` that is started ends at once, as with a login the server refuses. */
  refuses: boolean
  /** What `exit` was called with. */
  exits: number[]
  /** The time of the keeper that was started last. */
  keeperTime: () => number
  /** How much time one sleep of a keeper passes for, beside its own length. */
  scale: number
  asked: number
}

/** `ssh` is a stand-in: a server on the forwarded port, which answers as the gate does. */
function world(): World {
  let pid = 1000
  let keeper = 5000
  let time = 0
  const made = { ssh: [], keepers: [], table: new Map([[process.pid, 'torq']]) } as unknown as World
  Object.assign(made, {
    token: TOKEN,
    unbound: false,
    sessions: [],
    answers: true,
    unhealthy: false,
    refuses: false,
    exits: [],
    scale: 1,
    asked: 0,
  })
  made.signsIn = false
  const deps: TunnelDeps = {
    ssh: (argv, _, heard) => {
      const socket = /^(.+):127\.0\.0\.1:7788$/.exec(argv[3] as string)?.[1] as string
      let server: ReturnType<typeof Bun.serve> | null = null
      const gate = {
        unix: socket,
        fetch: (request: Request) => {
          if (!made.answers) return new Response('no', { status: 502 })
          if (new URL(request.url).pathname === '/v1/health')
            return made.unhealthy ? new Response('no', { status: 502 }) : Response.json({ protocol: 1, version: 't' })
          if (request.headers.get('authorization') !== `Bearer ${made.token}`) return new Response('', { status: 401 })
          made.asked++
          return Response.json(made.sessions)
        },
      }
      const signIn = () => void (server ??= Bun.serve(gate))
      const own = pid++
      let done: (code: number) => void = () => {}
      const exited = new Promise<number>((resolve) => (done = resolve))
      const one = {
        ...{ pid: own, socket, argv, running: true, signIn },
        end: (code = 255) => {
          one.running = false
          made.table.delete(own)
          void server?.stop(true)
          done(code)
        },
      }
      if (made.unbound)
        void Promise.resolve().then(() => heard(`unix_listener: cannot bind to path ${socket}: Permission denied\r\n`))
      else if (!made.signsIn) signIn()
      made.table.set(own, `ssh-${own}`)
      made.ssh.push(one)
      stops.push(() => one.end())
      if (made.refuses) one.end()
      return { pid: own, exited, kill: () => one.end(0) }
    },
    keeper: (file) => {
      const own = keeper++
      made.table.set(own, `keeper-${own}`)
      let clock = time
      made.keeperTime = () => clock
      made.asleep = (ms) => void (clock += ms)
      const mine: TunnelDeps = {
        ...deps,
        pid: own,
        // A killed keeper starts no ssh.
        ssh: (argv, env, heard) =>
          made.table.has(own)
            ? deps.ssh(argv, env, heard)
            : { pid: 1, exited: new Promise<number>(() => {}), kill: () => {} },
        now: () => clock,
        sleep: async (ms) => {
          clock += ms * made.scale
          // A killed keeper does nothing more.
          if (!made.table.has(own)) await new Promise(() => {})
          await Bun.sleep(2)
        },
      }
      made.keepers.push(
        runKeeper(file, {}, mine).then(() => {
          // By now a test may have given the pid to another process.
          if (made.table.get(own) === `keeper-${own}`) made.table.delete(own)
        }),
      )
      return { pid: own, unref: () => {} }
    },
    healthy: (url) =>
      fetch(`${url}/v1/health`).then(
        (response) => response.ok,
        () => false,
      ),
    processStart: async (of) => made.table.get(of) ?? null,
    kill: (of) => {
      made.table.delete(of)
      made.ssh.find((one) => one.pid === of)?.end(143)
    },
    own: async () => {},
    sweep: async () => {},
    fetch: globalThis.fetch,
    exit: (code) => void made.exits.push(code),
    sleep: async (ms) => {
      time += ms
      await Bun.sleep(2)
    },
    now: () => time,
    pid: process.pid,
    space: '',
  }
  made.deps = deps
  stops.push(() => made.table.clear())
  return made
}

async function app(): Promise<string> {
  const root = await makeApp()
  await saveHost(root, 'vps', { ssh: TARGET, dir: 'torq', token: TOKEN, tokenName: null })
  return root
}

const keep = (on: World, root: string, session: string) =>
  keepTunnel({ root, host: 'vps', target: TARGET, session, env: {} }, on.deps)

const until = async (done: () => boolean | Promise<boolean>) => {
  for (let tries = 0; !(await done()); tries++) {
    if (tries > 2000) throw new Error('it did not happen')
    await Bun.sleep(2)
  }
}

test('a process is told by its start time, and one that is gone has none', async () => {
  const { processStart } = realTunnelDeps
  const mine = await processStart(process.pid)
  expect(mine).toBeString()
  expect(await processStart(process.pid)).toBe(mine)
  const child = Bun.spawn(['true'])
  await child.exited
  expect(await processStart(child.pid)).toBeNull()
})

test.skipIf(process.platform === 'linux')('the start reads the same in any language and time zone', async () => {
  const { TZ, LC_ALL } = process.env
  const under = async (zone: string, locale: string) => {
    Object.assign(process.env, { TZ: zone, LC_ALL: locale })
    return realTunnelDeps.processStart(process.pid)
  }
  try {
    const first = await under('Asia/Kolkata', 'de_DE.UTF-8')
    expect(await under('America/New_York', 'C')).toBe(first as string)
  } finally {
    for (const [name, value] of Object.entries({ TZ, LC_ALL }))
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
  }
})

/** Counts what a keeper sends, also to a port where nothing listens. */
function sent(on: World): () => number {
  let count = 0
  const send = on.deps.fetch
  on.deps.fetch = ((input: string, init?: RequestInit) => {
    count++
    return send(input, init)
  }) as typeof fetch
  return () => count
}

/** The handlers that `run` added for a signal. */
async function added(signal: 'SIGTERM' | 'SIGHUP' | 'SIGINT', run: () => Promise<unknown>): Promise<(() => void)[]> {
  const before = new Set(process.listeners(signal))
  await run()
  return process.listeners(signal).filter((one) => !before.has(one)) as (() => void)[]
}

describe('a tunnel of one command', () => {
  test.each([
    ['SIGTERM', 143],
    ['SIGHUP', 129],
    ['SIGINT', 130],
  ] as const)('ends its ssh when Torq gets %s, until it is closed', async (signal, code) => {
    const on = world()
    let tunnel: Awaited<ReturnType<typeof openTunnel>> | undefined
    const [handler, ...others] = await added(signal, async () => (tunnel = await openTunnel(TARGET, {}, on.deps)))
    expect(others).toEqual([])
    handler?.()
    expect(on.ssh[0]?.running).toBe(false)
    expect(on.exits).toEqual([code])
    tunnel?.close()
    expect(process.listeners(signal)).not.toContain(handler as () => void)
  })

  test('leaves a Ctrl+C to the command that handles it, until that has', async () => {
    const on = world()
    let tunnel: Awaited<ReturnType<typeof openTunnel>> | undefined
    const [handler] = await added('SIGINT', async () => (tunnel = await openTunnel(TARGET, {}, on.deps)))
    // Two tunnels at once do not take each other for such a command.
    const [other] = await added('SIGINT', () => openTunnel(TARGET, {}, on.deps))
    const command = () => {}
    process.on('SIGINT', command)
    handler?.()
    expect(on.ssh[0]?.running).toBe(true)
    process.off('SIGINT', command)
    handler?.()
    expect(on.ssh.map((one) => one.running)).toEqual([false, true])
    expect(on.exits).toEqual([130])
    tunnel?.close()
    for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'])
      for (const one of process.listeners(signal as 'SIGINT').slice(-1))
        if (signal !== 'SIGINT' || one === other) process.off(signal, one)
  })

  test('says at once when ssh can not make its socket, for which ssh does not end', async () => {
    const on = world()
    on.unbound = true
    let slept = 0
    on.deps.sleep = async (ms) => {
      slept += ms
      await Bun.sleep(1)
    }
    await expect(openTunnel(TARGET, {}, on.deps)).rejects.toThrow('could not make its socket in ')
    expect(slept).toBeLessThan(1000)
    expect(on.ssh.map((one) => one.running)).toEqual([false])
  })

  test("is ssh with the design's arguments and the target after --", () => {
    expect(sshArgs('me@vps', '/tmp/x/s')).toEqual([
      ...['ssh', '-N', '-L', '/tmp/x/s:127.0.0.1:7788'],
      ...['-o', 'IgnoreUnknown=*', '-o', 'ForkAfterAuthentication=no'],
      ...['-o', 'ExitOnForwardFailure=no', '-o', 'ClearAllForwardings=no'],
      ...['-o', 'ControlMaster=no', '-o', 'ControlPath=none'],
      ...['-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'LogLevel=ERROR', '--', 'me@vps'],
    ])
    expect(() => sshArgs('-oProxyCommand=x', '/tmp/x/s')).toThrow('not an SSH target')
  })

  test('is ready when health answers, starts again on the same port, and ends when closed', async () => {
    const on = world()
    const tunnel = await openTunnel(TARGET, {}, on.deps)
    expect((await fetch(`${tunnel.url}/v1/health`)).ok).toBe(true)
    on.ssh[0]?.end()
    await Bun.sleep(0)
    await tunnel.ensure()
    // The same address, through the new `ssh` and its new socket.
    expect((await fetch(`${tunnel.url}/v1/health`)).ok).toBe(true)
    expect(on.ssh[1]?.socket).not.toBe(on.ssh[0]?.socket)
    await tunnel.ensure()
    expect(on.ssh).toHaveLength(2)
    tunnel.close()
    expect(on.ssh[1]?.running).toBe(false)
    expect(existsSync(dirname(on.ssh[1]?.socket as string))).toBe(false)
    expect(await takes(tunnel.port)).toBe(true)
  })

  test('starts ssh again when its socket is gone, which ssh does not notice', async () => {
    const on = world()
    const tunnel = await openTunnel(TARGET, {}, on.deps)
    await rm(dirname(on.ssh[0]?.socket as string), { recursive: true })
    await tunnel.ensure()
    expect((await fetch(`${tunnel.url}/v1/health`)).ok).toBe(true)
    expect(on.ssh.map((one) => one.running)).toEqual([false, true])
    tunnel.close()
  })

  test('says so when ssh ends first, and when no gate answers in time', async () => {
    const on = world()
    const ssh = on.deps.ssh
    on.deps.ssh = (argv, env, heard) => {
      const child = ssh(argv, env, heard)
      child.kill()
      return child
    }
    on.answers = false
    await expect(openTunnel(TARGET, {}, on.deps)).rejects.toThrow('ssh to me@vps ended (exit 0)')
    on.deps.ssh = ssh
    on.deps.sleep = async () => {}
    let time = 0
    on.deps.now = () => (time += 10_000)
    await expect(openTunnel(TARGET, {}, on.deps)).rejects.toThrow('no gate answered')
    expect(on.ssh.every((one) => !one.running)).toBe(true)
  })

  test('gives the gate 15 seconds once ssh has signed in, and 120 while ssh signs in', async () => {
    const on = world()
    on.answers = false
    let time = 0
    on.deps.now = () => time
    on.deps.sleep = async (ms) => void (time += ms)
    await expect(openTunnel(TARGET, {}, on.deps)).rejects.toThrow('AllowTcpForwarding')
    expect(time).toBe(15_000)

    time = 0
    on.signsIn = true
    await expect(openTunnel(TARGET, {}, on.deps)).rejects.toThrow('did not sign in within 2 minutes')
    expect(time).toBe(120_000)
  })
})

describe('the tunnel that stays', () => {
  test('is one for each host, and keeps its port when ssh starts again', async () => {
    const on = world()
    const root = await app()
    on.sessions = [
      { id: 'aaaa', state: 'open' },
      { id: 'bbbb', state: 'open' },
    ]
    await keep(on, root, 'aaaa')
    await keep(on, root, 'bbbb')
    expect(on.keepers).toHaveLength(1)
    const [record] = await listTunnels(root, on.deps)
    expect(record).toMatchObject({ host: 'vps', target: TARGET, sessions: ['aaaa', 'bbbb'] })
    on.ssh[0]?.end()
    await until(() => on.ssh.length === 2 && on.ssh[1]?.running === true)
    expect((await fetch(`http://127.0.0.1:${record?.port}/v1/health`)).ok).toBe(true)
    // The token is in hosts.json only.
    const written = await Bun.file(join(root, '.torq/sim/tunnels/vps.json')).text()
    expect(written).not.toContain(TOKEN)
    expect(on.ssh.flatMap((one) => one.argv).join(' ')).not.toContain(TOKEN)
  })

  test('ends when every session it is kept for has ended, and not before', async () => {
    const on = world()
    const root = await app()
    on.sessions = [{ id: 'aaaa', state: 'open' }]
    on.scale = 20
    await keep(on, root, 'aaaa')
    await until(() => on.asked > 1)
    expect(await listTunnels(root, on.deps)).toHaveLength(1)
    on.sessions = [{ id: 'aaaa', state: 'ended' }]
    await on.keepers[0]
    expect(on.ssh.every((one) => !one.running)).toBe(true)
    expect(readdirSync(join(root, '.torq/sim/tunnels'))).toEqual([])
  })

  test('ends two hours after the gate last answered', async () => {
    const on = world()
    const root = await app()
    on.sessions = [{ id: 'aaaa', state: 'open' }]
    await keep(on, root, 'aaaa')
    on.answers = false
    // Not so fast that a round looks like a machine that slept.
    on.scale = 100
    await on.keepers[0]
    expect(on.ssh[0]?.running).toBe(false)
    expect(existsSync(join(root, '.torq/sim/tunnels/vps.json'))).toBe(false)
  })

  test('goes on after the machine slept for hours, with the whole time to find the gate again', async () => {
    const on = world()
    const root = await app()
    on.sessions = [{ id: 'aaaa', state: 'open' }]
    const url = await keep(on, root, 'aaaa')
    on.asleep(5 * 3600_000)
    on.ssh[0]?.end()
    await until(() => on.ssh.length === 2)
    expect((await fetch(`${url}/v1/health`)).ok).toBe(true)
    on.answers = false
    on.scale = 100
    await on.keepers[0]
    expect(on.keeperTime()).toBeLessThan(5 * 3600_000 + 2.2 * 3600_000)
  })

  test('starts ssh again when its socket is gone', async () => {
    const on = world()
    const root = await app()
    on.sessions = [{ id: 'aaaa', state: 'open' }]
    const url = await keep(on, root, 'aaaa')
    // By then the keeper has heard the gate.
    await until(() => on.keeperTime() > 5000)
    await rm(dirname(on.ssh[0]?.socket as string), { recursive: true })
    await until(() => on.ssh.length === 2)
    await until(async () => (await fetch(`${url}/v1/health`).catch(() => null))?.ok === true)
    expect(on.ssh.map((one) => one.running)).toEqual([false, true])
    await dropSession(root, 'vps', 'aaaa', on.deps)
  })

  test('starts ssh again when the new one never signs in', async () => {
    const on = world()
    const root = await app()
    on.sessions = [{ id: 'aaaa', state: 'open' }]
    const url = await keep(on, root, 'aaaa')
    on.signsIn = true
    on.ssh[0]?.end()
    await until(() => on.ssh.length === 2)
    // Any ssh that starts from here on would work.
    on.signsIn = false
    on.scale = 20
    await until(() => on.ssh.length === 3)
    expect(on.ssh[1]?.running).toBe(false)
    expect(await keep(on, root, 'aaaa')).toBe(url)
    await dropSession(root, 'vps', 'aaaa', on.deps)
  })

  test('uses the token of a host that was added again, and ends with a host that is gone', async () => {
    const on = world()
    const root = await app()
    on.sessions = [
      { id: 'aaaa', state: 'ended' },
      { id: 'bbbb', state: 'open' },
    ]
    const url = await keep(on, root, 'aaaa')
    on.token = `torq_sim_${'n'.repeat(43)}`
    await saveHost(root, 'vps', { ssh: TARGET, dir: 'torq', token: on.token, tokenName: null })
    expect(await keep(on, root, 'bbbb')).toBe(url)
    on.scale = 100
    await until(() => on.asked > 2)
    expect((await listTunnels(root, on.deps))[0]?.sessions).toEqual(['aaaa', 'bbbb'])
    await saveHost(root, 'vps', { ssh: 'me@other', dir: 'torq', token: on.token, tokenName: null })
    await on.keepers[0]
    expect(await listTunnels(root, on.deps)).toEqual([])
  })

  test('ends its ssh when the keeper gets SIGTERM', async () => {
    const on = world()
    const root = await app()
    on.sessions = [{ id: 'aaaa', state: 'open' }]
    const [handler] = await added('SIGTERM', () => keep(on, root, 'aaaa'))
    handler?.()
    expect(on.ssh[0]?.running).toBe(false)
    expect(on.exits).toEqual([143])
    await dropSession(root, 'vps', 'aaaa', on.deps)
  })

  test('gives up after three logins that fail while the command waits, and asks ssh not to prompt', async () => {
    const on = world()
    const root = await app()
    on.refuses = true
    await expect(keep(on, root, 'aaaa')).rejects.toThrow('ssh-add')
    await on.keepers[0]
    expect(on.ssh).toHaveLength(3)
    expect(on.ssh[0]?.argv).toContain('BatchMode=yes')
  })

  test('stays when its command had an answer, though ssh ended before the keeper asked for one', async () => {
    const on = world()
    const root = await app()
    on.sessions = [{ id: 'aaaa', state: 'open' }]
    // The keeper has not heard the gate yet. The command has.
    const { healthy, keeper } = on.deps
    let heard = false
    on.deps.healthy = async (url) => heard && healthy(url)
    on.deps.keeper = (...args) => {
      const child = keeper(...args)
      on.deps.healthy = healthy
      return child
    }
    const url = await keep(on, root, 'aaaa')
    on.refuses = true
    on.ssh[0]?.end()
    await until(() => on.ssh.length >= 5)
    heard = true
    on.refuses = false
    await until(async () => (await fetch(`${url}/v1/health`).catch(() => null))?.ok === true)
    await dropSession(root, 'vps', 'aaaa', on.deps)
  })

  test('waits longer each time ssh ends before the gate answers, and sends no request until it has', async () => {
    const on = world()
    const root = await app()
    on.sessions = [{ id: 'aaaa', state: 'open' }]
    const at: number[] = []
    const ssh = on.deps.ssh
    on.deps.ssh = (argv, env, heard) => {
      at.push(on.keeperTime())
      return ssh(argv, env, heard)
    }
    const requests = sent(on)
    await keep(on, root, 'aaaa')
    await until(() => existsSync(join(root, '.torq/sim/tunnels/vps.ssh')))
    await Bun.sleep(20)
    on.refuses = true
    on.ssh[0]?.end()
    await until(() => on.ssh.length >= 6)
    const before = requests()
    const gaps = at.slice(2, 6).map((start, index) => start - (at[index + 1] as number))
    for (const [index, wait] of [1000, 2000, 5000, 15_000].entries()) expect(gaps[index]).toBeGreaterThanOrEqual(wait)
    // Nothing runs `ssh`, so another program may hold the port: it gets no request.
    await Bun.sleep(100)
    expect(requests()).toBe(before)
    await dropSession(root, 'vps', 'aaaa', on.deps)
  })

  test('sends no request while a new ssh has not answered health', async () => {
    const on = world()
    const root = await app()
    on.sessions = [{ id: 'aaaa', state: 'open' }]
    await keep(on, root, 'aaaa')
    // Only now: a keeper whose time flies gives up before it has its record.
    on.scale = 100
    await until(() => on.asked > 1)
    // The port answers, but not health.
    on.unhealthy = true
    on.ssh[0]?.end()
    await until(() => on.ssh.length === 2)
    const before = on.asked
    await Bun.sleep(100)
    expect(on.asked).toBe(before)
    await dropSession(root, 'vps', 'aaaa', on.deps)
  })

  test('leaves the record of a command that kept a tunnel at the same moment', async () => {
    const on = world()
    const root = await app()
    const file = join(root, '.torq/sim/tunnels/vps.json')
    const other = { v: 1, root, host: 'vps', target: TARGET, port: 4000, sessions: ['bbbb'], pid: 777, start: 'other' }
    on.table.set(600, 'mine').set(777, 'other').set(778, 'other-ssh')
    on.deps.keeper = () => ({ pid: 600, unref: () => {} })
    // While this command waits for its tunnel, the other one saves its record over this one's.
    on.deps.sleep = async () => {
      writeFileSync(file, JSON.stringify(other))
      writeFileSync(file.replace('.json', '.ssh'), JSON.stringify({ pid: 778, start: 'other-ssh' }))
      on.table.delete(600)
    }
    await expect(keep(on, root, 'aaaa')).rejects.toThrow('stayed')
    expect(await listTunnels(root, on.deps)).toMatchObject([{ pid: 777, sessions: ['bbbb'] }])
    expect([...on.table.keys()]).toEqual([process.pid, 777, 778])
  })

  test("takes the other's tunnel when its record came first, and ends its own keeper", async () => {
    const on = world()
    const root = await app()
    const file = join(root, '.torq/sim/tunnels/vps.json')
    const other = { v: 1, root, host: 'vps', target: TARGET, port: 4000, sessions: ['bbbb'], pid: 777, start: 'other' }
    on.table.set(600, 'mine').set(777, 'other')
    on.deps.healthy = async () => true
    await mkdir(dirname(file), { recursive: true })
    on.deps.keeper = () => {
      writeFileSync(file, JSON.stringify(other))
      return { pid: 600, unref: () => {} }
    }
    expect(await keep(on, root, 'aaaa')).toBe('http://127.0.0.1:4000')
    expect(await listTunnels(root, on.deps)).toMatchObject([{ pid: 777, sessions: ['bbbb', 'aaaa'] }])
    expect(on.table.has(600)).toBe(false)
  })

  test('ends with its last session when torq sim stop takes it off', async () => {
    const on = world()
    const root = await app()
    on.sessions = [{ id: 'aaaa', state: 'open' }]
    await keep(on, root, 'aaaa')
    await keep(on, root, 'bbbb')
    await dropSession(root, 'vps', 'aaaa', on.deps)
    expect((await listTunnels(root, on.deps))[0]?.sessions).toEqual(['bbbb'])
    await until(() => existsSync(join(root, '.torq/sim/tunnels/vps.ssh')))
    await dropSession(root, 'vps', 'bbbb', on.deps)
    expect(await listTunnels(root, on.deps)).toEqual([])
    expect(on.ssh[0]?.running).toBe(false)
    // Only the test's own process is left.
    expect([...on.table.keys()]).toEqual([process.pid])
  })

  test('a killed one is cleaned up by the next command, its ssh too, and a reused pid is not mistaken', async () => {
    const on = world()
    const root = await app()
    on.sessions = [{ id: 'aaaa', state: 'open' }]
    await keep(on, root, 'aaaa')
    await until(() => existsSync(join(root, '.torq/sim/tunnels/vps.ssh')))
    const [record] = await listTunnels(root, on.deps)
    // Another process has the keeper's pid now.
    on.table.set(record?.pid as number, 'someone else')
    expect(await listTunnels(root, on.deps)).toEqual([])
    expect(on.ssh[0]?.running).toBe(false)
    expect(on.table.get(record?.pid as number)).toBe('someone else')
  })

  test("a killed one's socket folder is removed, and no other folder", async () => {
    const on = world()
    const root = await app()
    const made = socketFolder()
    writeFileSync(made.socket, '')
    const other = await mkdtemp(join(tmpdir(), 'mine-'))
    const file = join(root, '.torq/sim/tunnels/vps.json')
    await mkdir(dirname(file), { recursive: true })
    const gone = { v: 1, root, host: 'vps', target: TARGET, port: 4000, sessions: ['aaaa'], pid: 700, start: 'gone' }
    for (const folder of [made.folder, other]) {
      writeFileSync(file, JSON.stringify(gone))
      writeFileSync(file.replace('.json', '.ssh'), JSON.stringify({ pid: 701, start: 'gone', folder }))
      expect(await listTunnels(root, on.deps)).toEqual([])
    }
    expect([existsSync(made.folder), existsSync(other)]).toEqual([false, true])
  })

  test('commands at the same moment lose no session of each other', async () => {
    const on = world()
    const root = await app()
    const ids = ['aaaa', 'bbbb', 'cccc', 'dddd', 'eeee', 'ffff']
    on.sessions = ids.map((id) => ({ id, state: 'open' }))
    const urls = await Promise.all(ids.map((id) => keep(on, root, id)))
    expect(new Set(urls).size).toBe(1)
    const [record] = await listTunnels(root, on.deps)
    expect([...(record?.sessions ?? [])].sort()).toEqual(ids)
    // Its last session goes while another comes: that one gets a tunnel that works, this or a new one.
    for (let round = 0; round < 5; round++) {
      await Promise.all(ids.slice(1).map((id) => dropSession(root, 'vps', id, on.deps)))
      const [url] = await Promise.all([keep(on, root, 'bbbb'), dropSession(root, 'vps', 'aaaa', on.deps)])
      expect((await fetch(`${url}/v1/health`)).ok).toBe(true)
      expect((await listTunnels(root, on.deps))[0]?.sessions).toEqual(['bbbb'])
      await keep(on, root, 'aaaa')
    }
    await endTunnel(root, 'vps', on.deps)
    expect(readdirSync(join(root, '.torq/sim/tunnels'))).toEqual([])
  })

  test('a session that comes as the last one ends keeps the tunnel, or gets a new one', async () => {
    const on = world()
    const root = await app()
    const file = join(root, '.torq/sim/tunnels/vps.json')
    on.sessions = [{ id: 'aaaa', state: 'ended' }]
    await keep(on, root, 'aaaa')
    // The keeper has heard that all have ended, and looks at its record once more. The command is already past that.
    const lock = file.replace('.json', '.lock')
    writeFileSync(lock, JSON.stringify({ pid: process.pid, start: 'torq' }))
    on.scale = 100
    await until(() => on.asked > 0)
    on.scale = 1
    await Bun.sleep(20)
    expect((await listTunnels(root, on.deps))[0]?.sessions).toEqual(['aaaa'])
    writeFileSync(file, readFileSync(file, 'utf8').replace('["aaaa"]', '["aaaa","bbbb"]'))
    on.sessions.push({ id: 'bbbb', state: 'open' })
    await rm(lock)
    on.scale = 100
    const { asked } = on
    await until(() => on.asked > asked + 1)
    expect((await listTunnels(root, on.deps))[0]?.sessions).toEqual(['aaaa', 'bbbb'])
    await endTunnel(root, 'vps', on.deps)
  })

  test('says what to do when no tunnel stays, and leaves no record', async () => {
    const on = world()
    const root = await app()
    on.deps.keeper = () => ({ pid: 999_999, unref: () => {} })
    await expect(keep(on, root, 'aaaa')).rejects.toThrow('ssh-add')
    expect(existsSync(join(root, '.torq/sim/tunnels/vps.json'))).toBe(false)
  })
})

/** True when this program can listen on the port: what another account on the machine would try. */
const takes = (port: number): Promise<boolean> =>
  new Promise((done) => {
    const server = createServer()
    ;(server as unknown as EventEmitter).on('error', () => done(false))
    server.listen(port, '127.0.0.1', () => {
      server.close()
      done(true)
    })
  })

/** What a connection that sends a request gets back before it is closed. */
const hears = (port: number): Promise<string> =>
  new Promise((done) => {
    let heard = ''
    const socket = connect({ port, host: '127.0.0.1' })
    socket.on('data', (data) => (heard += String(data)))
    socket.on('error', () => {})
    socket.once('close', () => done(heard))
    socket.write('GET /v1/sessions HTTP/1.1\r\nhost: x\r\nconnection: close\r\nauthorization: Bearer secret\r\n\r\n')
  })

/** A clock for the command that passes fast enough to reach its time limits. */
const hurry = (on: World) => {
  let time = 0
  on.deps.now = () => (time += 500)
}

describe("the port is Torq's own", () => {
  test('a command holds it while its ssh signs in and after it ends, and answers nothing', async () => {
    const on = world()
    const tunnel = await openTunnel(TARGET, {}, on.deps)
    on.ssh[0]?.end()
    await Bun.sleep(0)
    expect(await takes(tunnel.port)).toBe(false)
    expect(await hears(tunnel.port)).toBe('')
    on.signsIn = true
    let asked = 0
    const healthy = on.deps.healthy
    on.deps.healthy = (url) => (asked++, healthy(url))
    const again = tunnel.ensure()
    await until(() => on.ssh.length === 2)
    expect(statSync(dirname(on.ssh[1]?.socket as string)).mode & 0o777).toBe(0o700)
    await Bun.sleep(20)
    expect(await takes(tunnel.port)).toBe(false)
    expect(await hears(tunnel.port)).toBe('')
    // Nothing to ask until there is a socket.
    expect(asked).toBe(0)
    on.ssh[1]?.signIn()
    await again
    expect(await hears(tunnel.port)).toContain('401')
    tunnel.close()
  })

  test.each(['SIGTERM', 'SIGHUP', 'SIGINT'] as const)(
    "removes the socket's folder on %s while ssh signs in",
    async (signal) => {
      const on = world()
      on.signsIn = true
      on.deps.exit = () => {}
      const before = new Set(process.listeners(signal))
      const opening = openTunnel(TARGET, {}, on.deps).catch(() => null)
      await until(() => on.ssh.length === 1)
      const folder = dirname(on.ssh[0]?.socket as string)
      const [handler] = process.listeners(signal).filter((one) => !before.has(one)) as (() => void)[]
      handler?.()
      expect(existsSync(folder)).toBe(false)
      await opening
    },
  )

  test('the keeper holds it while ssh is away, and it works again after', async () => {
    const on = world()
    const root = await app()
    on.sessions = [{ id: 'aaaa', state: 'open' }]
    const url = await keep(on, root, 'aaaa')
    const port = Number(new URL(url).port)
    on.signsIn = true
    on.ssh[0]?.end()
    await until(() => on.ssh.length === 2)
    expect(await takes(port)).toBe(false)
    expect(await hears(port)).toBe('')
    hurry(on)
    await expect(keep(on, root, 'bbbb')).rejects.toThrow('is down')
    // It stays, for the sessions that need it.
    expect((await listTunnels(root, on.deps))[0]?.sessions).toEqual(['aaaa', 'bbbb'])
    on.ssh[1]?.signIn()
    expect(await keep(on, root, 'aaaa')).toBe(url)
    // It ends with its sessions, and only then is the port free.
    on.scale = 100
    on.sessions = [{ id: 'aaaa', state: 'ended' }]
    await on.keepers[0]
    expect(await takes(port)).toBe(true)
  })

  test('a command waits in vain for a new tunnel while ssh signs in, and leaves no record', async () => {
    const on = world()
    const root = await app()
    on.signsIn = true
    await expect(keep(on, root, 'aaaa')).rejects.toThrow('stayed')
    expect(existsSync(join(root, '.torq/sim/tunnels/vps.json'))).toBe(false)
  })
})

describe('a sandbox with pids of its own, on the same checkout', () => {
  /** What is seen from inside: none of the processes outside. */
  const sandbox = () => {
    const inside = world()
    inside.deps.space = 'pid-7'
    return inside
  }

  test("leaves the machine's tunnel and its lock alone, and gets its own", async () => {
    const [on, inside] = [world(), sandbox()]
    const root = await app()
    on.sessions = inside.sessions = [{ id: 'aaaa', state: 'open' }]
    const url = await keep(on, root, 'aaaa')
    const lock = join(root, '.torq/sim/tunnels/vps.lock')
    writeFileSync(lock, JSON.stringify({ pid: process.pid, start: 'torq' }))
    inside.table.set(process.pid, 'someone else')

    expect(await listTunnels(root, inside.deps)).toEqual([])
    const own = await keep(inside, root, 'aaaa')
    expect(own).not.toBe(url)
    expect(await listTunnels(root, inside.deps)).toMatchObject([{ port: Number(new URL(own).port) }])
    await dropSession(root, 'vps', 'aaaa', inside.deps)
    expect(await listTunnels(root, inside.deps)).toEqual([])
    await endTunnel(root, 'vps', inside.deps)

    expect(existsSync(lock)).toBe(true)
    await rm(lock)
    expect(await listTunnels(root, on.deps)).toMatchObject([{ port: Number(new URL(url).port) }])
    expect(on.ssh.map((one) => one.running)).toEqual([true])
    await dropSession(root, 'vps', 'aaaa', on.deps)
  })

  test('is forgotten days after its last sign of life, which a tunnel gives every minute', async () => {
    const [on, inside] = [world(), sandbox()]
    const root = await app()
    inside.sessions = [{ id: 'aaaa', state: 'open' }]
    await keep(inside, root, 'aaaa')
    const folder = join(root, '.torq/sim/tunnels/pid-7')
    const age = () => {
      const past = new Date(Date.now() - 4 * 24 * 3600_000)
      utimesSync(folder, past, past)
    }
    age()
    inside.scale = 20
    await until(() => Date.now() - statSync(folder).mtimeMs < 60_000)
    await listTunnels(root, on.deps)
    expect(readdirSync(folder)).toContain('vps.json')
    // The sandbox ends, and its processes with it.
    inside.table.clear()
    await Bun.sleep(20)
    age()
    await listTunnels(root, on.deps)
    expect(existsSync(folder)).toBe(false)
  })

  test('is told by its number', () => {
    expect(pidSpace('linux', () => 'pid:[4026531836]')).toBe('')
    expect(pidSpace('linux', () => 'pid:[4026532201]')).toBe('pid-4026532201')
    expect(pidSpace('darwin')).toBe('')
    const none = () => {
      throw new Error('no /proc')
    }
    expect(pidSpace('linux', none)).toBe('pid-unknown')
  })
})

describe('the socket folder', () => {
  test("is this account's alone, under the temporary folder", () => {
    const made = socketFolder()
    expect(made.socket).toBe(join(made.folder, 's'))
    expect(dirname(made.folder)).toBe(tmpdir().replace(/\/$/, ''))
    expect(statSync(made.folder).mode & 0o777).toBe(0o700)
    made.remove()
    expect(existsSync(made.folder)).toBe(false)
  })

  test.each([`/tmp/${'long'.repeat(30)}`, '/tmp/a:b', '/tmp/a b', '/tmp/100%', '/tmp/${HOME}', "/tmp/o'brien"])(
    'is under /tmp when the temporary folder is %s, which ssh or a socket cannot take',
    (base) => {
      const made = socketFolder(base)
      expect(dirname(made.folder)).toBe('/tmp')
      made.remove()
    },
  )
})

describe('what a killed command left', () => {
  const sleeper = () => {
    const child = Bun.spawn(['sleep', '60'])
    stops.push(() => child.kill())
    return child
  }
  /** A folder as `realTunnelDeps.own` marks it, of a process that runs or has ended. */
  const made = async (base: string, ssh: number, torq?: { pid: number; start: string }) => {
    const { folder, socket } = socketFolder(base)
    writeFileSync(socket, '')
    await realTunnelDeps.own(folder, ssh)
    const file = join(folder, 'owner')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const said = JSON.parse(readFileSync(file, 'utf8')) as object
    if (torq !== undefined) writeFileSync(file, JSON.stringify({ ...said, torq }))
    return folder
  }

  test('its ssh ends and its folder goes, and those of a command that runs stay', async () => {
    const base = await mkdtemp(join(tmpdir(), 'torq-sweep-'))
    const [left, used] = [sleeper(), sleeper()]
    // The pid is another process's by now.
    const gone = await made(base, left.pid, { pid: process.pid, start: 'before' })
    const mine = await made(base, used.pid)
    // One that does not say whose it is, as one that was made this moment.
    const fresh = socketFolder(base).folder
    await sweepFolders(base)
    expect(await left.exited).not.toBe(0)
    expect(used.exitCode).toBeNull()
    expect([gone, mine, fresh].map((folder) => existsSync(folder))).toEqual([false, true, true])
    await rm(base, { recursive: true })
  })

  test('in another pid space nothing is ended, and its folder stays for days', async () => {
    const base = await mkdtemp(join(tmpdir(), 'torq-sweep-'))
    const theirs = sleeper()
    const folder = await made(base, theirs.pid, { pid: process.pid, start: 'before' })
    await sweepFolders(base, 'pid-7')
    expect(existsSync(folder)).toBe(true)
    const past = new Date(Date.now() - 4 * 24 * 3600_000)
    utimesSync(folder, past, past)
    await sweepFolders(base, 'pid-7')
    expect(existsSync(folder)).toBe(false)
    await Bun.sleep(50)
    expect(theirs.exitCode).toBeNull()
    await rm(base, { recursive: true })
  })

  test('a process that has the pid of its ssh by now is left alone', async () => {
    const base = await mkdtemp(join(tmpdir(), 'torq-sweep-'))
    const other = sleeper()
    const folder = await made(base, other.pid, { pid: process.pid, start: 'before' })
    const file = join(folder, 'owner')
    const said = JSON.parse(readFileSync(file, 'utf8')) as { ssh: { start: string } }
    said.ssh.start = 'before'
    writeFileSync(file, JSON.stringify(said))
    await sweepFolders(base)
    expect(existsSync(folder)).toBe(false)
    await Bun.sleep(50)
    expect(other.exitCode).toBeNull()
    await rm(base, { recursive: true })
  })

  test('is looked for before a tunnel opens, and each ssh is marked', async () => {
    const on = world()
    const did: string[] = []
    on.deps.sweep = async () => void did.push(`sweep, ${on.ssh.length} ssh`)
    on.deps.own = async (folder, ssh) => void did.push(`own ${folder} ${ssh}`)
    const tunnel = await openTunnel(TARGET, {}, on.deps)
    const [ssh] = on.ssh
    expect(did).toEqual(['sweep, 0 ssh', `own ${dirname(ssh?.socket as string)} ${ssh?.pid}`])
    tunnel.close()
  })
})

describe('the held port', () => {
  test('sends a half-closed stream both ways, whole, and closes with no socket to go to', async () => {
    const folder = socketFolder()
    const server = createServer({ allowHalfOpen: true }, (socket) => socket.pipe(socket))
    server.listen(folder.socket)
    let to: string | null = folder.socket
    const front = await holdPort(() => to)
    await until(() => accepts(folder.socket))
    const sent = Buffer.alloc(8 * 1024 * 1024, 7)
    const back = await new Promise<number>((done) => {
      let length = 0
      const socket = connect({ port: front.port, host: '127.0.0.1', allowHalfOpen: true })
      socket.on('data', (data) => (length += data.length))
      socket.once('end', () => done(length))
      socket.end(sent)
    })
    expect(back).toBe(sent.length)
    for (const nowhere of [null, join(folder.folder, 'none')]) {
      to = nowhere
      expect(await hears(front.port)).toBe('')
    }
    front.close()
    server.close()
    folder.remove()
  })
})

test('what ssh says is passed on, without its note on each connection', async () => {
  const said: string[] = []
  const write = process.stderr.write
  process.stderr.write = ((text: string) => said.push(text) > 0) as typeof process.stderr.write
  try {
    const lines = 'setsockopt TCP_NODELAY: Operation not supported on socket\\r\\nPermission denied (publickey).\\r\\n'
    let heard = ''
    const argv = ['sh', '-c', `printf '${lines}' >&2; exit 255`]
    const child = realTunnelDeps.ssh(argv, process.env, (text) => (heard += text))
    expect(await child.exited).toBe(255)
    expect(heard).toBe('Permission denied (publickey).\r\n')
  } finally {
    process.stderr.write = write
  }
  expect(said.join('')).toBe('Permission denied (publickey).\r\n')
})

/** `UseKeychain` is a word of Apple's `ssh` only, and `NotAWord` of none: a config may name such words to be ignored. */
const CONFIG = `Host *
  IgnoreUnknown UseKeychain,NotAWord
  UseKeychain yes
  NotAWord yes
  ClearAllForwardings yes
  ControlMaster auto
  ControlPath /tmp/m-%C
  LocalForward 5432 localhost:5432
  ExitOnForwardFailure yes
  ForkAfterAuthentication yes
  ServerAliveCountMax 1000
`

describe('with the real ssh', () => {
  test.skipIf(Bun.which('ssh') === null)('takes the socket, whatever the config says', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'torq-ssh-config-'))
    const config = join(folder, 'config')
    writeFileSync(config, CONFIG)
    const made = socketFolder()
    const [, ...args] = sshArgs('me@vps', made.socket)
    const child = Bun.spawn(['ssh', '-G', '-F', config, ...args], { stdout: 'pipe', stderr: 'ignore' })
    const said = (await new Response(child.stdout).text()).split('\n')
    expect(said).toContain(`localforward ${made.socket} [127.0.0.1]:7788`)
    // The config's own forward stays, so it must not end `ssh` when its port is taken.
    expect(said).toContain('localforward 5432 [localhost]:5432')
    expect(said).toContain('exitonforwardfailure no')
    expect(said).toContain('forkafterauthentication no')
    expect(said).toContain('serveralivecountmax 3')
    expect(said).toContain('clearallforwardings no')
    expect(said).toContain('controlmaster false')
    expect(said.some((line) => line.startsWith('controlpath') && line !== 'controlpath none')).toBe(false)
    made.remove()
    await rm(folder, { recursive: true, force: true })
  })

  test.skipIf(Bun.which('ssh') === null)('makes no socket while the server has not signed anybody in', async () => {
    const silent = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
    const made = socketFolder()
    const [, ...args] = sshArgs('nobody@127.0.0.1', made.socket, true)
    const child = Bun.spawn(['ssh', '-F', '/dev/null', '-p', String(silent.port), ...args], { stderr: 'ignore' })
    await Bun.sleep(1500)
    expect(child.exitCode).toBeNull()
    expect(existsSync(made.socket)).toBe(false)
    child.kill()
    silent.stop(true)
    made.remove()
  })
})
