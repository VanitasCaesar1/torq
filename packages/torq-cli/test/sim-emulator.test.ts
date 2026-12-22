import { beforeEach, describe, expect, test } from 'bun:test'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ParsedCommand } from '../src/args'
import { simList, simStop } from '../src/commands/sim-list'
import type { Context } from '../src/context'
import {
  listEmulators,
  processStart,
  realEmulatorDeps,
  recoverEmulators,
  emulatorArgs,
  startEmulator,
  stopEmulator,
  type EmulatorDeps,
  type EmulatorRecord,
  type StartOptions,
} from '../src/sim/emulator'
import { simDir } from '../src/sim/lock'
import { sdkDir } from '../src/sim/sdk/install'
import { PINS, type SimImage } from '../src/sim/sdk/pins'

let home: string

/** Marks packages installed, as `torq sim setup` leaves them. */
function installed(...images: SimImage[]): void {
  for (const pin of [PINS.emulator, PINS.platformTools, ...images.map((image) => PINS.images[image])]) {
    const folder = join(sdkDir({ HOME: home }), pin.path)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, '.torq-pin.json'), JSON.stringify({ sha1: pin.sha1 }))
  }
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'torq-sim-home-'))
  installed('google_apis')
})

// ---- A machine that exists only here ------------------------------------------------------------------------------

interface Fake {
  pid: number
  argv: string[]
  env: Record<string, string>
  detached: boolean
  unrefed: boolean
  log: string
  exit(code: number): void
}

interface Machine {
  deps: EmulatorDeps
  spawned: Fake[]
  /** pid to start time: the processes that run. */
  table: Map<number, string>
  signals: [number, string][]
  adbCalls: string[][]
  busy: Set<number>
  time: number
  /** What a test changes. */
  behaviour: {
    boots: boolean
    exitsWith: number | null
    obeysEmuKill: boolean
    obeys: ('SIGTERM' | 'SIGKILL')[]
    packagesAfter: number
  }
}

function machine(): Machine {
  let nextPid = 40_000
  const state: Machine = {
    spawned: [],
    table: new Map([[process.pid, 'torq']]),
    signals: [],
    adbCalls: [],
    busy: new Set(),
    time: 1_000_000,
    behaviour: { boots: true, exitsWith: null, obeysEmuKill: true, obeys: ['SIGTERM', 'SIGKILL'], packagesAfter: 0 },
    deps: undefined as unknown as EmulatorDeps,
  }
  const exitOf = new Map<number, (code: number) => void>()
  const end = (pid: number, code: number) => {
    state.table.delete(pid)
    exitOf.get(pid)?.(code)
  }
  let packageAsks = 0
  state.deps = {
    platform: 'linux',
    arch: 'x64',
    pins: PINS,
    now: () => state.time,
    sleep: async (ms) => {
      state.time += ms
    },
    portFree: async (port) => !state.busy.has(port),
    processStart: async (pid) => state.table.get(pid) ?? null,
    space: () => '',
    kill: (pid, signal) => {
      state.signals.push([pid, signal])
      if (state.behaviour.obeys.includes(signal)) end(pid, 143)
    },
    spawn: (argv, { env, log, detached }) => {
      const pid = nextPid++
      const exited = new Promise<number>((done) => void exitOf.set(pid, done))
      const fake: Fake = { pid, argv, env, detached, log, unrefed: false, exit: (code) => end(pid, code) }
      state.spawned.push(fake)
      state.table.set(pid, `start-${pid}`)
      appendFileSync(log, 'INFO  | Android emulator version 37.3.10\nFATAL | something gave way\n')
      if (state.behaviour.exitsWith !== null) end(pid, state.behaviour.exitsWith)
      return { pid, exited, unref: () => void (fake.unrefed = true) }
    },
    adb: () => async (args) => {
      state.adbCalls.push(args)
      const answer = (text: string) => ({ code: 0, stdout: new TextEncoder().encode(text), stderr: '' })
      const serial = args[1]
      const fake = [...state.spawned].reverse().find((one) => `emulator-${one.argv[4]}` === serial)
      if (args.includes('kill') && state.behaviour.obeysEmuKill && fake !== undefined) end(fake.pid, 0)
      if (args.includes('getprop')) return answer(state.behaviour.boots ? '1\n' : '\n')
      if (args.includes('pm'))
        return answer(
          packageAsks++ >= state.behaviour.packagesAfter ? 'package:/system/framework/framework-res.apk' : '',
        )
      return answer('')
    },
  }
  return state
}

