// The steps of a check (docs/designs/simulators.md, "The steps of a check"), over one sim and a local server. The rules
// are in `decide.ts`; this file opens and closes the app, watches, and does what they answer.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readArtifact } from '../artifact/read'
import type { StartServer } from '../commands/move-server'
import { CliError } from '../errors'
import { maskAll } from '../ship/redact'
import { Adb, crashSummary, InstallFailed, SimGone, type AdbProgram, type ExitRecord } from './adb'
import { SIM_SERVER, type CheckedBuild, type SimBuild } from './build'
import {
  BASELINE_MS,
  baselineStep,
  brokenBefore,
  FIRST_CONTACT_MS,
  loopStep,
  MAX_LAUNCHES,
  quietLimit,
  settle,
  splitReason,
  type Attempt,
  type Deciding,
  type Verdict,
} from './decide'
import { Evidence, type Collected } from './evidence'
import { runExtras, type ExtraName } from './extras'
import { startLocalServer, type LocalServer, type LocalServerFiles } from './local-server'
import { askedSince, decidingEvent, downloaded, embeddedJsError, firstLaunchAt, lastActivityAt } from './observe'
import { uploadPackage } from './package'
import { PLACES_STEP } from './places'
import { SimSettings, undoKilledCheck } from './settings'
import { explain } from './text'
import { exitCodeOf, type SignedPackage, type SimExtra, type SimResult } from './types'

export interface Clock {
  now(): number
  sleep(ms: number): Promise<void>
}

export const realClock: Clock = { now: Date.now, sleep: (ms) => Bun.sleep(ms) }

export interface CheckInput {
  id: string
  /** Where the settings of a sim that is not Torq's are kept while the check changes them. */
  borrowedDir: string
  /** The folder for the evidence. */
  out: string
  /** A host's slot has the build without its key. */
  build: SimBuild | CheckedBuild
  update: SignedPackage
  /** The checkout the update was built from. */
  git: { commit: string | null; dirty: boolean }
  nativeCode: SimResult['nativeCode']
  adb: Adb
  sim: NonNullable<SimResult['sim']>
  bootMs: number | null
  /**
   * True when Torq did not start this sim: the app on it may be the person's own, and the check puts everything back
   * when it ends.
   */
  borrowed: boolean
  /** The app stays on the sim, with the update it took. */
  keep: boolean
  /** Install over a copy of the app that is not a sim build, which deletes its data. */
  replaceApp: boolean
  /** What to try after a healthy result, and the package `safety-net` needs. */
  also: readonly ExtraName[]
  broken: SignedPackage | null
}

export interface CheckDeps {
  files: LocalServerFiles
  startServer: StartServer
  clock: Clock
  /** Progress, for standard error. */
  log: (line: string) => void
  /**
   * The `adb` that records and follows the log, and the recorder's file. Without it only screenshots are taken.
   * `onLine` sees each line of the log as it is written, masked.
   */
  evidence?: { program: AdbProgram; recorder: string | null; secrets: string[]; onLine?: (line: string) => void }
  /** Each step as it happens. A sim host sends them on as they come, and the screenshots too. */
  onStep?: (step: SimResult['steps'][number]) => void
  onShot?: (name: string, png: Uint8Array) => void
  /**
   * With `keep`, takes each local server instead of it being stopped, so the app can go on asking it. The last one is
   * the one the sim reaches. The caller stops them.
   */
  keepServer?: (server: LocalServer) => void
  /**
   * Called with the result before the sim is put back: it writes the files, and runs `--then`, which needs the app on
   * the sim. It may change the result.
   */
  finish?: (result: SimResult, collected: Collected) => Promise<void>
}

const POLL_MS = 500
/** A closed app is not open again at once: Android ends its process first. */
const CLOSE_MS = 500
const UNLOCK_MS = 3_000
/** After going back, the app's old code needs a moment to draw. */
const DRAW_MS = 2_000

/** What one run of steps 2 to 4 found. */
interface Outcome extends Attempt {
  detail: string | null
  firstContactMs: number | null
  downloadMs: number | null
  healthyMs: number | null
}

