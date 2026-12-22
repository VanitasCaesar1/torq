import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { commandHelp, parseCommand, type ParsedCommand } from '../src/args'
import { runCli } from '../src/cli'
import { simDoctor, simSetup, type SimSetupDeps } from '../src/commands/sim-setup'
import {
  containerMemory,
  doctorChecks,
  doctorLines,
  readFacts,
  type DoctorFacts,
  type FactsDeps,
} from '../src/sim/doctor'
import { realInstallDeps, sdkDir } from '../src/sim/sdk/install'
import { PINS } from '../src/sim/sdk/pins'
import { makeContext } from './helpers'
import { startHost, type Host } from './sim-download-fake'

const GOOD: DoctorFacts = {
  platform: 'linux',
  arch: 'x64',
  kvm: 'ok',
  virtualization: true,
  virtualMachine: false,
  glibc: true,
  cpus: 4,
  memoryBytes: 16_000_000_000,
  freeBytes: 50_000_000_000,
  unzip: true,
  missingLibraries: [],
  installed: { emulator: true, platformTools: true, images: ['google_apis'] },
}

const failures = (facts: Partial<DoctorFacts>, image?: 'google_apis' | 'plain') =>
  doctorLines(doctorChecks({ ...GOOD, ...facts }, image === undefined ? {} : { image }).filter((check) => !check.ok))

describe('doctorChecks', () => {
  test('a machine with everything passes', () => {
    expect(doctorLines(doctorChecks(GOOD))).toEqual([
      'ok  Linux on x86_64',
      'ok  /dev/kvm can be used',
      'ok  4 CPUs (a sim needs 4)',
      'ok  16.0 GB of memory (a sim needs 8 GB)',
      'ok  50.0 GB of disk free (a sim needs 8.0 GB)',
      'ok  unzip',
      "ok  the emulator's shared libraries",
      'ok  the emulator 37.3.10 is installed',
      'ok  platform-tools 37.0.3 is installed',
      'ok  the google_apis system image (Android API 35) is installed',
    ])
  })

  test.each(['darwin', 'win32'])('%s gets one line, about --serial and --host', (platform) => {
    const checks = doctorChecks({ ...GOOD, platform, arch: 'arm64' })

    expect(doctorLines(checks)).toEqual([
      `no  Torq starts an emulator only on x86_64 Linux, and this is ${platform} arm64`,
      '    Fix: Use one that is running, or a phone, with `torq sim check --serial`, or a sim host with `torq sim check --host` (`torq sim-host init` sets one up)',
    ])
  })

  test('a server without nested virtualization is told plainly', () => {
    const [line, fix] = failures({ kvm: 'missing', virtualization: false, virtualMachine: true })

    expect(line).toContain('this machine has no nested virtualization')
    expect(line).toContain('Hetzner Cloud and Hostinger')
    expect(fix).toContain('torq sim check --serial')
  })

  test.each([true, null])(
    'a missing /dev/kvm where the CPU may have it (%p) says how to turn it on',
    (virtualization) => {
      const [line, fix] = failures({ kvm: 'missing', virtualization })

      expect(line).toBe('no  /dev/kvm is missing')
      expect(fix).toContain('sudo modprobe kvm_intel')
    },
  )

  test('a user who may not open /dev/kvm is told both fixes', () => {
    const [line, fix] = failures({ kvm: 'denied' })

    expect(line).toBe('no  this user may not open /dev/kvm')
    expect(fix).toContain('sudo usermod -aG kvm $USER')
    expect(fix).toContain('/etc/udev/rules.d/99-kvm.rules')
  })

  test('too few CPUs, too little memory, no unzip', () => {
    expect(failures({ cpus: 2, memoryBytes: 4_000_000_000, unzip: false })).toEqual([
      'no  2 CPUs (a sim needs 4)',
      '    Fix: use a machine with more CPUs',
      'no  4.0 GB of memory (a sim needs 8 GB)',
      '    Fix: use a machine with more memory',
      'no  unzip is missing',
      '    Fix: sudo apt-get install -y unzip',
    ])
  })

  test('a machine sold with 8 GB has enough', () => {
    expect(failures({ memoryBytes: 8_000_000_000 - 300_000_000 })).toEqual([])
  })

  test('12 GB of disk before the image is installed, less once it is', () => {
    const none = { emulator: false, platformTools: false, images: [] }

    expect(failures({ freeBytes: 11_000_000_000, installed: none })[0]).toBe(
      'no  11.0 GB of disk free (a sim needs 12.0 GB)',
    )
    expect(failures({ freeBytes: 9_000_000_000 })).toEqual([])
    expect(failures({ freeBytes: 7_000_000_000 })[0]).toBe('no  7.0 GB of disk free (a sim needs 8.0 GB)')
    expect(failures({ freeBytes: 9_000_000_000 }, 'plain')[0]).toBe('no  9.0 GB of disk free (a sim needs 12.0 GB)')
    expect(failures({ freeBytes: null })).toEqual([])
  })

  test('a computer whose BIOS hides virtualization is told to turn it on', () => {
    const [line, fix] = failures({ kvm: 'missing', virtualization: false })
    expect(line).toContain('/dev/kvm is missing')
    expect(fix).toContain('BIOS')
  })

  test('a system without glibc, and libraries nothing could check', () => {
    expect(failures({ glibc: false })[0]).toContain('Alpine')
    expect(failures({ missingLibraries: null })[0]).toContain('could not be checked')
  })

  test('missing libraries name their packages', () => {
    expect(failures({ missingLibraries: ['libpulse.so.0', 'libxkbfile.so.1', 'libodd.so.9'] })).toEqual([
      'no  shared libraries the emulator needs are missing: libpulse.so.0, libxkbfile.so.1, libodd.so.9',
      '    Fix: sudo apt-get install -y libpulse0 libxkbfile1, and install the packages that have libodd.so.9',
    ])
  })

  test('what is not installed points at setup', () => {
    expect(failures({ installed: { emulator: false, platformTools: true, images: [] } })).toEqual([
      'no  the emulator 37.3.10 is not installed',
      '    Fix: torq sim setup',
      'no  the google_apis system image (Android API 35) is not installed',
      '    Fix: torq sim setup',
    ])
    expect(failures({}, 'plain').at(-1)).toBe('    Fix: torq sim setup --image plain')
  })
})

