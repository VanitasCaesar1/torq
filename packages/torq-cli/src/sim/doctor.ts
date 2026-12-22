// `torq sim doctor`: whether this machine can run a sim, and how to fix what stops it (docs/designs/simulators.md, "The
// emulator"). `doctorChecks` only reads the facts, so it is tested anywhere; `readFacts` reads them from the machine.
import { constants, existsSync, readFileSync } from 'node:fs'
import { access, readdir, readFile, statfs } from 'node:fs/promises'
import { availableParallelism, totalmem } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { spawnRunner, type Runner } from '../ship/certs'
import { childEnv } from '../ship/env'
import { installedPackages, sdkDir, type Installed } from './sdk/install'
import { PINS, type Pins, type SimImage } from './sdk/pins'

type Env = Record<string, string | undefined>

const CPUS = 4
/** A machine sold with 8 GB shows a little less than that. */
const MEMORY_BYTES = 7_500_000_000
/** Room for the download, the unpacked packages and one run. */
const SETUP_DISK_BYTES = 12_000_000_000
/** Room for one run once they are installed: the device's data partition is 6 GB. */
const RUN_DISK_BYTES = 8_000_000_000

export interface DoctorFacts {
  platform: string
  arch: string
  /** Whether `/dev/kvm` can be read and written. */
  kvm: 'ok' | 'missing' | 'denied'
  /** Whether the CPU reports `vmx` or `svm`. Null when that could not be read. */
  virtualization: boolean | null
  /** Whether this is a virtual machine, as its CPU tells it. */
  virtualMachine: boolean
  /** Google's emulator is built for glibc, which Alpine lacks. */
  glibc: boolean
  cpus: number
  memoryBytes: number
  /** Where the sim's files go. Null when it could not be read. */
  freeBytes: number | null
  unzip: boolean
  /** Shared libraries the installed emulator needs and the machine lacks. Null when `ldd` could not tell. */
  missingLibraries: string[] | null
  installed: Installed
}

export interface Check {
  ok: boolean
  /**
   * `install` is what `torq sim setup` puts right; the rest is for the person to. `library` is apart because only the
   * installed emulator can tell all of them.
   */
  about: 'machine' | 'library' | 'install'
  text: string
  fix?: string
}

/** Ubuntu's package for a library. */
const PACKAGES: Record<string, string> = {
  'libasound.so.2': 'libasound2t64',
  'libEGL.so.1': 'libegl1',
  'libGL.so.1': 'libgl1',
  'libnspr4.so': 'libnspr4',
  'libnss3.so': 'libnss3',
  'libnssutil3.so': 'libnss3',
  'libpulse.so.0': 'libpulse0',
  'libX11-xcb.so.1': 'libx11-xcb1',
  'libX11.so.6': 'libx11-6',
  'libXcomposite.so.1': 'libxcomposite1',
  'libXcursor.so.1': 'libxcursor1',
  'libXdamage.so.1': 'libxdamage1',
  'libXi.so.6': 'libxi6',
  'libxkbcommon.so.0': 'libxkbcommon0',
  'libxkbfile.so.1': 'libxkbfile1',
  'libXtst.so.6': 'libxtst6',
}

const gigabytes = (bytes: number): string => `${(bytes / 1_000_000_000).toFixed(1)} GB`

function libraryFix(missing: string[]): string {
  const packages = [...new Set(missing.flatMap((name) => PACKAGES[name] ?? []))]
  const unknown = missing.filter((name) => PACKAGES[name] === undefined)
  return [
    ...(packages.length === 0 ? [] : [`sudo apt-get install -y ${packages.join(' ')}`]),
    ...(unknown.length === 0 ? [] : [`install the packages that have ${unknown.join(', ')}`]),
  ].join(', and ')
}

function kvmCheck({ kvm, virtualization, virtualMachine }: DoctorFacts): Check {
  const machine = 'machine'
  if (kvm === 'ok') return { ok: true, about: machine, text: '/dev/kvm can be used' }
  if (kvm === 'denied')
    return {
      ok: false,
      about: machine,
      text: 'this user may not open /dev/kvm',
      fix: 'sudo usermod -aG kvm $USER, then log in again. On a CI runner: echo \'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"\' | sudo tee /etc/udev/rules.d/99-kvm.rules && sudo udevadm control --reload-rules && sudo udevadm trigger --name-match=kvm',
    }
  // A BIOS that has it off hides it from the CPU's flags too, so only a virtual machine is told that it can't.
  if (virtualization === false && virtualMachine)
    return {
      ok: false,
      about: machine,
      text: 'this machine has no nested virtualization: its CPU reports neither vmx nor svm, and there is no /dev/kvm. Hetzner Cloud and Hostinger VPS plans are like this. It can not run a sim',
      fix: "use a machine with KVM, GitHub's Linux runners, or a phone with `torq sim check --serial`",
    }
  return {
    ok: false,
    about: machine,
    text: '/dev/kvm is missing',
    fix: 'turn virtualization on in the BIOS, or nested virtualization for this virtual machine, then: sudo modprobe kvm_intel (kvm_amd on AMD). In a container, start it with --device /dev/kvm',
  }
}

