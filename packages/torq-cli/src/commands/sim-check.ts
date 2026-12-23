// `torq sim check` (docs/designs/simulators.md, "How a check works"): makes the update and the sim build, runs the steps
// on the sim, and writes the result. All heavy work ends before the sim is touched. With `--host` the same build and
// update go to a sim host, which runs the steps (docs/designs/sim-host.md, "A session").
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join, relative, resolve } from 'node:path'
import type { Framework } from 'torq-protocol'
import { intOption, stringOption, type ParsedCommand } from '../args'
import { detectFramework, findAppRoot, readTorqConfig } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { headCommit } from '../git'
import { childEnv } from '../ship/env'
import { maskAll } from '../ship/redact'
import { Adb, adbProgram, findAdb, listDevices, type AdbProgram, type AdbRunner } from '../sim/adb'
import { makeSimBuild, readSimBuild, SIM_ABIS, type SimAbi, type SimBuild, type SimBuildDeps } from '../sim/build'
import { needsStoreBuild, realClock, runCheck, type Clock } from '../sim/check'
import { emulatorReady, startEmulator, type Emulator } from '../sim/emulator'
import { recorderFile, type Collected } from '../sim/evidence'
import { EMULATOR_ONLY, EXTRAS, SAFETY_NET_PRELUDE, type ExtraName } from '../sim/extras'
import {
  aborted,
  checkFileName,
  downloadEvidence,
  follow,
  HostError,
  hostEvidence,
  isReport,
  HostClient,
  mayPass,
  sessionResult,
  whileAway,
} from '../sim/host/client'
import { findHost, SESSION_ID, type SimHost } from '../sim/host/hosts'
import {
  LIMITS as HOST_LIMITS,
  parseStartOrder,
  sentAssets,
  type EvidenceFile,
  type PackageOrder,
  type Session,
  type Started,
  type StartOrder,
} from '../sim/host/protocol'
import { keepTunnel } from '../sim/host/tunnel'
import type { LocalServerFiles } from '../sim/local-server'
import { borrowedDir, lockSim } from '../sim/lock'
import { makeSignedPackage } from '../sim/package'
import { namePlaces } from '../sim/places'
import type { ReportInput } from '../sim/report/data'
import { writeReports } from '../sim/report/write'
import { EMULATOR_VERSION } from '../sim/sdk/pins'
import { resultLines } from '../sim/text'
import { exitCodeOf, type SignedPackage, type SimError, type SimResult } from '../sim/types'
import { findServerFiles } from './deploy'
import { connect, type HostDeps } from './sim-host'
import { realStartServer, type StartServer } from './move-server'

/** What a check touches outside the project, replaced in tests. */
export interface SimCheckDeps {
  adb: (env: Context['env']) => AdbProgram
  /** Torq's own emulator. `ready` refuses a machine that can't start one. */
  emulator: {
    ready: (env: Context['env']) => Promise<void>
    start: (options: Parameters<typeof startEmulator>[0]) => Promise<Emulator>
    adb: (emulator: Emulator) => AdbProgram
  }
  files: () => LocalServerFiles
  startServer: StartServer
  clock: Clock
  /** The screen recorder's file. */
  recorder: () => string
  /** Runs the command of `--then` with its output on standard error, and gives its exit code. */
  then: (command: string, options: { cwd: string; env: Record<string, string> }) => Promise<number>
}

export const realSimCheckDeps: SimCheckDeps = {
  adb: (env) => adbProgram(findAdb(env), env),
  emulator: {
    ready: (env) => emulatorReady(env),
    start: (options) => startEmulator(options),
    adb: ({ adb, env }) => adbProgram(adb, env),
  },
  files: () => {
    const { bunFile, migrationsDir, assetsDir } = findServerFiles()
    return { bunFile, migrationsDir, assetsDir }
  },
  startServer: realStartServer,
  clock: realClock,
  recorder: recorderFile,
  // Standard output holds the result only.
  then: (command, { cwd, env }) =>
    Bun.spawn(['sh', '-c', command], { cwd, env, stdin: 'ignore', stdout: 2, stderr: 2 }).exited,
}

export interface CheckOptions {
  host: string | undefined
  /** Minutes to wait for a host's sim that is taken. */
  wait: number | undefined
  buildDir: string | undefined
  serial: string | undefined
  out: string | undefined
  replaceApp: boolean
  noAssets: boolean
  keep: boolean
  also: ExtraName[]
  then: string | undefined
  video: boolean
}

