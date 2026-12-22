// The extra launches of `--also` (docs/designs/simulators.md, "Extras"). They run after a healthy update, in one order,
// and each puts back what it changed. A failed one never changes the result, only the exit code.
import { crashSummary, SimGone, type Adb, type SettingName } from './adb'
import type { Clock } from './check'
import type { Verdict } from './decide'
import { isLaunch, type LoggedRequest } from './observe'
import type { SimSettings } from './settings'
import type { SignedPackage, SimExtra } from './types'

export const EXTRAS = ['safety-net', 'looks', 'offline'] as const
export type ExtraName = (typeof EXTRAS)[number]

/** These change the settings of the whole device, so a phone somebody uses is not for them. */
export const EMULATOR_ONLY: readonly ExtraName[] = ['looks', 'offline']

/** The line the safety net's package runs before the app's code. */
export const SAFETY_NET_PRELUDE = "throw new Error('torq sim check: this update is broken on purpose')"

const LOOKS: { shot: string; what: string; settings: [SettingName, string][] }[] = [
  { shot: 'dark', what: 'dark mode', settings: [['night', 'yes']] },
  { shot: 'large-text', what: 'large text', settings: [['fontScale', '1.5']] },
  {
    shot: 'landscape',
    what: 'landscape',
    settings: [
      ['autoRotate', '0'],
      ['rotation', '1'],
    ],
  },
]
const LOOK_MS = 5_000
const OFFLINE_MS = 10_000
const POLL_MS = 500

export interface ExtraTools {
  adb: Adb
  clock: Clock
  settings: SimSettings
  applicationId: string
  activity: string
  /** The app's requests to the local server. */
  log: readonly LoggedRequest[]
  /** The update that was found healthy, and the same code with `SAFETY_NET_PRELUDE`. */
  update: SignedPackage
  broken: SignedPackage | null
  /** Publishes a package and opens the app until it says what became of it. */
  run: (update: SignedPackage) => Promise<Verdict>
  /** Whether the app can reach the local server. */
  reachable: (yes: boolean) => Promise<void>
  step: (what: string, detail?: string | null) => void
  shot: (name: string) => Promise<void>
}

export async function runExtras(names: readonly ExtraName[], tools: ExtraTools): Promise<SimExtra[]> {
  const done: SimExtra[] = []
  let gone: string | null = null
  for (const name of EXTRAS) {
    if (!names.includes(name)) continue
    tools.step(`Extra: ${name}`)
    // The update was healthy before a sim that stops now, so that is this extra's failure and not the update's.
    const detail: string | null =
      gone ??
      (await RUN[name](tools).catch((error: unknown) => {
        if (error instanceof SimGone) gone = 'the sim stopped'
        return error instanceof Error ? error.message : String(error)
      }))
    done.push({ name, passed: detail === null, detail })
    tools.step(detail === null ? `Extra passed: ${name}` : `Extra failed: ${name}`, detail)
  }
  return done
}

/** Each answers null when it passed, else what went wrong. */
const RUN: Record<ExtraName, (tools: ExtraTools) => Promise<string | null>> = {
  'safety-net': safetyNet,
  looks,
  offline,
}

/** A broken update after the good one: Torq must go back to the good one, in this app and by itself. */
async function safetyNet(tools: ExtraTools): Promise<string | null> {
  const { broken, update, log, clock, adb, activity, applicationId } = tools
  if (broken === null) return 'there is no broken package to try'
  const verdict = await tools.run(broken)
  if (verdict.result !== 'rolled_back')
    return `the broken update ended as ${[verdict.result, verdict.reason].filter(Boolean).join(', ')}, not rolled_back`
  const back = (): boolean =>
    log.some(
      ({ launch, ...request }) =>
        isLaunch(request) &&
        launch?.currentUpdateId === update.releaseId &&
        launch.failedUpdateIds?.includes(broken.releaseId) === true,
    )
  // The launch that told of the failure may have asked before the good code ran again.
  for (let launch = 0; launch < 2 && !back(); launch++) {
    if (launch > 0) await reopen(tools)
    const until = clock.now() + OFFLINE_MS
    while (!back() && clock.now() < until) await clock.sleep(POLL_MS)
  }
  if (!back()) return 'the app did not go back to the update from before'
  if ((await adb.pid(applicationId)) === null) await adb.open(activity)
  return null
}

async function looks(tools: ExtraTools): Promise<string | null> {
  const { settings, shot } = tools
  for (const look of LOOKS) {
    const names = look.settings.map(([name]) => name)
    try {
      for (const [name, value] of look.settings) await settings.set(name, value)
      await reopen(tools)
      const problem = await staysOpen(tools, LOOK_MS)
      await shot(look.shot)
      if (problem !== null) return `${look.what}: ${problem}`
    } finally {
      await settings.putBack(names)
    }
  }
  return null
}

async function offline(tools: ExtraTools): Promise<string | null> {
  const { settings, reachable, shot } = tools
  try {
    await settings.set('airplane', '1')
    await reachable(false)
    await reopen(tools)
    const problem = await staysOpen(tools, OFFLINE_MS)
    await shot('offline')
    return problem
  } finally {
    await reachable(true)
    await settings.putBack(['airplane'])
  }
}

async function reopen({ adb, applicationId, activity, clock }: ExtraTools): Promise<void> {
  await adb.close(applicationId)
  await clock.sleep(POLL_MS)
  await adb.open(activity)
}

/** Null when the app that was just opened is there, in one process and in front, after this long. */
async function staysOpen({ adb, applicationId, clock }: ExtraTools, ms: number): Promise<string | null> {
  const since = await adb.clock()
  const until = clock.now() + ms
  let first: number | null = null
  while (clock.now() < until) {
    await clock.sleep(POLL_MS)
    const pid = await adb.pid(applicationId)
    first ??= pid
    if (first !== null && pid !== first) break
  }
  if (first === null || (await adb.pid(applicationId)) !== first) {
    const crash = (await adb.crashes(applicationId, since)).at(-1)
    return `the app closed by itself${crash === undefined ? '' : ` (${crashSummary(crash)})`}`
  }
  const front = await adb.inFront(applicationId)
  return front.yes ? null : `the app was not in front: ${front.what}`
}