function libraryCheck(missing: string[] | null): Check {
  const about = 'library'
  if (missing === null)
    return {
      ok: false,
      about,
      text: "the emulator's shared libraries could not be checked, because ldd is missing or failed",
      fix: 'install ldd (on Ubuntu: sudo apt-get install -y libc-bin)',
    }
  if (missing.length === 0) return { ok: true, about, text: "the emulator's shared libraries" }
  return {
    ok: false,
    about,
    text: `shared libraries the emulator needs are missing: ${missing.join(', ')}`,
    fix: libraryFix(missing),
  }
}

/** What to do on a machine where Torq starts no emulator. `torq sim check`, `setup` and `doctor` all say it. */
export const OTHER_SIMS =
  'Use one that is running, or a phone, with `torq sim check --serial`, or a sim host with `torq sim check --host` (`torq sim-host init` sets one up)'

/** One line for each thing a sim needs. `image` is the one asked about; else the installed one. */
export function doctorChecks(
  facts: DoctorFacts,
  { image, pins = PINS }: { image?: SimImage; pins?: Pins } = {},
): Check[] {
  if (facts.platform !== 'linux' || facts.arch !== 'x64')
    return [
      {
        ok: false,
        about: 'machine',
        text: `Torq starts an emulator only on x86_64 Linux, and this is ${facts.platform} ${facts.arch}`,
        fix: OTHER_SIMS,
      },
    ]
  const chosen = image ?? facts.installed.images[0] ?? 'google_apis'
  const hasImage = facts.installed.images.includes(chosen)
  const ready = facts.installed.emulator && facts.installed.platformTools && hasImage
  const disk = ready ? RUN_DISK_BYTES : SETUP_DISK_BYTES
  const checks: Check[] = [
    facts.glibc
      ? { ok: true, about: 'machine', text: 'Linux on x86_64' }
      : {
          ok: false,
          about: 'machine',
          text: "this Linux has no glibc, which Google's emulator needs. Alpine is like this",
          fix: 'use a system or a container image with glibc, such as Ubuntu or Debian',
        },
    kvmCheck(facts),
    {
      ok: facts.cpus >= CPUS,
      about: 'machine',
      text: `${facts.cpus} CPUs (a sim needs ${CPUS})`,
      fix: 'use a machine with more CPUs',
    },
    {
      ok: facts.memoryBytes >= MEMORY_BYTES,
      about: 'machine',
      text: `${gigabytes(facts.memoryBytes)} of memory (a sim needs 8 GB)`,
      fix: 'use a machine with more memory',
    },
    {
      // Unknown free space stops nothing: a download that runs out says so.
      ok: facts.freeBytes === null || facts.freeBytes >= disk,
      about: 'machine',
      text:
        facts.freeBytes === null
          ? 'free disk space could not be read'
          : `${gigabytes(facts.freeBytes)} of disk free (a sim needs ${gigabytes(disk)})`,
      fix: 'free some space in your home folder',
    },
    {
      ok: facts.unzip,
      about: 'machine',
      text: facts.unzip ? 'unzip' : 'unzip is missing',
      fix: 'sudo apt-get install -y unzip',
    },
    ...(facts.installed.emulator ? [libraryCheck(facts.missingLibraries)] : []),
  ]
  const setup = `torq sim setup${chosen === 'google_apis' ? '' : ` --image ${chosen}`}`
  for (const [ok, title] of [
    [facts.installed.emulator, pins.emulator.title],
    [facts.installed.platformTools, pins.platformTools.title],
    [hasImage, pins.images[chosen].title],
  ] as const)
    checks.push({ ok, about: 'install', text: ok ? `${title} is installed` : `${title} is not installed`, fix: setup })
  return checks
}