export async function runCheck(input: CheckInput, deps: CheckDeps): Promise<SimResult> {
  const { adb, build, update, out } = input
  const { clock } = deps
  const began = clock.now()
  const steps: SimResult['steps'] = []
  const files: string[] = []
  const step = (what: string, detail: string | null = null): void => {
    const taken = { at: clock.now() - began, what, detail }
    steps.push(taken)
    deps.onStep?.(taken)
    deps.log(detail === null ? what : `${what}: ${detail}`)
  }
  await mkdir(join(out, 'shots'), { recursive: true })
  /** A screenshot explains a result and never changes one. */
  const shot = async (name: string): Promise<void> => {
    try {
      const png = await adb.screencap()
      await writeFile(join(out, 'shots', `${name}.png`), png)
      deps.onShot?.(name, png)
      if (!files.includes(`shots/${name}.png`)) files.push(`shots/${name}.png`)
    } catch (error) {
      if (error instanceof SimGone) throw error
      step('No screenshot', error instanceof Error ? error.message : String(error))
    }
  }

  const { evidence: given } = deps
  const evidence =
    given === undefined ? null : new Evidence({ out, adb, ...given, now: () => clock.now(), began, step })
  const app = build.info.applicationId
  const record = join(input.borrowedDir, `${encodeURIComponent(adb.serial)}.json`)
  const settings = new SimSettings(adb, app, input.borrowed ? record : null)
  const run: Run = { input, deps, step, shot, evidence, settings, extras: [] }
  const outcomes: Outcome[] = []
  /** Whether the sim is the check's to put back: not before the app on it was looked at. */
  let ours = false
  try {
    try {
      if (input.borrowed) {
        await undoKilledCheck(adb, record)
        if (!input.replaceApp) await refuseRealApp(input)
      }
      ours = true
      await settings.set('stayAwake', Adb.ALWAYS_AWAKE)
      await evidence?.startVideo()
      outcomes.push(await attempt(run))
      while (settle(outcomes) === null) {
        step('Running once more, because one run is not enough to go by', outcomes.at(-1)?.detail ?? null)
        outcomes.push(await attempt(run))
      }
    } catch (error) {
      if (!(error instanceof SimGone)) throw error
      step('The sim stopped', error.message)
      outcomes.push(ended({ result: 'inconclusive', reason: 'sim_died' }))
    }

    const last = outcomes.at(-1) as Outcome
    const verdict: Verdict = last.reason === 'sim_died' ? last : (settle(outcomes) as Verdict)
    // Extras of a run that does not count say nothing.
    const extras = verdict.result === 'healthy' ? run.extras : []
    const collected = await evidence?.finish()
    if (collected !== undefined) files.push(...collected.files)
    // What the app or the sim said can hold a token.
    const result: SimResult = maskAll(
      {
        v: 1,
        id: input.id,
        appId: build.info.appId,
        result: verdict.result,
        exitCode: exitCodeOf(verdict.result, extras),
        reason: verdict.reason,
        explanation: explain(verdict.result, verdict.reason, verdict.reason === last.reason ? last.detail : null),
        nativeCode: input.nativeCode,
        attempts: outcomes.map(({ result, reason }) => ({ result, reason })),
        update: updateFacts(update, input.git),
        build: buildFacts(build),
        sim: input.sim,
        timings: {
          bootMs: input.bootMs,
          firstContactMs: last.firstContactMs,
          downloadMs: last.downloadMs,
          healthyMs: last.healthyMs,
        },
        steps,
        extras,
        then: null,
        files,
        session: null,
        startedAt: new Date(began).toISOString(),
        finishedAt: new Date(clock.now()).toISOString(),
      },
      build.info.privateKey === undefined ? [] : [build.info.privateKey],
    )
    await deps.finish?.(result, collected ?? { videos: [], crash: null, log: [], files: [] })
    return result
  } finally {
    // After an error the video and the log still have to end.
    await evidence?.finish().catch(() => undefined)
    // The sim may be gone; that is its own result, and nothing is left to put back.
    if (ours) await putBack(input, settings).catch((error) => step('Could not put the sim back', String(error)))
  }
}

const updateFacts = (update: SignedPackage, git: CheckInput['git']): SimResult['update'] => ({
  commit: git.commit,
  dirty: git.dirty,
  codeSha256: update.codeSha256,
  assetsSha256: update.assetsSha256,
  frameworkId: update.frameworkId,
})