const env = () => ({ HOME: home, PATH: '/usr/bin', TORQ_ADMIN_TOKEN: 'secret', TORQ_EXPERIMENTAL_SIM: '1' })
const start = (on: Machine, options: Partial<StartOptions> = {}) => startEmulator({ env: env(), ...options }, on.deps)

const records = (): EmulatorRecord[] => {
  const folder = join(simDir({ HOME: home }), 'running')
  if (!existsSync(folder)) return []
  return readdirSync(folder)
    .sort()
    .map((name) => JSON.parse(readFileSync(join(folder, name), 'utf8')) as EmulatorRecord)
}
const runs = (): string[] => {
  const folder = join(simDir({ HOME: home }), 'runs')
  return existsSync(folder) ? readdirSync(folder) : []
}

test('a sim host adds its DNS server to the same flags, and names its own renderer', () => {
  const flags = emulatorArgs({ port: 5554 })
  expect(emulatorArgs({ port: 5554, dnsServer: '9.9.9.9' })).toEqual([...flags, '-dns-server', '9.9.9.9'])
  expect(emulatorArgs({ port: 5554, gpu: 'lavapipe' })).toEqual(
    flags.map((flag) => (flag === 'software' ? 'lavapipe' : flag)),
  )
})

describe('startEmulator', () => {
  test("starts on the first port with the design's arguments and waits for Android", async () => {
    const on = machine()
    on.behaviour.packagesAfter = 2
    const lines: string[] = []

    const emulator = await start(on, { checkId: 'check-1', log: (line) => lines.push(line) })

    const [fake] = on.spawned as [Fake]
    expect(fake.argv).toEqual([
      join(sdkDir(env()), 'emulator', 'emulator'),
      ...'-avd torq -port 5554 -no-window -no-audio -no-boot-anim -no-snapshot -no-metrics'.split(' '),
      ...'-accel on -gpu software -memory 4096 -cores 2'.split(' '),
    ])
    expect(fake.env).toEqual({
      HOME: home,
      PATH: '/usr/bin',
      ANDROID_HOME: sdkDir(env()),
      ANDROID_SDK_ROOT: sdkDir(env()),
      ANDROID_AVD_HOME: join(emulator.dir, 'avd'),
    })
    expect(fake.detached).toBe(false)
    expect(on.adbCalls[0]).toEqual(['start-server'])
    expect(emulator).toMatchObject({
      id: 'emulator-5554',
      serial: 'emulator-5554',
      image: 'google_apis',
      adb: join(sdkDir(env()), 'platform-tools', 'adb'),
      bootSeconds: 2,
    })
    expect(existsSync(join(emulator.dir, 'avd', 'torq.avd', 'config.ini'))).toBe(true)
    expect(records()).toEqual([
      {
        id: 'emulator-5554',
        serial: 'emulator-5554',
        port: 5554,
        dir: emulator.dir,
        startedAt: 1_000_000,
        checkId: 'check-1',
        keep: false,
        owner: { pid: process.pid, start: 'torq' },
        emulator: { pid: fake.pid, start: `start-${fake.pid}` },
        space: '',
      },
    ])
    expect(lines).toEqual(['Starting the emulator emulator-5554', 'Android started in 2 s'])
  })

  test.each([
    ['darwin', 'arm64'],
    ['linux', 'arm64'],
    ['win32', 'x64'],
  ])('refuses %s %s and names --serial and --host', async (platform, arch) => {
    const on = machine()
    on.deps.platform = platform
    on.deps.arch = arch

    await expect(start(on)).rejects.toThrow(
      `Torq starts an emulator only on x86_64 Linux, and this is ${platform} ${arch}. Use one that is running, or a phone, with \`torq sim check --serial\`, or a sim host with \`torq sim check --host\` (\`torq sim-host init\` sets one up)`,
    )
    expect(on.spawned).toEqual([])
  })

  test('says to run setup when the image is not installed', async () => {
    await expect(start(machine(), { image: 'plain' })).rejects.toThrow('Run `torq sim setup --image plain`')
  })

  test('uses the image that is installed', async () => {
    home = mkdtempSync(join(tmpdir(), 'torq-sim-home-'))
    installed('plain')

    expect((await start(machine())).image).toBe('plain')
    installed('google_apis')
    expect((await start(machine())).image).toBe('google_apis')
  })

  test('two at once get different ports', async () => {
    const on = machine()

    const both = await Promise.all([start(on), start(on)])

    expect(both.map((one) => one.serial).sort()).toEqual(['emulator-5554', 'emulator-5556'])
    expect(records().map((record) => record.port)).toEqual([5554, 5556])
    expect(new Set(both.map((one) => one.dir)).size).toBe(2)
  })

  test('passes over a pair with either port taken', async () => {
    const on = machine()
    on.busy = new Set([5554, 5557])

    expect((await start(on)).serial).toBe('emulator-5558')
  })

  test.each([5555, 5552, 5586])('refuses port %d', async (port) => {
    await expect(start(machine(), { port })).rejects.toThrow('an even number from 5554 to 5584')
    expect(runs()).toEqual([])
  })

  test('refuses an asked port that is taken', async () => {
    const on = machine()
    on.busy.add(5561)

    await expect(start(on, { port: 5560 })).rejects.toThrow('port 5560 or 5561 is taken')
    expect(runs()).toEqual([])
  })

  test('a process that ends while booting fails at once, with its last lines', async () => {
    const on = machine()
    on.behaviour.boots = false
    on.behaviour.exitsWith = 1

    await expect(start(on)).rejects.toThrow(
      /the emulator ended while it started \(exit 1\).*Its last lines:\nINFO .*\nFATAL \| something gave way$/s,
    )
    expect(on.time - 1_000_000).toBeLessThan(5000)
    expect(records()).toEqual([])
    expect(runs()).toEqual([])
  })

  test('gives up after 300 seconds and stops the emulator', async () => {
    const on = machine()
    on.behaviour.boots = false

    await expect(start(on)).rejects.toThrow(/did not start Android in 300 seconds.*something gave way/s)
    expect(on.time - 1_000_000).toBeGreaterThanOrEqual(300_000)
    expect([...on.table.keys()]).toEqual([process.pid])
    expect(records()).toEqual([])
    expect(runs()).toEqual([])
  })

  test('a kept one is detached and lets Torq end', async () => {
    const on = machine()

    await (await start(on, { keep: true })).keep()

    expect(on.spawned[0]).toMatchObject({ detached: true, unrefed: true })
    expect(records()[0]?.keep).toBe(true)
  })

  test('one to be kept is not kept while its check goes on', async () => {
    const on = machine()
    const seen: boolean[] = []
    const adb = on.deps.adb
    on.deps.adb = (file, env) => {
      const run = adb(file, env)
      return async (args, timeoutMs) => {
        if (args.includes('getprop')) seen.push(records()[0]?.keep as boolean)
        return run(args, timeoutMs)
      }
    }

    const one = await start(on, { keep: true })

    expect(seen).toEqual([false])
    expect(records()[0]?.keep).toBe(false)
    await one.keep()
    expect(records()[0]?.keep).toBe(true)
  })

  test('an adb that can not start ends the run at once', async () => {
    const on = machine()
    on.deps.adb = () => async () => ({ code: 1, stdout: new Uint8Array(), stderr: 'cannot bind the port' })

    await expect(start(on)).rejects.toThrow('adb could not start: cannot bind the port')
    expect(on.spawned).toEqual([])
    expect(records()).toEqual([])
  })

  test('removes what a killed run left before it starts', async () => {
    const on = machine()
    const left = await start(on)
    on.table.set(process.pid, 'another torq')

    const next = await start(on)

    expect(existsSync(left.dir)).toBe(false)
    expect(next.serial).toBe('emulator-5554')
  })
})

