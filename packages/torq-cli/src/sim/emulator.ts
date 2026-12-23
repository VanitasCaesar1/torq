// Starts, watches and stops the emulator a check runs on (docs/designs/simulators.md, "The emulator"). Each run gets a free
// port and a new data folder, and each running emulator a record in ~/.torq/sim/running/, so the next run can remove
// what a killed one left, and `--keep`, `list` and `stop` can find one again.
import type { EventEmitter } from 'node:events'
import { closeSync, openSync } from 'node:fs'
import { link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { basename, join } from 'node:path'
import { CliError } from '../errors'
import { childEnv } from '../ship/env'
import { spawnAdb, type AdbRunner } from './adb'
import { OTHER_SIMS } from './doctor'
import { LEFT_MS, PID_SPACE, pidSpace } from './host/pid-space'
import { AVD_NAME, writeAvd } from './sdk/avd'
import { simDir } from './lock'
import { installedPackages, sdkDir } from './sdk/install'
import { PINS, type Pins, type SimImage } from './sdk/pins'

type Env = Record<string, string | undefined>

/** The console ports `adb` looks for emulators on. An emulator takes the even port and the one after it. */
const FIRST_PORT = 5554
const LAST_PORT = 5584
const BOOT_TIMEOUT_MS = 300_000
const POLL_MS = 1000
const ADB_TIMEOUT_MS = 10_000
/** How long `adb emu kill`, then SIGTERM, then SIGKILL get to end the process. */
const ASK_MS = 15_000
const SIGNAL_MS = 5000
const LOG_LINES = 20

export interface EmulatorProcess {
  pid: number
  exited: Promise<number>
  /** Lets Torq end while the emulator keeps running. */
  unref(): void
}

export interface EmulatorDeps {
  platform: string
  arch: string
  /** Starts the emulator with both its outputs in `log`. `detached` puts it outside the terminal's process group. */
  spawn: (argv: string[], options: { env: Record<string, string>; log: string; detached: boolean }) => EmulatorProcess
  adb: (file: string, env: Record<string, string>) => AdbRunner
  /** When the process started, in a form that differs for another process with the same pid. Null when it is gone. */
  processStart: (pid: number) => Promise<string | null>
  /** Whose pids this process sees (host/pid-space.ts). */
  space: () => string
  kill: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void
  portFree: (port: number) => Promise<boolean>
  sleep: (ms: number) => Promise<void>
  now: () => number
  pins: Pins
}

/** Linux keeps a process's start time in /proc, in ticks since the boot that `boot_id` names. */
export async function processStart(pid: number): Promise<string | null> {
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => null)
  if (stat === null) return null
  // The name is in brackets and may hold spaces, so count from after it: the state first, the start time 20th.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  if (fields[0] === 'Z' || fields[0] === 'X') return null
  const boot = await readFile('/proc/sys/kernel/random/boot_id', 'utf8').catch(() => '')
  return `${boot.trim()}:${fields[19]}`
}

function portFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const server = createServer()
    // Bun's types leave the event methods off a server.
    ;(server as unknown as EventEmitter).once('error', () => done(false))
    server.listen(port, '127.0.0.1', () => server.close(() => done(true)))
  })
}

export const realEmulatorDeps: EmulatorDeps = {
  platform: process.platform,
  arch: process.arch,
  spawn: (argv, { env, log, detached }) => {
    const out = openSync(log, 'a')
    try {
      return Bun.spawn(argv, { env, stdin: 'ignore', stdout: out, stderr: out, detached })
    } catch {
      throw new CliError(`${argv[0]} could not start. Run \`torq sim doctor\``)
    } finally {
      closeSync(out)
    }
  },
  adb: spawnAdb,
  processStart,
  space: pidSpace,
  kill: (pid, signal) => {
    try {
      process.kill(pid, signal)
    } catch {
      // It ended first.
    }
  },
  portFree,
  sleep: (ms) => Bun.sleep(ms),
  now: Date.now,
  pins: PINS,
}

// ---- Records ------------------------------------------------------------------------------------------------------

interface ProcessIdentity {
  pid: number
  start: string
}

export interface EmulatorRecord {
  /** The serial, so claiming the record claims the port. */
  id: string
  serial: string
  port: number
  /** The run's own folder: the device, its data and its log. */
  dir: string
  startedAt: number
  checkId: string | null
  keep: boolean
  /** The Torq process that started it, and the emulator. */
  owner: ProcessIdentity
  emulator: ProcessIdentity | null
  /** Whose pids those two are: empty for the machine's own. An older Torq did not say. */
  space?: string
}