function extrasOf(value: string | undefined): ExtraName[] {
  if (value === undefined) return []
  const names = value.split(',').map((name) => name.trim())
  const unknown = names.find((name) => !(EXTRAS as readonly string[]).includes(name))
  if (unknown !== undefined) throw new CliError(`--also does not know "${unknown}". It takes ${EXTRAS.join(', ')}`)
  return names as ExtraName[]
}

/** `torq sim check`. Returns the exit code that goes with the result; a tool error is 1. */
export async function runSimCheck(
  ctx: Context,
  parsed: ParsedCommand,
  deps: { build: SimBuildDeps; check: SimCheckDeps; host: HostDeps },
): Promise<number> {
  const { values } = parsed
  const json = values.json === true
  try {
    const options: CheckOptions = {
      host: stringOption(values.host),
      wait: intOption(values.wait, 'wait', 1, 24 * 60),
      buildDir: stringOption(values.build),
      serial: stringOption(values.serial),
      out: stringOption(values.out),
      replaceApp: values['replace-app'] === true,
      noAssets: values['no-assets'] === true,
      keep: values.keep === true,
      also: extrasOf(stringOption(values.also)),
      then: stringOption(values.then),
      video: values['no-video'] !== true,
    }
    refuseMix(ctx, options)
    const { result, out, kept } =
      options.host === undefined ? await check(ctx, options, deps) : await checkOnHost(ctx, options, options.host, deps)
    if (json) ctx.out(JSON.stringify(result))
    else {
      for (const line of resultLines(result)) ctx.out(line)
      // A host that could write no report sends none.
      if (existsSync(join(out, 'report.html'))) ctx.out(`  ${relative(ctx.cwd, out) || '.'}/report.html`)
    }
    if (kept !== null) ctx.err(kept)
    return result.exitCode
  } catch (error) {
    if (!json) throw error
    const message = error instanceof Error ? error.message : String(error)
    ctx.out(JSON.stringify({ v: 1, error: { message } } satisfies SimError))
    return 1
  }
}

/** What does not go together, said before anything is built. */
function refuseMix(ctx: Context, options: CheckOptions): void {
  if (options.host === undefined) {
    if (options.wait !== undefined) throw new CliError('--wait goes with --host')
    return
  }
  const also = (
    [
      ['--serial', options.serial !== undefined],
      ['--then', options.then !== undefined],
      ['--replace-app', options.replaceApp],
    ] as const
  ).find(([, given]) => given)
  if (also !== undefined) throw new CliError(`${also[0]} does not work with --host: the sim is the host's`)
  if (onRunner(ctx))
    throw new CliError('--host does not work in GitHub Actions. Run `torq sim check` on the runner itself')
}

/** GitHub's terms forbid remote desktops on and from its runners (docs/designs/simulators.md, "The emulator"). */
export const onRunner = (ctx: Context): boolean => ctx.env.GITHUB_ACTIONS === 'true'

/** What a check writes into its folder. */
const OLD_FILES = /^(result\.json|report\.html|summary\.md|crash\.txt|app\.log|emulator\.log|video(-\d+)?\.mp4|shots)$/

export async function readProject(ctx: Context, options: Pick<CheckOptions, 'noAssets'>) {
  const root = findAppRoot(ctx.cwd)
  const config = await readTorqConfig(root)
  const checkout = { root, config, ...detectFramework(root) }
  if (options.noAssets && checkout.framework !== 'nitro-ui')
    throw new CliError('--no-assets is for NitroUI apps. A React Native update always ships its assets')
  return checkout
}

/** The sim build in `buildDir`, or one that is made or reused. `sim` names the sim in an error. */
export async function simBuildFor(
  ctx: Context,
  checkout: Awaited<ReturnType<typeof readProject>>,
  buildDir: string | undefined,
  { abi, sim }: { abi: SimAbi; sim: string },
  deps: SimBuildDeps,
): Promise<{ given: SimBuild | null; build: SimBuild }> {
  const given = buildDir === undefined ? null : await givenBuild(resolve(ctx.cwd, buildDir))
  if (given !== null && given.info.abi !== abi)
    throw new CliError(
      `the sim build is for ${given.info.abi}, and ${sim} needs ${abi}. Make one with \`torq sim build --abi ${abi}\``,
    )
  const build = given ?? (await makeSimBuild(ctx, checkout, { abi }, deps, ctx.err)).build
  ctx.registerSecret?.(build.info.privateKey)
  return { given, build }
}