describe('readFacts', () => {
  const errno = (code: string) => Object.assign(new Error(code), { code })
  let home: string
  beforeEach(() => void (home = mkdtempSync(join(tmpdir(), 'torq-sim-doctor-'))))

  const deps = (over: Partial<FactsDeps> = {}): FactsDeps => ({
    platform: 'linux',
    arch: 'x64',
    cpus: () => 8,
    memory: () => 32,
    openKvm: async () => {},
    cpuinfo: async () => 'flags\t\t: fpu vme svm sse',
    glibc: () => true,
    freeBytes: async (path) => {
      if (path !== home) throw errno('ENOENT')
      return 123
    },
    which: () => '/usr/bin/unzip',
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
    pins: PINS,
    ...over,
  })

  test('reads each fact, with the free space of the nearest folder that exists', async () => {
    expect(await readFacts({ HOME: home }, deps())).toEqual({
      platform: 'linux',
      arch: 'x64',
      kvm: 'ok',
      virtualization: true,
      virtualMachine: false,
      glibc: true,
      cpus: 8,
      memoryBytes: 32,
      freeBytes: 123,
      unzip: true,
      missingLibraries: [],
      installed: { emulator: false, platformTools: false, images: [] },
    })
  })

  test.each([
    ['ENOENT', 'missing'],
    ['EACCES', 'denied'],
  ] as const)('%s from /dev/kvm is %s', async (code, kvm) => {
    const openKvm = () => Promise.reject(errno(code))

    expect((await readFacts({ HOME: home }, deps({ openKvm }))).kvm).toBe(kvm)
  })

  test('an `ldd` that fails is not an answer', async () => {
    const sdk = sdkDir({ HOME: home })
    mkdirSync(join(sdk, 'emulator'), { recursive: true })
    writeFileSync(join(sdk, 'emulator', '.torq-pin.json'), JSON.stringify({ sha1: PINS.emulator.sha1 }))
    const none = () => Promise.reject(new Error('no ldd'))
    const musl = async () => ({ code: 127, stdout: '', stderr: 'Error loading shared library libnss3.so' })
    for (const run of [none, musl]) expect((await readFacts({ HOME: home }, deps({ run }))).missingLibraries).toBeNull()
  })

  test("a container's own limit is what counts", () => {
    const from = (files: Record<string, string>) =>
      containerMemory((file) => {
        const text = files[file]
        if (text === undefined) throw errno('ENOENT')
        return text
      })
    expect(from({ '/sys/fs/cgroup/memory.max': '4294967296\n' })).toBe(4_294_967_296)
    expect(from({ '/sys/fs/cgroup/memory.max': 'max\n' })).toBe(Infinity)
    expect(from({ '/sys/fs/cgroup/memory/memory.limit_in_bytes': '1000\n' })).toBe(1000)
    expect(from({})).toBe(Infinity)
  })

  test('a CPU without vmx or svm', async () => {
    const facts = await readFacts({ HOME: home }, deps({ cpuinfo: async () => 'flags : fpu sse hypervisor' }))

    expect(facts).toMatchObject({ virtualization: false, virtualMachine: true })
  })

  test('without an emulator no library is looked for, as nothing can tell which it needs', async () => {
    const run = () => Promise.reject(new Error('nothing to ask'))

    expect((await readFacts({ HOME: home }, deps({ run }))).missingLibraries).toEqual([])
  })

  test("the installed emulator's own libraries are not missing ones", async () => {
    const sdk = sdkDir({ HOME: home })
    mkdirSync(join(sdk, 'emulator', 'lib64', 'qt', 'lib'), { recursive: true })
    writeFileSync(join(sdk, 'emulator', '.torq-pin.json'), JSON.stringify({ sha1: PINS.emulator.sha1 }))
    writeFileSync(join(sdk, 'emulator', 'lib64', 'qt', 'lib', 'libQt6Core.so.6'), '')
    const asked: string[] = []
    const run: FactsDeps['run'] = async (argv) => {
      asked.push(basename(argv[1] as string))
      return {
        code: 0,
        stdout: '\tlibQt6Core.so.6 => not found\n\tlibnss3.so => not found\n\tlibc.so.6 => /c\n',
        stderr: '',
      }
    }

    expect((await readFacts({ HOME: home }, deps({ run }))).missingLibraries).toEqual(['libnss3.so'])
    // The one with a window needs more, and Torq never runs it.
    expect(asked).toEqual(['emulator', 'qemu-system-x86_64-headless'])
  })

  test('on a Mac nothing is run', async () => {
    const run = () => Promise.reject(new Error('not on a Mac'))

    const facts = await readFacts({ HOME: home }, deps({ platform: 'darwin', run }))

    expect(facts).toMatchObject({ kvm: 'missing', virtualization: null, missingLibraries: [] })
  })
})

