// `torq sim check` (docs/designs/simulators.md, "How a check works"): makes the update and the sim build, runs the steps
// on the sim, and writes the result. All heavy work ends before the sim is touched.
import { randomBytes } from 'node:crypto'
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { stringOption, type ParsedCommand } from '../args'
import { detectFramework, findAppRoot, readTorqConfig } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { headCommit } from '../git'
import { Adb, findAdb, listDevices, spawnAdb, type AdbRunner } from '../sim/adb'
import { makeSimBuild, readSimBuild, SIM_ABIS, type SimAbi, type SimBuild, type SimBuildDeps } from '../sim/build'
import { needsStoreBuild, realClock, runCheck, type Clock } from '../sim/check'
import { emulatorReady, startEmulator, type Emulator } from '../sim/emulator'
import type { LocalServerFiles } from '../sim/local-server'
import { borrowedDir, lockSim } from '../sim/lock'
import { makeSignedPackage } from '../sim/package'
import { EMULATOR_VERSION } from '../sim/sdk/pins'
import { resultLines } from '../sim/text'
import type { SimError, SimResult } from '../sim/types'
import { findServerFiles } from './deploy'
import { realStartServer, type StartServer } from './move-server'

/** What a check touches outside the project, replaced in tests. */
export interface SimCheckDeps {
  adb: (env: Context['env']) => AdbRunner
  /** Torq's own emulator. `ready` refuses a machine that can't start one. */
  emulator: {
    ready: (env: Context['env']) => Promise<void>
    start: (options: Parameters<typeof startEmulator>[0]) => Promise<Emulator>
    adb: (emulator: Emulator) => AdbRunner
  }
  files: () => LocalServerFiles
  startServer: StartServer
  clock: Clock
}

export const realSimCheckDeps: SimCheckDeps = {
  adb: (env) => spawnAdb(findAdb(env), env),
  emulator: {
    ready: (env) => emulatorReady(env),
    start: (options) => startEmulator(options),
    adb: ({ adb, env }) => spawnAdb(adb, env),
  },
  files: () => {
    const { bunFile, migrationsDir, assetsDir } = findServerFiles()
    return { bunFile, migrationsDir, assetsDir }
  },
  startServer: realStartServer,
  clock: realClock,
}

interface CheckOptions {
  buildDir: string | undefined
  serial: string | undefined
  out: string | undefined
  replaceApp: boolean
  noAssets: boolean
  keep: boolean
}