/** The sim build for `abi`, and the update signed with its key. */
export async function buildUpdate(
  ctx: Context,
  checkout: Awaited<ReturnType<typeof readProject>>,
  options: CheckOptions,
  target: { abi: SimAbi; sim: string },
  deps: SimBuildDeps,
) {
  // Progress goes to standard error, so standard output holds the result only.
  const git = (await headCommit(checkout.root)) ?? { commit: null, dirty: false }
  const { given, build } = await simBuildFor(ctx, checkout, options.buildDir, target, deps)

  ctx.err('Building the update')
  const input = { ...checkout, build: build.info, noAssets: options.noAssets }
  const update = await makeSignedPackage({ ...input, sourceMap: true }, deps)
  const broken = options.also.includes('safety-net')
    ? await makeSignedPackage({ ...input, prelude: SAFETY_NET_PRELUDE }, deps)
    : null
  return { git, given, build, update, broken }
}

/** Makes the folder of a check's evidence, and says how its result and report are written there. */
export async function resultFolder(ctx: Context, options: CheckOptions, root: string, now: number) {
  const id = checkId(new Date(now))
  const out = options.out === undefined ? join(root, '.torq', 'sim', 'runs', id) : resolve(ctx.cwd, options.out)
  await clearFolder(out)
  const save = (result: SimResult | SimError) =>
    writeFile(join(out, 'result.json'), `${JSON.stringify(result, null, 2)}\n`)
  /** A report shows a result and never changes one. */
  const report = (result: SimResult, evidence: Omit<ReportInput, 'result'>) =>
    writeReports(out, { result, ...evidence }, ctx.env).then(
      (files) => void result.files.push(...files),
      (error) => ctx.err(`No report: ${error instanceof Error ? error.message : String(error)}`),
    )
  // A check that is stopped leaves this, which marks the folder as a check's and allows nothing.
  await save({ v: 1, error: { message: 'the check did not finish' } })
  return { id, out, save, report }
}

/** The result when the checkout's native code is not the given build's, or null when it is. No sim is used. */
export async function storeBuildResult(
  built: Awaited<ReturnType<typeof buildUpdate>>,
  folder: Awaited<ReturnType<typeof resultFolder>>,
  now: number,
): Promise<SimResult | null> {
  const { git, given, build, update } = built
  if (update.frameworkId === build.info.frameworkId) return null
  if (given === null) throw new CliError('the native code changed while the check was being prepared. Run it again')
  const result = needsStoreBuild({ id: folder.id, build, update, git, now })
  result.files.push('result.json')
  await folder.report(result, { videos: [], crash: null, log: [] })
  return result
}