describe('stopping', () => {
  test('asks through adb, then removes the folder and the record', async () => {
    const on = machine()
    const emulator = await start(on)

    await emulator.stop()

    expect(on.adbCalls.at(-1)).toEqual(['-s', 'emulator-5554', 'emu', 'kill'])
    expect(on.signals).toEqual([])
    expect(records()).toEqual([])
    expect(runs()).toEqual([])
    // Twice does no harm.
    await emulator.stop()
  })

  test('signals a process that did not listen, harder the second time', async () => {
    const on = machine()
    const emulator = await start(on)
    on.behaviour.obeysEmuKill = false
    on.behaviour.obeys = ['SIGKILL']

    await emulator.stop()

    expect(on.signals.map(([, signal]) => signal)).toEqual(['SIGTERM', 'SIGKILL'])
    expect(runs()).toEqual([])
  })

  test('keeps the record of one that will not end', async () => {
    const on = machine()
    const emulator = await start(on)
    on.behaviour.obeysEmuKill = false
    on.behaviour.obeys = []

    await expect(emulator.stop()).rejects.toThrow('did not end')
    expect(records()).toHaveLength(1)
    expect(await recoverEmulators(env(), on.deps)).toEqual([])
  })

  test('stopEmulator stops a kept one, and says when there is none', async () => {
    const on = machine()
    await start(on, { keep: true })

    expect(await stopEmulator(env(), 'emulator-5556', on.deps)).toBe(false)
    expect(await stopEmulator(env(), 'emulator-5554', on.deps)).toBe(true)
    expect([...on.table.keys()]).toEqual([process.pid])
    expect(records()).toEqual([])
  })
})