function buildFacts({ info }: CheckedBuild): SimResult['build'] {
  const { commit, codeSha256, frameworkId, abi, apkSha256, versionName, versionCode } = info
  return { commit, codeSha256, frameworkId, abi, apkSha256, versionName, versionCode }
}

/** The result when the checkout's native code is not the given build's. No sim was used. */
export function needsStoreBuild(input: {
  id: string
  build: SimBuild
  update: SignedPackage
  git: CheckInput['git']
  now: number
}): SimResult {
  const at = new Date(input.now).toISOString()
  return {
    v: 1,
    id: input.id,
    appId: input.build.info.appId,
    result: 'needs_store_build',
    exitCode: exitCodeOf('needs_store_build'),
    reason: null,
    explanation: explain('needs_store_build', null),
    nativeCode: 'changed',
    attempts: [],
    update: updateFacts(input.update, input.git),
    build: buildFacts(input.build),
    sim: null,
    timings: { bootMs: null, firstContactMs: null, downloadMs: null, healthyMs: null },
    steps: [],
    extras: [],
    then: null,
    files: [],
    session: null,
    startedAt: at,
    finishedAt: at,
  }
}

// ---- steps 2 to 4 -------------------------------------------------------------------------------------------------

interface Run {
  input: CheckInput
  deps: CheckDeps
  step: (what: string, detail?: string | null) => void
  shot: (name: string) => Promise<void>
  evidence: Evidence | null
  settings: SimSettings
  /** What `--also` found. */
  extras: SimExtra[]
}

function ended(verdict: Verdict, more: Partial<Outcome> = {}): Outcome {
  return {
    ...verdict,
    threw: false,
    deviceReason: null,
    detail: null,
    firstContactMs: null,
    downloadMs: null,
    healthyMs: null,
    ...more,
  }
}

async function attempt(run: Run): Promise<Outcome> {
  const { input, deps, step, shot, evidence, settings } = run
  const { adb, build, update } = input
  const app = build.info.applicationId
  await adb.wake()
  // The lock screen of a phone without a code takes a moment to go.
  const until = deps.clock.now() + UNLOCK_MS
  while ((await adb.inFront(app)).locked) {
    if (deps.clock.now() >= until) return ended({ result: 'inconclusive', reason: 'phone_locked' })
    await deps.clock.sleep(POLL_MS)
  }
  await adb.uninstall(app)
  try {
    await adb.install(build.apk)
  } catch (error) {
    if (!(error instanceof InstallFailed)) throw error
    return ended({ result: 'inconclusive', reason: 'install_failed' }, { detail: error.message })
  }
  step('Installed the sim build', `${build.info.versionName} (${build.info.versionCode})`)
  await evidence?.followLog(app)
  const activity = await adb.launcher(app)
  const server = await startLocalServer(deps.files, deps.startServer, () => deps.clock.now())
  const port = Number(new URL(SIM_SERVER).port)
  try {
    await adb.reverse(port, server.port)
    const baseline = await openAsBuilt(run, server, activity)
    if ('result' in baseline) {
      if (baseline.reason === 'not_in_front') await shot('not-in-front')
      return baseline
    }
    await shot('baseline')
    await uploadPackage(server.admin, update)
    step('Published the update on the local server')
    evidence?.forgetErrors()
    const outcome = await watchUpdate(run, server, activity, baseline.firstContactMs, update)
    if (outcome.result === 'healthy') {
      await shot('after-update')
      run.extras = await runExtras(input.also, {
        ...{ adb, settings, activity, step, shot, update, clock: deps.clock, applicationId: app },
        ...{ log: server.log, broken: input.broken },
        run: async (item) => {
          await uploadPackage(server.admin, item)
          step('Published a broken update on the local server')
          return watchUpdate({ ...run, evidence: null }, server, activity, baseline.firstContactMs, item)
        },
        reachable: (yes) => (yes ? adb.reverse(port, server.port) : adb.unreverse(port)),
      })
    }
    if (outcome.result === 'rolled_back') {
      await deps.clock.sleep(DRAW_MS)
      await shot('rolled-back')
    }
    if (outcome.reason === 'not_in_front') await shot('not-in-front')
    return outcome
  } finally {
    if (input.keep && deps.keepServer !== undefined) deps.keepServer(server)
    else {
      await adb.unreverse(port).catch(() => undefined)
      await server.stop()
    }
  }
}