async function check(
  ctx: Context,
  options: CheckOptions,
  deps: { build: SimBuildDeps; check: SimCheckDeps },
): Promise<{ result: SimResult; out: string; kept: string | null }> {
  const log = ctx.err
  const { clock } = deps.check
  const checkout = await readProject(ctx, options)
  const { root } = checkout

  // Before the builds, which take minutes. The folder is emptied later.
  if (options.out !== undefined) await oldFiles(resolve(ctx.cwd, options.out))

  if (options.keep && ctx.env.GITHUB_ACTIONS === 'true')
    throw new CliError('--keep does not work in GitHub Actions, where the machine ends with the job. Use --then')

  // A sim that is there is only looked at here, to know which build it takes. Torq's own starts after the builds.
  const found = options.serial === undefined ? null : await findSim(deps.check.adb(ctx.env).run, options.serial)
  if (found === null) {
    if (options.replaceApp) throw new CliError('--replace-app goes with --serial')
    await deps.check.emulator.ready(ctx.env)
  }
  const onPhone =
    found?.facts.emulator === false ? options.also.find((name) => EMULATOR_ONLY.includes(name)) : undefined
  if (onPhone !== undefined)
    throw new CliError(`--also ${onPhone} changes settings of the whole device, so it runs on emulators only`)
  const abi: SimAbi = found?.facts.abi ?? 'x86_64'
  const target = { abi, sim: options.serial ?? "Torq's emulator" }
  const built = await buildUpdate(ctx, checkout, options, target, deps.build)
  const { git, given, build, update, broken } = built
  const folder = await resultFolder(ctx, options, root, clock.now())
  const { id, out, save, report } = folder

  let result: SimResult
  /** What to say about a sim that stays. */
  let kept: string | null = null
  const needsBuild = await storeBuildResult(built, folder, clock.now())
  if (needsBuild !== null) result = needsBuild
  else {
    const { files, startServer, emulator } = deps.check
    const unlock = found === null ? null : await lockSim(borrowedDir(ctx.env), found.adb.serial)
    let own: Emulator | null = null
    try {
      own = found === null ? await emulator.start({ env: ctx.env, keep: options.keep, checkId: id, log }) : null
      const started = own
      const program = own === null ? deps.check.adb(ctx.env) : emulator.adb(own)
      const adb = found?.adb ?? new Adb((own as Emulator).serial, program.run)
      const facts = found?.facts ?? (await adb.facts())
      result = await runCheck(
        {
          id,
          borrowedDir: borrowedDir(ctx.env),
          out,
          build,
          update,
          git,
          nativeCode: given === null ? 'unknown' : 'same',
          adb,
          sim: {
            kind: facts.emulator ? 'emulator' : 'phone',
            api: facts.api,
            abi: facts.abi,
            image: own?.image ?? null,
            emulator: own === null ? null : EMULATOR_VERSION,
          },
          bootMs: own === null ? null : own.bootSeconds * 1000,
          borrowed: own === null,
          keep: options.keep,
          replaceApp: options.replaceApp,
          also: options.also,
          broken,
        },
        {
          ...{ files: files(), startServer, clock, log },
          evidence: {
            program,
            recorder: options.video ? deps.check.recorder() : null,
            secrets: [build.info.privateKey],
          },
          finish: async (result, { videos, crash, log: appLog }: Collected) => {
            namePlaces(result, update, root)
            // What the emulator printed is the only trace of why it ended. Its folder goes when it is stopped.
            if (started !== null && result.reason === 'sim_died')
              await copyFile(started.logFile, join(out, 'emulator.log')).then(
                () => result.files.push('emulator.log'),
                () => undefined,
              )
            // The app as built came from this checkout's older code, so a later fix must not be tried on it.
            if (
              given === null &&
              result.result === 'broken_before_update' &&
              build.info.codeSha256 !== update.codeSha256
            ) {
              await rm(build.dir, { recursive: true, force: true })
              result.explanation +=
                ' The sim build held older code of this checkout, so the next check makes a new one.'
            }
            result.files.push('result.json')
            if (options.then !== undefined && result.result === 'healthy') {
              const [command] = maskAll([options.then], [build.info.privateKey])
              result.then = { command: command as string, exitCode: null }
              result.exitCode = exitCodeOf(result.result, result.extras, result.then)
              await save(result)
              log(`Running ${options.then}`)
              const exitCode = await deps.check.then(options.then, {
                cwd: ctx.cwd,
                env: {
                  // The `adb` of Torq's own emulator, which may be the only one on this machine. A person's own Android
                  // SDK stays, since Gradle needs parts that the emulator's lacks.
                  ...started?.env,
                  ...childEnv(ctx.env),
                  ...(started === null
                    ? {}
                    : { PATH: [dirname(started.adb), ctx.env.PATH].filter(Boolean).join(delimiter) }),
                  ANDROID_SERIAL: adb.serial,
                  TORQ_SIM_RESULT: join(out, 'result.json'),
                },
              })
              result.then.exitCode = exitCode
              result.exitCode = exitCodeOf(result.result, result.extras, result.then)
              result.finishedAt = new Date(clock.now()).toISOString()
            }
            await save(result)
            await report(result, { videos, crash, log: appLog })
          },
        },
      )
      if (own !== null && options.keep && result.reason !== 'sim_died') {
        await own.keep()
        kept = `The emulator ${own.serial} keeps running, with the app on it. \`torq sim stop local\` ends it`
      }
    } finally {
      if (own !== null && kept === null) await own.stop()
      await unlock?.()
    }
    if (found !== null && options.keep) kept = `The app stays on ${found.adb.serial}`
  }
  await save(result)
  return { result, out, kept }
}

/**
 * The files of an earlier check in the folder of the evidence. Files with the same names that no check wrote are a
 * person's own, so such a folder is refused, and so is a file. Changes nothing.
 */
async function oldFiles(out: string): Promise<string[]> {
  const names = await readdir(out).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [] as string[]
    if (error.code === 'ENOTDIR') throw new CliError(`--out: ${out} is a file. Name an empty or a new folder`)
    throw error
  })
  const old = names.filter((name) => OLD_FILES.test(name))
  if (old.length === 0) return old
  const before = await readFile(join(out, 'result.json'), 'utf8')
    .then((text) => JSON.parse(text) as Partial<SimResult & SimError>)
    .catch(() => null)
  if (before?.v !== 1 || (typeof before.id !== 'string' && before.error === undefined))
    throw new CliError(`--out: ${out} holds ${old.join(', ')}, which no check wrote. Name an empty or a new folder`)
  return old
}