const recordsDir = (env: Env): string => join(simDir(env), 'running')
const runsDir = (env: Env): string => join(simDir(env), 'runs')
const recordFile = (env: Env, id: string): string => join(recordsDir(env), `${id}.json`)

/** A record is a file in a user folder, so it may name only what Torq makes. */
function parseRecord(env: Env, text: string): EmulatorRecord | null {
  const identity = (value: unknown): boolean => {
    const one = value as Partial<ProcessIdentity> | null
    return typeof one?.start === 'string' && Number.isInteger(one.pid) && (one.pid as number) > 1
  }
  try {
    const value = JSON.parse(text) as EmulatorRecord
    if (!/^emulator-\d{4}$/.test(value.id) || value.serial !== value.id) return null
    if (typeof value.dir !== 'string' || !basename(value.dir).startsWith('run-')) return null
    if (!identity(value.owner) || (value.emulator !== null && !identity(value.emulator))) return null
    if (value.space !== undefined && value.space !== '' && !PID_SPACE.test(value.space)) return null
    // A container may have the same home folder under another path.
    return { ...value, dir: join(runsDir(env), basename(value.dir)) }
  } catch {
    return null
  }
}

async function readRecords(env: Env): Promise<EmulatorRecord[]> {
  const names = await readdir(recordsDir(env)).catch(() => [] as string[])
  const records = []
  for (const name of names.filter((item) => item.endsWith('.json'))) {
    const record = parseRecord(env, await readFile(join(recordsDir(env), name), 'utf8').catch(() => ''))
    if (record !== null) records.push(record)
  }
  return records.sort((a, b) => a.startedAt - b.startedAt || a.port - b.port)
}