/** Step 2: the app as built must ask for updates and stay open, before any update is published. */
async function openAsBuilt(
  run: Run,
  server: LocalServer,
  activity: string,
): Promise<Outcome | { firstContactMs: number }> {
  const { input, deps, step, evidence } = run
  const { adb, build } = input
  const { clock } = deps
  const app = build.info.applicationId
  const since = await adb.clock()
  const openedAt = clock.now()
  await adb.open(activity)
  let inFront: boolean | null = null
  let detail: string | null = null
  for (;;) {
    const now = clock.now()
    const firstRequestAt = firstLaunchAt(server.log)
    // The process is asked for only once the wait is over: until then nothing depends on it.
    const over = firstRequestAt === null ? now - openedAt >= FIRST_CONTACT_MS : now - firstRequestAt >= BASELINE_MS
    const pid = over ? await adb.pid(app) : null
    const next = baselineStep({ now, openedAt, firstRequestAt, pid, inFront })
    const firstContactMs = firstRequestAt === null ? null : firstRequestAt - openedAt
    if (next.do === 'pass') {
      step('The app as built works', `it asked for updates after ${((firstContactMs as number) / 1000).toFixed(1)} s`)
      return { firstContactMs: firstContactMs as number }
    }
    if (next.do === 'finish') {
      if (next.verdict.result === 'broken_before_update') {
        const crashes = await adb.crashes(app, since)
        evidence?.addCrashes(crashes)
        detail = evidence?.jsError(pid) ?? (crashes.length === 0 ? null : crashSummary(crashes.at(-1) as string))
      }
      return ended(next.verdict, { firstContactMs, detail })
    }
    if (next.do === 'ask_front') {
      const front = await adb.inFront(app)
      inFront = front.yes
      if (!front.yes) detail = `in front: ${front.what}`
      continue
    }
    await clock.sleep(POLL_MS)
  }
}