/** The lines a person reads: a mark, what was found, and under a failure how to fix it. */
export function doctorLines(checks: Check[]): string[] {
  return checks.flatMap(({ ok, text, fix }) => [
    `${ok ? 'ok ' : 'no '} ${text}`,
    ...(ok || fix === undefined ? [] : [`    Fix: ${fix}`]),
  ])
}

// ---- Reading the machine ------------------------------------------------------------------------------------------

export interface FactsDeps {
  platform: string
  arch: string
  cpus: () => number
  memory: () => number
  /** Rejects with `ENOENT` when `/dev/kvm` is missing, and another error when it may not be used. */
  openKvm: () => Promise<void>
  cpuinfo: () => Promise<string>
  glibc: () => boolean
  freeBytes: (path: string) => Promise<number>
  which: (tool: string, path: string | undefined) => string | null
  run: Runner
  pins: Pins
}

/** What a container may use. `totalmem` gives the whole machine's. */
export function containerMemory(read = (file: string): string => readFileSync(file, 'utf8')): number {
  for (const file of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    try {
      const limit = read(file).trim()
      return limit === 'max' ? Infinity : Number(limit)
    } catch {
      // The other version of cgroups, or no container.
    }
  }
  return Infinity
}

export const realFactsDeps: FactsDeps = {
  platform: process.platform,
  arch: process.arch,
  cpus: availableParallelism,
  memory: () => Math.min(totalmem(), containerMemory()),
  openKvm: () => access('/dev/kvm', constants.R_OK | constants.W_OK),
  cpuinfo: () => readFile('/proc/cpuinfo', 'utf8'),
  glibc: () => existsSync('/lib64/ld-linux-x86-64.so.2'),
  freeBytes: async (path) => {
    const { bavail, bsize } = await statfs(path)
    return bavail * bsize
  },
  which: (tool, path) => Bun.which(tool, { PATH: path ?? '' }),
  run: spawnRunner,
  pins: PINS,
}

/** The free space of the file system `path` is, or will be, on. */
async function freeAt(path: string, deps: FactsDeps): Promise<number | null> {
  for (let at = path; ; at = dirname(at)) {
    try {
      return await deps.freeBytes(at)
    } catch {
      if (dirname(at) === at) return null
    }
  }
}

/**
 * What the installed emulator's own programs ask for. Only the one without a window is looked at: the other needs
 * libraries for sound and a display, which a server lacks and Torq never uses.
 */
async function missingLibraries(env: Env, deps: FactsDeps): Promise<string[] | null> {
  const emulator = join(sdkDir(env), 'emulator')
  // The emulator brings libraries of its own, which `ldd` does not find without its launcher.
  const own = new Set(
    (await readdir(join(emulator, 'lib64'), { recursive: true }).catch(() => [] as string[])).map((file) =>
      basename(file),
    ),
  )
  const missing = new Set<string>()
  for (const binary of ['emulator', 'qemu/linux-x86_64/qemu-system-x86_64-headless']) {
    const answer = await deps.run(['ldd', join(emulator, binary)], childEnv(env)).catch(() => null)
    const absent = [...(answer?.stdout ?? '').matchAll(/^\s*(\S+) => not found/gm)]
    if (answer === null || (answer.code !== 0 && absent.length === 0)) return null
    for (const [, name] of absent) if (!own.has(name as string)) missing.add(name as string)
  }
  return [...missing].sort()
}

export async function readFacts(env: Env, deps: FactsDeps = realFactsDeps): Promise<DoctorFacts> {
  const linux = deps.platform === 'linux'
  const installed = await installedPackages(env, deps.pins)
  const kvm = !linux
    ? 'missing'
    : await deps.openKvm().then(
        () => 'ok' as const,
        (error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? ('missing' as const) : ('denied' as const)),
      )
  const cpuinfo = linux ? await deps.cpuinfo().catch(() => null) : null
  return {
    platform: deps.platform,
    arch: deps.arch,
    kvm,
    virtualization: cpuinfo === null ? null : /\b(vmx|svm)\b/.test(cpuinfo),
    virtualMachine: /\bhypervisor\b/.test(cpuinfo ?? ''),
    glibc: !linux || deps.glibc(),
    cpus: deps.cpus(),
    memoryBytes: deps.memory(),
    freeBytes: await freeAt(sdkDir(env), deps),
    unzip: deps.which('unzip', env.PATH) !== null,
    missingLibraries: linux && installed.emulator ? await missingLibraries(env, deps) : [],
    installed,
  }
}