describe('recoverEmulators', () => {
  /** The Torq process that started them is gone. */
  const torqDies = (on: Machine) => on.table.delete(process.pid)

  test('ends the emulator of a killed run and removes its folder', async () => {
    const on = machine()
    await start(on)
    torqDies(on)

    expect(await recoverEmulators(env(), on.deps)).toEqual(['emulator-5554'])
    expect(on.table.size).toBe(0)
    expect(records()).toEqual([])
    expect(runs()).toEqual([])
  })

  test('never kills a process that only has the same pid', async () => {
    const on = machine()
    await start(on)
    const { pid } = on.spawned[0] as Fake
    torqDies(on)
    on.table.set(pid, 'somebody else')
    on.adbCalls = []

    expect(await recoverEmulators(env(), on.deps)).toEqual(['emulator-5554'])
    expect(on.signals).toEqual([])
    expect(on.adbCalls).toEqual([])
    expect(on.table.get(pid)).toBe('somebody else')
  })

  test('leaves one whose Torq process is alive', async () => {
    const on = machine()
    await start(on)

    expect(await recoverEmulators(env(), on.deps)).toEqual([])
    expect(records()).toHaveLength(1)
  })

  test('leaves a kept one that runs, and removes it once it does not', async () => {
    const on = machine()
    await (await start(on, { keep: true })).keep()
    torqDies(on)

    expect(await recoverEmulators(env(), on.deps)).toEqual([])
    expect(await listEmulators(env(), on.deps)).toHaveLength(1)

    on.spawned[0]?.exit(0)
    expect(await listEmulators(env(), on.deps)).toEqual([])
    expect(runs()).toEqual([])
  })

  test('ends one that was to be kept when its check was killed first', async () => {
    const on = machine()
    await start(on, { keep: true })
    torqDies(on)
    expect(await recoverEmulators(env(), on.deps)).toEqual(['emulator-5554'])
    expect(on.table.size).toBe(0)
  })

  test('removes no folder that Torq did not make', async () => {
    const precious = mkdtempSync(join(tmpdir(), 'torq-precious-'))
    const folder = join(simDir(env()), 'running')
    mkdirSync(folder, { recursive: true })
    const record = { id: 'emulator-5554', serial: 'emulator-5554', dir: precious, owner: { pid: 9, start: 'x' } }
    writeFileSync(join(folder, 'emulator-5554.json'), JSON.stringify({ ...record, emulator: null }))
    writeFileSync(join(folder, 'broken.json'), '{')

    expect(await recoverEmulators(env(), machine().deps)).toEqual([])
    expect(existsSync(precious)).toBe(true)
  })
})