/** Makes the folder of the evidence, and empties one that a check used before, so it does not show that check's. */
async function clearFolder(out: string): Promise<void> {
  const old = await oldFiles(out)
  await mkdir(out, { recursive: true })
  for (const name of old) await rm(join(out, name), { recursive: true, force: true })
}

async function givenBuild(dir: string): Promise<SimBuild> {
  const found = await readSimBuild(dir)
  if (found === null) throw new CliError(`--build: ${dir} does not exist. \`torq sim build --out <dir>\` makes one`)
  if ('broken' in found) throw new CliError(`--build: ${dir} is not a usable sim build: ${found.broken}`)
  return found
}

async function findSim(
  run: AdbRunner,
  serial: string,
): Promise<{ adb: Adb; facts: { api: number; abi: SimAbi; emulator: boolean } }> {
  const devices = await listDevices(run)
  const device = devices.find((entry) => entry.serial === serial)
  if (device === undefined)
    throw new CliError(
      `adb knows no device "${serial}"${devices.length === 0 ? '' : `. It lists ${devices.map((entry) => entry.serial).join(', ')}`}`,
    )
  if (device.state === 'unauthorized')
    throw new CliError(`${serial} does not trust this machine yet. Unlock it and allow USB debugging`)
  if (device.state !== 'device') throw new CliError(`${serial} is not ready: adb says "${device.state}"`)
  const adb = new Adb(serial, run)
  const facts = await adb.facts()
  if (!(SIM_ABIS as readonly string[]).includes(facts.abi))
    throw new CliError(`${serial} has the processor ${facts.abi}. A sim build is for ${SIM_ABIS.join(' or ')}`)
  return { adb, facts: { ...facts, abi: facts.abi as SimAbi } }
}

/** A name that sorts by time: `20261222-043801-9f2c`. */
function checkId(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  return `${stamp}-${randomBytes(2).toString('hex')}`
}

// ---- On a sim host ------------------------------------------------------------------------------------------------

/** How often a taken sim is asked for again. */
const WAIT_MS = 10_000
/** How often ending a session is tried after Ctrl+C, which may have ended the tunnel too. */
const END_TRIES = 3

type Built = Omit<Awaited<ReturnType<typeof buildUpdate>>, 'update'> & {
  /** Null for a session without a check. */
  update: SignedPackage | null
}
type Upload = Blob | Uint8Array<ArrayBuffer>

async function checkOnHost(
  ctx: Context,
  options: CheckOptions,
  name: string,
  deps: { build: SimBuildDeps; check: SimCheckDeps; host: HostDeps },
): Promise<{ result: SimResult; out: string; kept: string | null }> {
  const { clock } = deps.check
  const checkout = await readProject(ctx, options)
  const host = await findHost(checkout.root, name)
  // Before the builds, which take minutes. The folder is emptied later.
  if (options.out !== undefined) await oldFiles(resolve(ctx.cwd, options.out))
  // Before the builds, which take minutes: a host that can't be reached or speaks another protocol stops here.
  const connection = await connect(ctx, host, deps.host)
  try {
    const built = await buildUpdate(ctx, checkout, options, { abi: 'x86_64', sim: "a host's sim" }, deps.build)
    const folder = await resultFolder(ctx, options, checkout.root, clock.now())
    const needsBuild = await storeBuildResult(built, folder, clock.now())
    if (needsBuild !== null) {
      await folder.save(needsBuild)
      return { result: needsBuild, out: folder.out, kept: null }
    }
    const { order, files } = await startOrder(checkout, options, built, ctx.env)
    let watchUrl: string | null = null
    const session = await runOnHost(
      ctx,
      {
        ...{ name, connection, order, files, wait: options.wait },
        async began({ id }) {
          watchUrl = await watchLink(ctx, host, connection, id)
        },
      },
      deps.host,
    )
    if (session.result === null) throw new CliError(noResult(name, session))
    // Under the name this checkout knows the host by, which the other commands take.
    const result = sessionResult({ ...session, host: name })
    if (result.session !== null) result.session.watchUrl = watchUrl
    namePlaces(result, built.update, checkout.root)
    const said = result.update
    const sent = order.update as PackageOrder
    if ((['codeSha256', 'assetsSha256', 'frameworkId'] as const).some((key) => said[key] !== sent[key]))
      throw new CliError(`${name} gave a result for another update than the one it was sent, so it is not saved`)
    const away = { sleep: deps.host.clock.sleep, now: deps.host.clock.now, ensure: connection.ensure }
    const downloaded: EvidenceFile[] = []
    await downloadEvidence(
      connection.client,
      session.id,
      folder.out,
      // The result is the session's, written last: until then the folder's says that the check did not finish.
      (file) => {
        const local = checkFileName(file)
        return local === null || local === 'result.json' || isReport(local) ? null : local
      },
      ctx.err,
      (run) => whileAway(run, away),
      downloaded,
    ).catch((error: unknown) => {
      // The result is here, so a host that went away costs only files.
      const why = error instanceof Error ? error.message : String(error)
      ctx.err(`${why}. \`torq sim files ${name}/${session.id}\` gets the rest`)
    })
    await folder.report(result, await hostEvidence(result, folder.out, folder.out, downloaded))
    await folder.save(result)
    const kept = options.keep ? await keepSession(ctx, checkout.root, name, host, session, deps.host) : null
    return { result, out: folder.out, kept }
  } finally {
    connection.close()
  }
}

