// A check's result in plain words (docs/designs/simulators.md, "Results").
import type { SimResult, SimResultName } from './types'

const HEALTHY = 'The update ran on this build and passed its health window.'

const ROLLED_BACK: Record<string, string> = {
  js_error: 'The update threw an error, and Torq went back to the code before it.',
  load_error: 'The update could not be loaded, and Torq went back to the code before it.',
  not_marked: 'The app died or hung while the update ran, and Torq went back to the code before it.',
}

const REFUSED: Record<string, string> = {
  incompatible: 'This build lacks native code that the update needs, so the app refused the update.',
  bytecode: "The update was compiled for another Hermes version than this build's, so the app refused it.",
}

const INCONCLUSIVE: Record<string, string> = {
  no_contact:
    'The app stayed open but never asked for updates. Check that <TorqProvider> wraps the app, and that the app opens a screen when it starts.',
  phone_locked: 'The phone is locked. Unlock it and run the check again.',
  slow_machine:
    'This machine is too slow to judge an update: the app needed more than 10 seconds to ask for updates after it was opened. Close other programs, or use a faster machine.',
  not_staged: 'The app never downloaded the update.',
  timeout: 'The app downloaded the update but never said how it went.',
  not_in_front: 'Something covered the app or the screen went off, so the update could not be judged.',
  hook_not_run: "Torq's Android hook did not run in this app, so it can't take updates. Run `torq doctor`.",
  hook_miss:
    'Torq chose the update, but the app loaded its built-in code, so the update never ran. Run `torq doctor` to check how Torq is set up in this app.',
  device_refused: 'The app refused the update for a reason that points at the transfer or at Torq, not at the update.',
  install_failed: 'Android did not install the sim build.',
  sim_died: 'The sim stopped during the check.',
  stopped: 'The session was ended before the update had a result.',
  unstable:
    'The update failed in one run and not in another, so there is no answer. A crash in your code or in a library that comes and goes does this. Run the check again.',
}

const BROKEN = 'The app as built did not stay open, so the update could not be judged.'
const BROKEN_JS =
  "The app's built-in code throws a JavaScript error by itself, and so does the update, so the update could not be judged."
const NEEDS_BUILD =
  'The native code of this checkout is not the code of the build you gave, so its users need a store build and not an update.'

/** One sentence or two about a result. `detail` is Torq's or Android's own word for it. */
export function explain(result: SimResultName, reason: string | null, detail: string | null = null): string {
  const text = {
    healthy: () => HEALTHY,
    rolled_back: () => ROLLED_BACK[reason ?? ''],
    refused: () => REFUSED[reason ?? ''],
    broken_before_update: () => (reason === 'js_error' ? BROKEN_JS : BROKEN),
    needs_store_build: () => NEEDS_BUILD,
    inconclusive: () => INCONCLUSIVE[reason ?? ''],
  }[result]()
  return `${text ?? `The check ended with ${reason}.`}${detail === null ? '' : ` (${detail})`}`
}

export const HEADLINES: Record<SimResultName, string> = {
  healthy: 'Healthy',
  rolled_back: 'Rolled back',
  refused: 'Refused',
  broken_before_update: 'The app was broken before the update',
  needs_store_build: 'Needs a store build',
  inconclusive: 'No answer',
}

const LIMITS =
  'It says nothing about screens the check did not open, your server and keys, or signed answers, which a sim build has off.'

const STORE_BUILD =
  'It does not say whether your users need a new store build first. `torq publish --check` does, and so does a check with `--build` and a build from the commit they have.'

/** What a healthy result leaves open, or null when it is not healthy. */
export function limitsOf({ result, nativeCode }: Pick<SimResult, 'result' | 'nativeCode'>): string | null {
  if (result !== 'healthy') return null
  return nativeCode === 'unknown' ? `${LIMITS} ${STORE_BUILD}` : LIMITS
}

/** Why a check ran more than once, for a check that did. */
export const ranMore = (runs: number): string =>
  `ran ${runs === 2 ? 'twice' : 'three times'}, because one run was not enough to go by`

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`

/** The lines `torq sim check` prints without `--json`. */
export function resultLines(result: SimResult): string[] {
  const { attempts, build, update, timings, extras, then } = result
  const lines = [
    `${HEADLINES[result.result]}${result.reason === null ? '' : ` (${result.reason})`}`,
    `  ${result.explanation}`,
  ]
  const limits = limitsOf(result)
  if (limits !== null) {
    lines.push(`  ${limits}`)
    if (timings.healthyMs !== null) lines.push(`  healthy ${seconds(timings.healthyMs)} after the app was opened`)
  }
  if (attempts.length > 1) {
    const each = attempts.map((attempt) => [attempt.result, attempt.reason].filter(Boolean).join(', '))
    lines.push(`  it ${ranMore(attempts.length)}: ${each.join('; then ')}`)
  }
  if (build.commit !== null && build.commit === update.commit && build.codeSha256 === update.codeSha256)
    lines.push('  the build already contained this code; a build from before your change is the better test')
  for (const extra of extras)
    lines.push(
      `  ${extra.passed ? 'passed' : 'failed'}: ${extra.name}${extra.detail === null ? '' : `, ${extra.detail}`}`,
    )
  if (then !== null) lines.push(`  --then ended with exit code ${then.exitCode}`)
  return lines
}