describe('a container or sandbox that shares the home folder', () => {
  const DAY = 24 * 3600_000
  /** The same files, seen by a Torq with pids of its own: none of the other's processes is there. */
  const inside = (space = 'pid-4026532201'): Machine => {
    const on = machine()
    on.time = Date.now()
    on.deps.space = () => space
    return on
  }
  const record = (id = 'emulator-5554') => join(simDir({ HOME: home }), 'running', `${id}.json`)
  const change = (fields: Partial<EmulatorRecord>, id?: string) =>
    writeFileSync(record(id), JSON.stringify({ ...JSON.parse(readFileSync(record(id), 'utf8')), ...fields }))
  /** Nothing wrote to the record or the run's folder since, apart from `but`. */
  const untouched = (dir: string, days: number, but?: string) => {
    const at = (Date.now() - days * DAY) / 1000
    const files = readdirSync(dir, { recursive: true }).map((name) => join(dir, String(name)))
    for (const file of [...files, dir, record()]) if (file !== but) utimesSync(file, at, at)
  }
  const run = async (command: 'list' | 'stop', on: Machine, ...positionals: string[]): Promise<string[]> => {
    const lines: string[] = []
    const ctx = { env: env(), out: (line: string) => lines.push(line) } as unknown as Context
    const parsed = { values: {}, positionals } as unknown as ParsedCommand
    await (command === 'list' ? simList(ctx, on.deps) : simStop(ctx, parsed, on.deps))
    return lines
  }

  test.each([
    ['', 'pid-4026532201', 'outside this container or sandbox'],
    ['pid-4026532201', '', 'in a container or sandbox of its own'],
    ['pid-4026532201', 'pid-4026532202', 'in a container or sandbox of its own'],
    ['pid-unknown', '', 'in a container or sandbox of its own'],
    ['pid-unknown', 'pid-unknown', 'in a container or sandbox of its own'],
  ])('one started in "%s" is left alone from "%s"', async (there, here, place) => {
    const on = inside(there)
    const theirs = await start(on, { keep: true })
    await theirs.keep()
    const other = inside(here)
    other.table.clear()
    const before = readFileSync(record(), 'utf8')

    expect(await recoverEmulators(env(), other.deps)).toEqual([])
    expect(await run('list', other)).toEqual([
      `emulator-5554  started less than a minute ago ${place}. Whether it still runs can't be seen from here`,
    ])
    await expect(run('stop', other, 'emulator-5554')).rejects.toThrow(
      `emulator-5554 was started ${place}, and can't be stopped from here. Run \`torq sim stop emulator-5554\` there. If that place is gone, its record and files go by themselves 3 days after they were last written to`,
    )
    expect(await run('stop', other, 'local')).toEqual([
      `Left emulator-5554 alone: it was started ${place}, and only a \`torq sim stop\` there can stop it`,
    ])

    expect(readFileSync(record(), 'utf8')).toBe(before)
    expect(existsSync(theirs.logFile)).toBe(true)
    expect(other.signals).toEqual([])
    expect(other.adbCalls).toEqual([])
    // Whoever started it still can stop it.
    expect(await run('stop', on, 'emulator-5554')).toEqual(['Stopped emulator-5554'])
    expect(runs()).toEqual([])
  })

  test('its port is taken, also when the network is not shared', async () => {
    await start(machine())
    const other = inside()

    await expect(start(other, { port: 5554 })).rejects.toThrow('port 5554 or 5555 is taken')
    expect((await start(other)).serial).toBe('emulator-5556')
    expect(records().map((one) => one.space)).toEqual(['', 'pid-4026532201'])
  })

  test('its record and folder go once nothing wrote to them for 3 days, and no process is stopped', async () => {
    const theirs = await start(machine())
    const other = inside()
    // A process here may have the pid by chance, even with the same start.
    other.table.set((records()[0]?.emulator as { pid: number }).pid, 'start-40000')

    untouched(theirs.dir, 2.9)
    expect(await recoverEmulators(env(), other.deps)).toEqual([])
    untouched(theirs.dir, 3.1)
    expect(await recoverEmulators(env(), other.deps)).toEqual(['emulator-5554'])
    expect(records()).toEqual([])
    expect(runs()).toEqual([])
    expect(other.signals).toEqual([])
    expect(other.adbCalls).toEqual([])
  })

  test('one kept for weeks stays while Android writes to its disk', async () => {
    const theirs = await start(machine(), { keep: true })
    await theirs.keep()
    const disk = join(theirs.dir, 'avd', 'torq.avd', 'userdata-qemu.img.qcow2')
    writeFileSync(disk, 'data')
    untouched(theirs.dir, 20, disk)

    expect(await recoverEmulators(env(), inside().deps)).toEqual([])
    expect(existsSync(disk)).toBe(true)
  })

  test('one from the same home folder under another path is found by its folder, and holds no port for ever', async () => {
    const theirs = await start(machine())
    change({ dir: join('/root/.torq/sim/runs', theirs.dir.split('/').at(-1) as string) })
    const other = inside()

    expect(await run('list', other)).toHaveLength(1)
    untouched(theirs.dir, 4)
    expect(await recoverEmulators(env(), other.deps)).toEqual(['emulator-5554'])
    expect(runs()).toEqual([])
  })

  test('a record that nobody can read holds its port for 3 days', async () => {
    const on = inside('')
    mkdirSync(join(simDir({ HOME: home }), 'running'), { recursive: true })
    writeFileSync(record(), '')

    expect((await start(on)).serial).toBe('emulator-5556')
    const at = (Date.now() - 4 * DAY) / 1000
    utimesSync(record(), at, at)
    expect((await start(on)).serial).toBe('emulator-5554')
  })

  describe('a record of an older Torq, which names no place', () => {
    const old = async (on: Machine) => {
      const one = await start(on, { keep: true })
      await one.keep()
      change({ space: undefined })
      return one
    }

    test('is cleaned up on the machine itself as before', async () => {
      const on = machine()
      await old(on)
      expect(await run('stop', on, 'local')).toEqual(['Stopped emulator-5554'])
      await old(on)
      on.spawned.at(-1)?.exit(0)
      on.table.set(process.pid, 'another torq')
      expect(await recoverEmulators(env(), on.deps)).toEqual(['emulator-5554'])
    })

    test('is known in the container that made it by its processes, and left alone in others', async () => {
      const on = inside()
      const one = await old(on)
      const other = inside('pid-4026532202')
      other.table.clear()

      expect(await recoverEmulators(env(), other.deps)).toEqual([])
      expect(existsSync(one.dir)).toBe(true)
      expect(await run('stop', on, 'emulator-5554')).toEqual(['Stopped emulator-5554'])
    })
  })
})