/** Tells the link others can watch with. A check goes on without one. */
async function watchLink(
  ctx: Context,
  host: SimHost,
  { client }: Awaited<ReturnType<typeof connect>>,
  id: string,
): Promise<string | null> {
  if (host.ssh !== undefined) {
    ctx.err(
      'Others can watch only on a host saved with its address: `torq sim-host add web https://…`. A host gets one with `torq sim-host init --domain <name>` or `--origin <url>`',
    )
    return null
  }
  try {
    const url = await client.link(id, { kind: 'w', for: null })
    ctx.err(`Watch it: ${url}`)
    return url
  } catch (error) {
    ctx.err(`No link to watch: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

export interface HostRun {
  name: string
  connection: Awaited<ReturnType<typeof connect>>
  order: StartOrder
  files: Map<string, Upload>
  /** Minutes to wait for a sim that is taken. */
  wait: number | undefined
  /** Called once the session exists. When it fails, the session is ended. */
  began: (session: Session) => Promise<void>
}

/** Uploads what the host lacks, starts the session and watches it. Ctrl+C before it is ready or has a result ends it. */
export async function runOnHost(ctx: Context, input: HostRun, deps: HostDeps): Promise<Session> {
  const { name, connection, order, files, wait } = input
  const { client } = connection
  const stop = new AbortController()
  const off = deps.onInterrupt(() => stop.abort())
  const { signal } = stop
  let id: string | null = null
  try {
    for (const [sha256, body] of files) {
      signal.throwIfAborted()
      if (await client.hasFile(sha256)) continue
      const size = body instanceof Blob ? body.size : body.byteLength
      ctx.err(`Uploading ${(size / 1024 / 1024).toFixed(1)} MB to ${name}`)
      await upload(client, sha256, body, { wait, signal }, deps)
    }
    signal.throwIfAborted()
    // Not cancelled half way: the answer says which session to end.
    const started = await startWhenFree(ctx, connection, order, { name, wait, signal }, deps)
    id = started.session.id
    signal.throwIfAborted()
    if (started.replaced !== null)
      ctx.err(`Your session ${name}/${started.replaced} made room. It has ended, and its evidence stays`)
    ctx.err(`Sim ${name}/${id}`)
    try {
      await input.began(started.session)
    } catch (error) {
      if (!signal.aborted) await endSession(connection, id, deps)
      throw error
    }
    return await follow(client, id, {
      onMark: (mark) => ctx.err(mark.text),
      sleep: deps.clock.sleep,
      now: deps.clock.now,
      ensure: connection.ensure,
      signal,
    })
  } catch (error) {
    if (!signal.aborted) throw error
    if (id === null) throw new CliError('stopped')
    throw new CliError(
      (await endSession(connection, id, deps))
        ? `stopped, and ended ${name}/${id}`
        : `stopped. ${name}/${id} could not be ended: \`torq sim stop ${name}/${id}\``,
    )
  } finally {
    off()
  }
}

/** Sends one file. With `--wait`, a host that has too many of this token's on the way is asked again, as for a start. */
async function upload(
  client: HostClient,
  sha256: string,
  body: Upload,
  { wait, signal }: { wait: number | undefined; signal: AbortSignal },
  deps: HostDeps,
): Promise<void> {
  const until = deps.clock.now() + (wait ?? 0) * 60_000
  for (;;) {
    try {
      return await client.putFile(sha256, body, signal)
    } catch (error) {
      const passes = error instanceof HostError && error.code === 'too_many'
      if (!passes || deps.clock.now() + WAIT_MS > until) throw error
      await Promise.race([deps.clock.sleep(WAIT_MS), aborted(signal)])
      signal.throwIfAborted()
    }
  }
}