/** Writes the whole record in one step: false when `onlyNew` and there is one with this id. */
async function saveRecord(env: Env, record: EmulatorRecord, onlyNew = false): Promise<boolean> {
  const file = recordFile(env, record.id)
  const next = `${file}.${basename(record.dir)}`
  await writeFile(next, JSON.stringify(record), { mode: 0o600 })
  try {
    // A hard link fails when the name is taken, which makes it the claim.
    if (onlyNew) await link(next, file)
    else await rename(next, file)
    return true
  } catch (error) {
    if (onlyNew && (error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  } finally {
    await rm(next, { force: true })
  }
}

async function isRunning(identity: ProcessIdentity | null, deps: EmulatorDeps): Promise<boolean> {
  return identity !== null && (await deps.processStart(identity.pid)) === identity.start
}

/**
 * True for a record of another container or sandbox that shares this home folder, or of the machine when this is one.
 * Its processes look gone from here whether they run or not, so nothing of it is stopped. Its port stays taken: the
 * network may be shared, and one `adb` server knows an emulator by its port alone.
 */
async function isForeign(record: EmulatorRecord, deps: EmulatorDeps): Promise<boolean> {
  const own = deps.space()
  if (record.space !== undefined && own !== 'pid-unknown') return record.space !== own
  // One side did not say. A process that is the recorded one, down to its start time, answers it.
  return own !== '' && !(await isRunning(record.owner, deps)) && !(await isRunning(record.emulator, deps))
}

/**
 * True once nothing wrote to a record or to its run's folder for days. Android writes to its disk all the time, so an
 * emulator that runs shows it there, also to those who can't see its process.
 */
async function isLeft(file: string, dir: string | null, deps: EmulatorDeps): Promise<boolean> {
  const inside = dir === null ? [] : await readdir(dir, { recursive: true }).catch(() => [] as string[])
  const all = dir === null ? [file] : [file, dir, ...inside.map((name) => join(dir, name))]
  const times = await Promise.all(
    all.map((one) =>
      lstat(one).then(
        (stat) => stat.mtimeMs,
        () => 0,
      ),
    ),
  )
  const newest = Math.max(...times)
  return newest > 0 && deps.now() - newest > LEFT_MS
}

async function ended(identity: ProcessIdentity, ms: number, deps: EmulatorDeps): Promise<boolean> {
  const until = deps.now() + ms
  while (await isRunning(identity, deps)) {
    if (deps.now() >= until) return false
    await deps.sleep(250)
  }
  return true
}

const adbFile = (env: Env): string => join(sdkDir(env), 'platform-tools', 'adb')

/** What the emulator and `adb` run with. */
function simEnv(env: Env, avdHome?: string): Record<string, string> {
  const sdk = sdkDir(env)
  return {
    ...childEnv(env),
    ANDROID_HOME: sdk,
    ANDROID_SDK_ROOT: sdk,
    ...(avdHome === undefined ? {} : { ANDROID_AVD_HOME: avdHome }),
  }
}

/** Ends the record's emulator, then removes its folder and the record. */
async function end(env: Env, record: EmulatorRecord, deps: EmulatorDeps): Promise<void> {
  const emulator = record.emulator
  // Asked only while the process is the one that was started: after it, the port may be another emulator's.
  if (emulator !== null && (await isRunning(emulator, deps))) {
    await deps
      .adb(adbFile(env), simEnv(env))(['-s', record.serial, 'emu', 'kill'], ADB_TIMEOUT_MS)
      .catch(() => {})
    let gone = await ended(emulator, ASK_MS, deps)
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      if (gone) break
      deps.kill(emulator.pid, signal)
      gone = await ended(emulator, SIGNAL_MS, deps)
    }
    if (!gone) throw new CliError(`the emulator ${record.serial} (process ${emulator.pid}) did not end`)
  }
  await rm(record.dir, { recursive: true, force: true })
  // The id may be another run's by now; its folder tells them apart.
  const now = parseRecord(env, await readFile(recordFile(env, record.id), 'utf8').catch(() => ''))
  if (now?.dir === record.dir) await rm(recordFile(env, record.id), { force: true })
}

/** A container that ran as root may leave a record nobody here can read. It holds its port no longer than others do. */
async function removeUnreadable(env: Env, deps: EmulatorDeps): Promise<void> {
  const readable = new Set((await readRecords(env)).map((record) => `${record.id}.json`))
  for (const name of await readdir(recordsDir(env)).catch(() => [] as string[])) {
    if (!/^emulator-\d{4}\.json$/.test(name) || readable.has(name)) continue
    const file = join(recordsDir(env), name)
    if (await isLeft(file, null, deps)) await rm(file, { force: true }).catch(() => {})
  }
}

/**
 * Removes what killed runs left. An emulator whose Torq process is alive is left alone, and so is one that was kept on
 * purpose and still runs. One of another container or sandbox goes only when nothing wrote to its files for days, and
 * then no process is stopped for it. Returns the ids it removed.
 */
export async function recoverEmulators(env: Env, deps: EmulatorDeps = realEmulatorDeps): Promise<string[]> {
  const removed: string[] = []
  await removeUnreadable(env, deps)
  for (const record of await readRecords(env)) {
    if (await isForeign(record, deps)) {
      if (!(await isLeft(recordFile(env, record.id), record.dir, deps))) continue
      // Files of another user may refuse to go. The port is free all the same.
      await rm(record.dir, { recursive: true, force: true }).catch(() => {})
      await rm(recordFile(env, record.id), { force: true }).then(
        () => removed.push(record.id),
        () => {},
      )
      continue
    }
    if (await isRunning(record.owner, deps)) continue
    if (record.keep && (await isRunning(record.emulator, deps))) continue
    // One that would not end keeps its record, so the next run tries again.
    await end(env, record, deps).then(
      () => removed.push(record.id),
      () => {},
    )
  }
  return removed
}

export interface ListedEmulator extends EmulatorRecord {
  /** Where a foreign one was started. Whether it still runs can't be seen from here. */
  elsewhere: string | null
}

const place = (record: EmulatorRecord): string =>
  record.space ? 'in a container or sandbox of its own' : 'outside this container or sandbox'

/** The emulators that run or are starting, after removing what killed runs left. */
export async function listEmulators(env: Env, deps: EmulatorDeps = realEmulatorDeps): Promise<ListedEmulator[]> {
  await recoverEmulators(env, deps)
  const listed = []
  for (const record of await readRecords(env))
    listed.push({ ...record, elsewhere: (await isForeign(record, deps)) ? place(record) : null })
  return listed
}

/** Stops one, kept or not. False when there is none with this id. Refuses one that can't be seen from here. */
export async function stopEmulator(env: Env, id: string, deps: EmulatorDeps = realEmulatorDeps): Promise<boolean> {
  const record = (await readRecords(env)).find((item) => item.id === id)
  if (record === undefined) return false
  if (await isForeign(record, deps))
    throw new CliError(
      `${id} was started ${place(record)}, and can't be stopped from here. Run \`torq sim stop ${id}\` there. If that place is gone, its record and files go by themselves ${LEFT_MS / 86_400_000} days after they were last written to`,
    )
  await end(env, record, deps)
  return true
}

// ---- Starting -----------------------------------------------------------------------------------------------------

/** The flags of Torq's emulator, on a machine and in a sim host's slot, which names its own `gpu`. */
export function emulatorArgs(options: { port: number; dnsServer?: string; gpu?: string }): string[] {
  const { port, dnsServer, gpu = 'software' } = options
  return [
    ...['-avd', AVD_NAME, '-port', String(port)],
    ...['-no-window', '-no-audio', '-no-boot-anim', '-no-snapshot', '-no-metrics'],
    ...['-accel', 'on', '-gpu', gpu, '-memory', '4096', '-cores', '2'],
    ...(dnsServer === undefined ? [] : ['-dns-server', dnsServer]),
  ]
}

export interface StartOptions {
  env: Env
  /** The installed one when left out, and `google_apis` when both are. */
  image?: SimImage
  /** An even console port. The first free one when left out. */
  port?: number
  /** It may outlive Torq: `Emulator.keep` then leaves it running until `torq sim stop`. */
  keep?: boolean
  checkId?: string
  /** Progress, one line at a time. */
  log?: (line: string) => void
}

export interface Emulator {
  id: string
  serial: string
  image: SimImage
  /** The run's folder, and the emulator's own output in it. Both go when the emulator is stopped. */
  dir: string
  logFile: string
  /** The `adb` that goes with this emulator, and the environment to run it in. */
  adb: string
  env: Record<string, string>
  bootSeconds: number
  /** Leaves it running when Torq ends. Until this is called, a killed run's emulator is one to clean up. */
  keep(): Promise<void>
  stop(): Promise<void>
}

function refuseOtherMachines(deps: EmulatorDeps): void {
  if (deps.platform === 'linux' && deps.arch === 'x64') return
  throw new CliError(
    `Torq starts an emulator only on x86_64 Linux, and this is ${deps.platform} ${deps.arch}. ${OTHER_SIMS}`,
  )
}

async function chooseImage(env: Env, asked: SimImage | undefined, pins: Pins): Promise<SimImage> {
  const found = await installedPackages(env, pins)
  const image = asked ?? found.images[0] ?? 'google_apis'
  if (found.emulator && found.platformTools && found.images.includes(image)) return image
  const flag = asked === undefined ? '' : ` --image ${asked}`
  throw new CliError(`the emulator is not installed. Run \`torq sim setup${flag}\``)
}

/** Writes the record of the first free port, which claims it. */
async function claimPort(
  env: Env,
  record: Omit<EmulatorRecord, 'id' | 'serial' | 'port'>,
  asked: number | undefined,
  deps: EmulatorDeps,
): Promise<EmulatorRecord> {
  if (asked !== undefined && (asked % 2 !== 0 || asked < FIRST_PORT || asked > LAST_PORT))
    throw new CliError(`the emulator's port must be an even number from ${FIRST_PORT} to ${LAST_PORT}`)
  const last = asked ?? LAST_PORT
  for (let port = asked ?? FIRST_PORT; port <= last; port += 2) {
    if (!(await deps.portFree(port)) || !(await deps.portFree(port + 1))) continue
    const claim = { ...record, id: `emulator-${port}`, serial: `emulator-${port}`, port }
    if (await saveRecord(env, claim, true)) return claim
  }
  throw new CliError(
    asked === undefined
      ? `every emulator port from ${FIRST_PORT} to ${LAST_PORT + 1} is taken. Stop one with \`torq sim stop\``
      : `port ${asked} or ${asked + 1} is taken`,
  )
}

async function logTail(file: string): Promise<string> {
  const text = await readFile(file, 'utf8').catch(() => '')
  const lines = text.split('\n').filter((line) => line.trim() !== '')
  return lines.length === 0 ? 'It printed nothing.' : `Its last lines:\n${lines.slice(-LOG_LINES).join('\n')}`
}

/** Waits for Android to finish starting and for its package manager to answer. */
async function waitForBoot(
  serial: string,
  child: EmulatorProcess,
  adb: AdbRunner,
  logFile: string,
  deps: EmulatorDeps,
): Promise<void> {
  let exit: number | null = null
  const exited = child.exited.then((code) => void (exit = code))
  const until = deps.now() + BOOT_TIMEOUT_MS
  const ask = async (...command: string[]): Promise<string> => {
    try {
      const { stdout } = await adb(['-s', serial, 'shell', ...command], ADB_TIMEOUT_MS)
      return new TextDecoder().decode(stdout).trim()
    } catch {
      // Not there yet.
      return ''
    }
  }
  const up = async (): Promise<boolean> =>
    (await ask('getprop', 'sys.boot_completed')) === '1' && (await ask('pm', 'path', 'android')).includes('package:')
  for (;;) {
    const booted = await Promise.race([up(), exited.then(() => false)])
    if (exit !== null)
      throw new CliError(
        `the emulator ended while it started (exit ${exit}). Run \`torq sim doctor\`. ${await logTail(logFile)}`,
      )
    if (booted) return
    if (deps.now() >= until)
      throw new CliError(
        `the emulator did not start Android in ${BOOT_TIMEOUT_MS / 1000} seconds. Run \`torq sim doctor\`. ${await logTail(logFile)}`,
      )
    await Promise.race([deps.sleep(POLL_MS), exited])
  }
}

/** Refuses a machine that can't start one, or that lacks the packages, before anything slow is done for it. */
export async function emulatorReady(env: Env, deps: EmulatorDeps = realEmulatorDeps): Promise<void> {
  refuseOtherMachines(deps)
  await chooseImage(env, undefined, deps.pins)
}

/** Starts an emulator and waits for Android. The caller stops it, unless it is to be kept. */
export async function startEmulator(options: StartOptions, deps: EmulatorDeps = realEmulatorDeps): Promise<Emulator> {
  const { env } = options
  const keep = options.keep === true
  const say = options.log ?? (() => {})
  refuseOtherMachines(deps)
  const image = await chooseImage(env, options.image, deps.pins)
  await recoverEmulators(env, deps)
  await mkdir(recordsDir(env), { recursive: true, mode: 0o700 })
  await mkdir(runsDir(env), { recursive: true, mode: 0o700 })

  const dir = await mkdtemp(join(runsDir(env), 'run-'))
  let record: EmulatorRecord | null = null
  let child: EmulatorProcess | null = null
  try {
    const start = await deps.processStart(process.pid)
    if (start === null) throw new CliError("Torq could not read its own process's start time from /proc")
    record = await claimPort(
      env,
      {
        dir,
        startedAt: deps.now(),
        checkId: options.checkId ?? null,
        keep: false,
        owner: { pid: process.pid, start },
        emulator: null,
        space: deps.space(),
      },
      options.port,
      deps,
    )
    const childEnvironment = simEnv(env, await writeAvd(dir, deps.pins.images[image]))
    const adb = deps.adb(adbFile(env), childEnvironment)
    // Before the emulator, so the key that lets `adb` in exists when the device first starts.
    const server = await adb(['start-server'], 60_000).catch((error: unknown) => ({ code: 1, stderr: String(error) }))
    if (server.code !== 0) throw new CliError(`adb could not start: ${server.stderr.trim()}. Run \`torq sim doctor\``)
    const logFile = join(dir, 'emulator.log')
    say(`Starting the emulator ${record.serial}`)
    const began = deps.now()
    child = deps.spawn([join(sdkDir(env), 'emulator', 'emulator'), ...emulatorArgs({ port: record.port })], {
      env: childEnvironment,
      log: logFile,
      detached: keep,
    })
    const started = await deps.processStart(child.pid)
    if (started !== null) {
      record.emulator = { pid: child.pid, start: started }
      await saveRecord(env, record)
    }
    await waitForBoot(record.serial, child, adb, logFile, deps)
    const bootSeconds = Math.round((deps.now() - began) / 1000)
    say(`Android started in ${bootSeconds} s`)
    const running = record
    const own = child
    return {
      id: running.id,
      serial: running.serial,
      image,
      dir,
      logFile,
      adb: adbFile(env),
      env: childEnvironment,
      bootSeconds,
      keep: async () => {
        running.keep = true
        await saveRecord(env, running)
        own.unref()
      },
      stop: () => end(env, running, deps),
    }
  } catch (error) {
    // The first error is the one to report.
    if (record === null) await rm(dir, { recursive: true, force: true })
    else await end(env, record, deps).catch(() => {})
    throw error
  }
}