describe('the real machine', () => {
  test('a port with a listener is taken', async () => {
    const server = createServer()
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const { port } = server.address() as { port: number }

    expect(await realEmulatorDeps.portFree(port)).toBe(false)
    await new Promise((done) => server.close(done))
    expect(await realEmulatorDeps.portFree(port)).toBe(true)
  })

  test.skipIf(process.platform !== 'linux')('reads a start time from /proc', async () => {
    expect(await processStart(process.pid)).toMatch(/:\d+$/)
    expect(await processStart(2 ** 30)).toBeNull()
  })

  test('starts real processes and keeps their output for the error', async () => {
    const tool = (path: string, script: string) => {
      const file = join(sdkDir(env()), path)
      writeFileSync(file, `#!/bin/sh\n${script}\n`)
      chmodSync(file, 0o755)
    }
    tool('emulator/emulator', 'echo "out of $ANDROID_HOME"; echo "ERROR no KVM" >&2; exit 3')
    tool('platform-tools/adb', 'exit 0')
    const deps: EmulatorDeps = {
      ...realEmulatorDeps,
      platform: 'linux',
      arch: 'x64',
      // /proc is Linux's alone; a signal of 0 says the same here.
      processStart: async (pid) => {
        try {
          process.kill(pid, 0)
          return 'now'
        } catch {
          return null
        }
      },
      portFree: async () => true,
    }

    const failed = startEmulator({ env: { HOME: home, PATH: process.env.PATH } }, deps)

    await expect(failed).rejects.toThrow(
      `(exit 3). Run \`torq sim doctor\`. Its last lines:\nout of ${sdkDir(env())}\nERROR no KVM`,
    )
    expect(runs()).toEqual([])
  })
})