async function endSession(
  connection: Awaited<ReturnType<typeof connect>>,
  id: string,
  deps: HostDeps,
): Promise<boolean> {
  for (let attempt = 0; attempt < END_TRIES; attempt++) {
    try {
      await connection.ensure()
      await connection.client.end(id)
      return true
    } catch {
      await deps.clock.sleep(500)
    }
  }
  return false
}

export const at = (moment: string): string => {
  const date = new Date(moment)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

async function startWhenFree(
  ctx: Context,
  { client, ensure }: Awaited<ReturnType<typeof connect>>,
  order: StartOrder,
  options: { name: string; wait: number | undefined; signal: AbortSignal },
  deps: HostDeps,
): Promise<Started> {
  const { name, wait, signal } = options
  const until = deps.clock.now() + (wait ?? 0) * 60_000
  /** An order's answer was lost: the session may be there. */
  let lost = false
  /** Said with a taken sim, when the list would show who has it. */
  let hint = ''
  for (const told = new Set<string>(); ;) {
    try {
      const releaseId = order.update?.releaseId
      // An order without an update has nothing to be known by. Sent again, it takes the place of its own session.
      if (lost && releaseId !== undefined) {
        const session = (await client.sessions()).find((one) => one.update?.releaseId === releaseId)
        // The id goes into addresses and onto this machine's disk.
        if (session !== undefined && SESSION_ID.test(session.id)) return { session, replaced: null }
      }
      return await client.start(order)
    } catch (error) {
      const refusal = error instanceof HostError ? error : null
      if (refusal?.code === 'no_sim')
        throw new CliError(`${refusal.message}. \`torq sim doctor --host ${name}\` says more`)
      // A limit on requests or on starts passes too, so --wait waits it out as it does a taken sim.
      if (refusal?.code === 'busy' || (refusal?.code === 'too_many' && wait !== undefined)) {
        const why =
          refusal.code === 'too_many'
            ? refusal.message.replace(/\.$/, '')
            : `${name} is busy: another session has the sim${
                refusal.freeAt === null ? '' : ` until ${at(refusal.freeAt)} at the latest`
              }`
        // An agent's token lists its own sessions only, so the list would not show the one that has the sim.
        const person =
          refusal.code === 'busy' &&
          !told.has(refusal.code) &&
          (await client.host().catch(() => null))?.tokenKind === 'person'
        if (person) hint = '. `torq sim list` shows the session'
        const shows = refusal.code === 'busy' ? hint : ''
        if (wait === undefined) throw new CliError(`${why}. Try again then, or pass --wait <minutes>${shows}`)
        if (deps.clock.now() + WAIT_MS > until) throw new CliError(`${why}. Waited ${wait} min${shows}`)
        if (!told.has(refusal.code)) ctx.err(`${why}. Waiting${shows}`)
        told.add(refusal.code)
      } else {
        // While it waits, a host that is away for a moment is one more round.
        if (!mayPass(error) || deps.clock.now() + WAIT_MS > until) throw error
        lost = true
        await ensure().catch(() => undefined)
      }
      await Promise.race([deps.clock.sleep(WAIT_MS), aborted(signal)])
      signal.throwIfAborted()
    }
  }
}

export const noResult = (name: string, session: Session): string =>
  session.endedBy === 'failed'
    ? `${session.message ?? `${name}/${session.id} failed`}\n\`torq sim files ${name}/${session.id}\` downloads its log`
    : `${name}/${session.id} ended (${session.endedBy ?? 'no reason given'}) before the ${session.kind === 'open' ? 'app was open' : 'check had a result'}`

async function keepSession(
  ctx: Context,
  root: string,
  name: string,
  host: SimHost,
  session: Session,
  deps: HostDeps,
): Promise<string | null> {
  if (session.state !== 'open') return null
  const ref = `${name}/${session.id}`
  if (host.ssh !== undefined)
    await keepTunnel({ root, host: name, target: host.ssh, session: session.id, env: ctx.env }, deps.tunnel).catch(
      (error: unknown) => ctx.err(error instanceof Error ? error.message : String(error)),
    )
  const until = session.endsAt === null ? '' : ` until ${at(session.endsAt)} at the latest`
  return `The sim stays open as ${ref}${until}. \`torq sim open ${ref}\` shows it, and \`torq sim stop ${ref}\` ends it`
}

/** The name and the framework a session is shown with. */
async function appLabel(
  root: string,
  framework: Framework,
  applicationId: string,
): Promise<{ name: string; framework: string }> {
  const json = async (file: string) =>
    readFile(file, 'utf8')
      .then((text) => JSON.parse(text) as Record<string, any>)
      .catch(() => null)
  const app = await json(join(root, 'app.json'))
  const name = [app?.expo?.name, app?.displayName, app?.name].find((one) => typeof one === 'string' && one !== '')
  const library = framework === 'nitro-ui' ? 'nitro-ui' : 'react-native'
  let version: unknown
  try {
    version = (await json(Bun.resolveSync(`${library}/package.json`, root)))?.version
  } catch {
    // Not installed where it can be found: the name alone is enough.
  }
  const label = framework === 'nitro-ui' ? 'NitroUI' : 'React Native'
  const short = typeof version === 'string' ? /^\d+\.\d+/.exec(version)?.[0] : undefined
  return {
    name: ((name as string | undefined) ?? applicationId).slice(0, 100),
    framework: short === undefined ? label : `${label} ${short}`,
  }
}

async function commitSubject(root: string, env: Context['env']): Promise<string | null> {
  try {
    const child = Bun.spawn(['git', 'log', '-1', '--format=%s'], {
      cwd: root,
      env: childEnv(env),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
      timeout: 10_000,
    })
    const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    return code === 0 ? text.trim().slice(0, 200) || null : null
  } catch {
    return null
  }
}

/** The package with hashes in place of its files, which are added to `files`. */
function packageOrder(item: SignedPackage, files: Map<string, Upload>): PackageOrder {
  const { releaseId, manifest, signature, frameworkId, codeSha256, assetsSha256, assets } = item
  files.set(item.bundleSha256, item.bytecode)
  const shipped = new Map(assets?.shipped.map((file) => [file.sha256, file]))
  const listed = assets?.list.files.map(({ key, sha256, size, from }) => {
    const file = from === 'update' ? shipped.get(sha256) : undefined
    // A file on disk is read as it is sent. One that only the build holds is in the APK.
    if (file !== undefined) files.set(sha256, file.bytes ?? Bun.file(file.path as string))
    return { path: key, sha256, size, from }
  })
  return {
    ...{ releaseId, manifest, signature, bundle: item.bundleSha256, assets: listed ?? null },
    ...{ frameworkId, codeSha256, assetsSha256 },
  }
}

/** The start order and the files it names. The sim build's private key stays here. */
export async function startOrder(
  checkout: Awaited<ReturnType<typeof readProject>>,
  options: Pick<CheckOptions, 'also' | 'video' | 'keep'>,
  { git, given, build, update, broken }: Built,
  env: Context['env'],
): Promise<{ order: StartOrder; files: Map<string, Upload> }> {
  const { privateKey: _, ...info } = build.info
  const apk = Bun.file(build.apk)
  if (apk.size > HOST_LIMITS.apkBytes) throw new CliError('the sim build is over 500 MB, which a host does not take')
  const files = new Map<string, Upload>([[info.apkSha256, apk]])
  const order: StartOrder = {
    v: 1,
    app: await appLabel(checkout.root, info.framework, info.applicationId),
    build: {
      ...{ v: 1, appId: info.appId, applicationId: info.applicationId, framework: info.framework },
      ...{ frameworkId: info.frameworkId, abi: info.abi, apkSha256: info.apkSha256, apk: info.apkSha256 },
      ...{ commit: info.commit, dirty: info.dirty, codeSha256: info.codeSha256, publicKey: info.publicKey },
      ...{ versionName: info.versionName, versionCode: info.versionCode },
      ...{ madeAt: info.madeAt, torqVersion: info.torqVersion },
    },
    update: update === null ? null : packageOrder(update, files),
    broken: broken === null ? null : packageOrder(broken, files),
    git: { commit: git.commit, dirty: git.dirty, subject: await commitSubject(checkout.root, env) },
    nativeCode: given === null ? 'unknown' : 'same',
    also: [...new Set(options.also)],
    video: options.video,
    keep: options.keep,
  }
  for (const item of [order.update, order.broken]) {
    if (item === null) continue
    const bytes = sentAssets(item).reduce(
      (sum, { size }) => sum + size,
      (files.get(item.bundle) as Uint8Array).byteLength,
    )
    if (bytes > HOST_LIMITS.packageBytes)
      throw new CliError('the update and its assets are over 100 MB, which a host does not take')
  }
  // The gate reads the order with this parser. One it would refuse is found before anything is uploaded.
  try {
    parseStartOrder(order)
  } catch (error) {
    throw new CliError(`a host can not take this: ${error instanceof Error ? error.message : error}`)
  }
  return { order, files }
}