/** `torq sim check`. Returns the exit code that goes with the result; a tool error is 1. */
export async function runSimCheck(
  ctx: Context,
  parsed: ParsedCommand,
  deps: { build: SimBuildDeps; check: SimCheckDeps },
): Promise<number> {
  const { values } = parsed
  const json = values.json === true
  try {
    const { result, out, kept } = await check(
      ctx,
      {
        buildDir: stringOption(values.build),
        serial: stringOption(values.serial),
        out: stringOption(values.out),
        replaceApp: values['replace-app'] === true,
        noAssets: values['no-assets'] === true,
        keep: values.keep === true,
      },
      deps,
    )
    if (json) ctx.out(JSON.stringify(result))
    else {
      for (const line of resultLines(result)) ctx.out(line)
      ctx.out(`  ${relative(ctx.cwd, out) || '.'}/result.json`)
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

/** What a check writes into its folder. */
const OLD_FILES = /^(result\.json|emulator\.log|shots)$/

async function check(
  ctx: Context,
  options: CheckOptions,
  deps: { build: SimBuildDeps; check: SimCheckDeps },
): Promise<{ result: SimResult; out: string; kept: string | null }> {
  // Progress goes to standard error, so standard output holds the result only.
  const log = ctx.err
  const { clock } = deps.check
  const root = findAppRoot(ctx.cwd)
  const config = await readTorqConfig(root)
  const checkout = { root, config, ...detectFramework(root) }
  if (options.noAssets && checkout.framework !== 'nitro-ui')
    throw new CliError('--no-assets is for NitroUI apps. A React Native update always ships its assets')

  if (options.keep && ctx.env.GITHUB_ACTIONS === 'true')
    throw new CliError('--keep does not work in GitHub Actions, where the machine ends with the job. Use --then')

  // A sim that is there is only looked at here, to know which build it takes. Torq's own starts after the builds.
  const found = options.serial === undefined ? null : await findSim(deps.check.adb(ctx.env), options.serial)
  if (found === null) {
    if (options.replaceApp) throw new CliError('--replace-app goes with --serial')
    await deps.check.emulator.ready(ctx.env)
  }
  const abi: SimAbi = found?.facts.abi ?? 'x86_64'
  const git = (await headCommit(root)) ?? { commit: null, dirty: false }
  const given = options.buildDir === undefined ? null : await givenBuild(resolve(ctx.cwd, options.buildDir))
  if (given !== null && given.info.abi !== abi)
    throw new CliError(
      `the sim build is for ${given.info.abi}, and ${options.serial ?? "Torq's emulator"} needs ${abi}. Make one with \`torq sim build --abi ${abi}\``,
    )
  const build = given ?? (await makeSimBuild(ctx, checkout, { abi }, deps.build, log)).build
  ctx.registerSecret?.(build.info.privateKey)

  log('Building the update')
  const update = await makeSignedPackage({ ...checkout, build: build.info, noAssets: options.noAssets }, deps.build)

  const id = checkId(new Date(clock.now()))
  const out = options.out === undefined ? join(root, '.torq', 'sim', 'runs', id) : resolve(ctx.cwd, options.out)
  await clearFolder(out)
  const save = (result: SimResult | SimError) =>
    writeFile(join(out, 'result.json'), `${JSON.stringify(result, null, 2)}\n`)
  // A check that is stopped leaves this, which marks the folder as a check's and allows nothing.
  await save({ v: 1, error: { message: 'the check did not finish' } })

  let result: SimResult
  /** What to say about a sim that stays. */
  let kept: string | null = null
  if (update.frameworkId !== build.info.frameworkId) {
    if (given === null) throw new CliError('the native code changed while the check was being prepared. Run it again')
    result = needsStoreBuild({ id, build, update, git, now: clock.now() })
  } else {
    const { files, startServer, emulator } = deps.check
    const unlock = found === null ? null : await lockSim(borrowedDir(ctx.env), found.adb.serial)
    let own: Emulator | null = null
    try {
      own = found === null ? await emulator.start({ env: ctx.env, keep: options.keep, checkId: id, log }) : null
      const adb = found?.adb ?? new Adb((own as Emulator).serial, emulator.adb(own as Emulator))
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
        },
        { files: files(), startServer, clock, log },
      )
      // The app as built came from this checkout's older code, so a later fix must not be tried on it.
      if (given === null && result.result === 'broken_before_update' && build.info.codeSha256 !== update.codeSha256) {
        await rm(build.dir, { recursive: true, force: true })
        result.explanation += ' The sim build held older code of this checkout, so the next check makes a new one.'
      }
      if (own !== null) {
        if (result.reason === 'sim_died') {
          // What the emulator printed is the only trace of why. Its folder goes when it is stopped.
          await copyFile(own.logFile, join(out, 'emulator.log')).then(
            () => result.files.push('emulator.log'),
            () => undefined,
          )
        }
        if (options.keep && result.reason !== 'sim_died') {
          await own.keep()
          kept = `The emulator ${own.serial} keeps running, with the app on it. \`torq sim stop local\` ends it`
        }
      }
    } finally {
      if (own !== null && kept === null) await own.stop()
      await unlock?.()
    }
    if (found !== null && options.keep) kept = `The app stays on ${found.adb.serial}`
  }
  result.files.push('result.json')
  await save(result)
  return { result, out, kept }
}

/**
 * Makes the folder of the evidence, and empties one that a check used before, so it does not show that check's. Files
 * with the same names that no check wrote are a person's own.
 */
async function clearFolder(out: string): Promise<void> {
  await mkdir(out, { recursive: true })
  const old = (await readdir(out)).filter((name) => OLD_FILES.test(name))
  if (old.length === 0) return
  const before = await readFile(join(out, 'result.json'), 'utf8')
    .then((text) => JSON.parse(text) as Partial<SimResult & SimError>)
    .catch(() => null)
  if (before?.v !== 1 || (typeof before.id !== 'string' && before.error === undefined))
    throw new CliError(`--out: ${out} holds ${old.join(', ')}, which no check wrote. Name an empty or a new folder`)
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