describe('torq sim list and torq sim stop', () => {
  const run = async (command: 'list' | 'stop', on: Machine, ...positionals: string[]): Promise<string[]> => {
    const lines: string[] = []
    const ctx = { env: env(), out: (line: string) => lines.push(line) } as unknown as Context
    const parsed = { values: {}, positionals } as unknown as ParsedCommand
    await (command === 'list' ? simList(ctx, on.deps) : simStop(ctx, parsed, on.deps))
    return lines
  }

  test('show both kinds, and `local` stops only the kept one', async () => {
    const on = machine()
    const kept = await start(on, { keep: true })
    const used = await start(on)
    expect(await run('stop', on, 'local')).toEqual(['No kept emulator runs on this machine.'])
    await kept.keep()
    // The check that kept it has ended by now; the other one is this process.
    const file = join(simDir({ HOME: home }), 'running', `${kept.id}.json`)
    const record = JSON.parse(readFileSync(file, 'utf8')) as EmulatorRecord
    writeFileSync(file, JSON.stringify({ ...record, owner: { pid: 99, start: 'gone' } }))
    on.time += 65 * 60_000
    const lines = await run('list', on)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatch(/^emulator-5554 {2}started 1 h \d+ min ago, kept by a check that ended$/)
    expect(lines[1]).toEndWith('a check is using it')
    expect(await run('stop', on, 'local')).toEqual(['Stopped emulator-5554'])
    expect(records().map((one) => one.id)).toEqual([used.id])
    expect(await run('stop', on, 'local')).toEqual(['No kept emulator runs on this machine.'])
    expect(await run('stop', on, used.id)).toEqual([`Stopped ${used.id}`])
    expect(await run('list', on)).toEqual(['No emulator of Torq runs on this machine.'])
  })

  test('a wrong name is an error, and names nothing outside the records', async () => {
    const on = machine()
    await expect(run('stop', on, '../../x')).rejects.toThrow('runs no emulator')
    await expect(run('stop', on)).rejects.toThrow('say which one')
  })
})