/** Step 4: opens the app up to four times, until the app says what became of the update. */
async function watchUpdate(
  run: Run,
  server: LocalServer,
  activity: string,
  firstContactMs: number,
  update: SignedPackage,
): Promise<Outcome> {
  const { input, deps, step, shot, evidence } = run
  const { adb, build } = input
  const { clock } = deps
  const app = build.info.applicationId
  const { log } = server
  const quietMs = quietLimit(firstContactMs)
  const since = await adb.clock()
  let hung = false
  let closed: string | null = null
  let said = false

  for (let launch = 1; ; launch++) {
    await adb.close(app)
    await clock.sleep(CLOSE_MS)
    // How earlier processes ended, so that only this launch's own record is read below.
    const before = new Set((await adb.exits(app)).map(exitKey))
    const openedAt = clock.now()
    await adb.open(activity)
    step(`Opened the app, launch ${launch} of at most ${MAX_LAUNCHES}`)
    let lastPid: number | null = null
    let lastNewProcessAt = openedAt
    let goneSince: number | null = null
    let front: { yes: boolean; what: string; at: number } | null = null

    for (;;) {
      const event = decidingEvent(log, update.releaseId)
      // With an answer from the app, nothing more is asked of the sim.
      const pid: number | null = event === null ? await adb.pid(app) : lastPid
      const now = clock.now()
      if (pid !== null && pid !== lastPid) {
        lastPid = pid
        lastNewProcessAt = now
      }
      goneSince = pid === null ? (goneSince ?? now) : null
      const lastActivity = Math.max(lastActivityAt(log) ?? 0, lastNewProcessAt)
      // The answer to "is it in front" is good until something happens after it.
      if (front !== null && lastActivity > front.at) front = null
      const got = downloaded(log, update.bundleSha256, update.bytecode.byteLength)
      if (got && !said) {
        said = true
        step('The app downloaded the update')
      }
      const next = loopStep(
        {
          now,
          openedAt,
          launch,
          pid,
          goneSince,
          lastNewProcessAt,
          lastActivityAt: lastActivity,
          asked: askedSince(log, openedAt),
          downloaded: got,
          inFront: front?.yes ?? null,
        },
        event,
        quietMs,
      )
      if (next.do === 'wait') {
        await clock.sleep(POLL_MS)
        continue
      }
      if (next.do === 'ask_front') {
        front = { ...(await adb.inFront(app)), at: clock.now() }
        continue
      }
      if (next.do === 'relaunch') {
        if (goneSince !== null) {
          // Newest first. Android before version 11 keeps no such record.
          const exit = (await adb.exits(app)).find((record) => !before.has(exitKey(record)))
          closed = exit === undefined ? null : `Android's reason: ${exit.reason}`
          step('The app closed by itself', closed)
        }
        if (next.hung) {
          hung = true
          await shot('hung')
          step('The app hung', 'it was in front and asked for nothing')
        }
        break
      }
      const crashes = await adb.crashes(app, since)
      evidence?.addCrashes(crashes)
      const { deviceReason, frames } = reasonOf(event)
      // Places in the compiled code: of use to `torq errors` and a reader of the steps, not in the sentence about it.
      if (frames !== null) step(PLACES_STEP, frames)
      // Only the update under test is judged by what the built-in code did, not the broken one of `safety-net`.
      const nitro = build.info.framework === 'nitro-ui' && update === input.update
      const verdict = brokenBefore(next.verdict, nitro && embeddedJsError(log))
      const why = (): string | null => {
        if (verdict.result === 'healthy') return null
        if (verdict.reason === 'not_in_front') return front === null ? null : `in front: ${front.what}`
        if (verdict.reason === 'device_refused') return deviceReason
        const error = evidence?.jsError(pid) ?? null
        if (error !== null && ['js_error', 'load_error', 'not_marked'].includes(verdict.reason ?? '')) return error
        if (hung && crashes.length === 0) return 'the app hung'
        return crashes.length === 0 ? closed : crashSummary(crashes.at(-1) as string)
      }
      return ended(verdict, {
        threw: deviceReason === 'js_error' && frames !== null,
        deviceReason,
        detail: why(),
        firstContactMs,
        downloadMs: downloadMs(server, update),
        healthyMs: verdict.result === 'healthy' ? now - openedAt : null,
      })
    }
  }
}

const exitKey = ({ at, pid }: ExitRecord): string => `${at} ${pid}`

function reasonOf(event: Deciding | null): { deviceReason: string | null; frames: string | null } {
  if (event?.type !== 'failed') return { deviceReason: null, frames: null }
  const { reason, frames } = splitReason(event.reason)
  return { deviceReason: reason, frames }
}

function downloadMs({ log }: LocalServer, update: SignedPackage): number | null {
  const parts = log.filter((request) => request.path === `/v1/bundles/${update.bundleSha256}`)
  if (parts.length === 0) return null
  return Math.max(...parts.map((part) => part.lastAt)) - (parts[0] as (typeof parts)[number]).at
}

// ---- a sim that is not Torq's -------------------------------------------------------------------------------------

/** Leaves a sim as it was: the settings, and on a borrowed one the app too, unless it is to stay. */
async function putBack(input: CheckInput, settings: SimSettings): Promise<void> {
  const { adb, build, borrowed, keep } = input
  // Torq's own emulator ends with the check when it is not kept.
  if (!borrowed && !keep) return
  // The settings first: a phone that refuses the uninstall must still get them back.
  try {
    await settings.putBack()
  } finally {
    if (borrowed && !keep) await adb.uninstall(build.info.applicationId)
  }
}

/** Installing a sim build removes the app that is there, with its data. Only another sim build may go unasked. */
async function refuseRealApp(input: CheckInput): Promise<void> {
  const { adb, build } = input
  const { applicationId, framework } = build.info
  const installed = await adb.installedApk(applicationId)
  if (installed === null) return
  const dir = await mkdtemp(join(tmpdir(), 'torq-sim-installed-'))
  try {
    const file = join(dir, 'installed.apk')
    await adb.pull(installed, file)
    const sim = await readArtifact(file, undefined, framework).then(
      (info) => info.config.sim,
      () => false,
    )
    if (!sim)
      throw new CliError(
        `${applicationId} is installed on ${adb.serial}, and it is not a sim build. A check would remove it with all its data. Pass --replace-app to go on`,
      )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