describe('the commands', () => {
  let host: Host
  let home: string
  beforeEach(() => {
    host = startHost()
    home = mkdtempSync(join(tmpdir(), 'torq-sim-home-'))
  })
  afterEach(() => host.stop())

  const context = () => {
    const made = makeContext(home, { HOME: home, PATH: process.env.PATH })
    const errors: string[] = []
    return { ...made, errors, ctx: { ...made.ctx, err: (line: string) => errors.push(line) } }
  }
  const deps = (...facts: Partial<DoctorFacts>[]): SimSetupDeps => {
    let asked = 0
    return {
      facts: async () => ({ ...GOOD, ...facts[Math.min(asked++, facts.length - 1)] }),
      install: { ...realInstallDeps, pins: host.pins },
    }
  }
  const setup = (args: string[]) => parseCommand(['sim', 'setup', ...args], { experimental: true }) as ParsedCommand
  const none = { emulator: false, platformTools: false, images: [] }

  test('doctor exits 0 when a sim can run and 1 when not', async () => {
    const good = context()
    expect(await simDoctor(good.ctx, deps({}))).toBe(0)
    expect(good.lines.at(-1)).toBe('A sim can run on this machine.')

    const bad = context()
    expect(await simDoctor(bad.ctx, deps({ installed: none }))).toBe(1)
    expect(bad.lines.at(-1)).toBe('A sim can not run on this machine yet.')
  })

  test('setup installs the asked image', async () => {
    const { ctx, lines } = context()

    const code = await simSetup(
      ctx,
      setup(['--image', 'plain', '--accept-android-licenses']),
      deps({ installed: none }, { installed: { emulator: true, platformTools: true, images: ['plain'] } }),
    )

    expect(code).toBe(0)
    expect(host.requests).toEqual(['/emulator.zip', '/tools.zip', '/plain.zip'])
    expect(lines).toEqual([
      `Installed ${host.pins.emulator.title}, ${host.pins.platformTools.title}, ${host.pins.images.plain.title} in ${sdkDir(ctx.env)}`,
    ])
    await simSetup(ctx, setup(['--image', 'plain']), deps({}, { installed: { ...GOOD.installed, images: ['plain'] } }))
    expect(lines.at(-1)).toBe(`Already installed in ${sdkDir(ctx.env)}: nothing to download`)
  })

  test('setup downloads nothing to a machine that can not run a sim', async () => {
    const { ctx, errors } = context()

    await expect(
      simSetup(ctx, setup(['--accept-android-licenses']), deps({ kvm: 'denied', installed: none })),
    ).rejects.toThrow('nothing was downloaded')
    expect(errors[0]).toBe('no  this user may not open /dev/kvm')
    expect(errors.join('\n')).not.toContain('not installed')
    expect(host.requests).toEqual([])
    expect(existsSync(dirname(sdkDir(ctx.env)))).toBe(false)
  })

  test('setup says what the installed emulator still lacks, and exits 1', async () => {
    const { ctx, lines } = context()

    const code = await simSetup(
      ctx,
      setup(['--accept-android-licenses']),
      deps({ installed: none }, { missingLibraries: ['libnss3.so'] }),
    )

    expect(code).toBe(1)
    expect(lines.slice(1)).toEqual([
      'no  shared libraries the emulator needs are missing: libnss3.so',
      '    Fix: sudo apt-get install -y libnss3',
    ])
  })

  test('setup does not fail on the disk it has just filled', async () => {
    const { ctx } = context()

    const code = await simSetup(
      ctx,
      setup(['--accept-android-licenses']),
      deps({ installed: none, freeBytes: 12_500_000_000 }, { freeBytes: 7_000_000_000 }),
    )

    expect(code).toBe(0)
  })

  test('setup refuses another image', async () => {
    const { ctx } = context()

    await expect(simSetup(ctx, setup(['--image', 'play']), deps({}))).rejects.toThrow('google_apis or plain')
  })

  test('both are part of the hidden sim group', async () => {
    const lines: string[] = []
    const { ctx } = makeContext(home, { HOME: home })
    const run = (argv: string[], env: Record<string, string>) =>
      runCli(argv, { ...ctx, env: { HOME: home, ...env }, out: (line) => lines.push(line), err: () => {} })

    expect(await run(['sim', 'doctor'], {})).toBe(1)
    expect(lines).toEqual([])
    expect(await run(['sim', 'setup', '--help'], { TORQ_EXPERIMENTAL_SIM: '1' })).toBe(0)
    expect(lines.join('\n')).toContain('--accept-android-licenses')
    expect(commandHelp('sim')).toContain('doctor')
  })
})
