/**
 * The rules the Start, Raise and End dialogs check before they send. Only the dialogs use them, and they load when a
 * dialog first opens, so the channel page doesn't carry them.
 */
import type { Experiment, ReleaseListItem } from 'torq-protocol'
import { copy } from '@/copy'
import { armName } from '@/lib/experiments'

/** What the server takes for a name (`NAME` in the server's experiments.ts): 1 to 40 of a-z, 0-9 and `-`. */
export const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/
export const MAX_ARMS = 3

// ---- Start --------------------------------------------------------------------------------------------------------

/** Even weights that add up to 100, with the remainder on the first: 2 → [50, 50], 3 → [34, 33, 33]. */
export function evenSplit(count: number): number[] {
  if (count < 1) return []
  const share = Math.floor(100 / count)
  return Array.from({ length: count }, (_, i) => (i === 0 ? 100 - share * (count - 1) : share))
}

/** A whole number written with digits only, else null. */
export function wholeNumber(text: string): number | null {
  const trimmed = text.trim()
  return /^\d{1,9}$/.test(trimmed) ? Number(trimmed) : null
}

export interface StartDraft {
  /** The picked arms' weights as typed, in the order the arms are listed. */
  weights: string[]
  percent: string
  name: string
}

export interface StartProblems {
  /** Fewer than 2 arms picked. */
  arms: boolean
  /** The weights, as a sentence, when they are not whole numbers from 1 or don't add up to 100. */
  weights: string | null
  percent: string | null
  name: string | null
}

/**
 * What stops Start: two or three arms, whole weights from 1 that add up to 100, a percent from 1 to 100 and a name.
 * The server checks all of it again. A field that is still empty has no message of its own, only a disabled button.
 */
export function startProblems(draft: StartDraft): StartProblems {
  const weights = draft.weights.map(wholeNumber)
  const sum = weights.reduce<number>((total, w) => total + (w ?? 0), 0)
  const percent = wholeNumber(draft.percent)
  return {
    arms: draft.weights.length < 2 || draft.weights.length > MAX_ARMS,
    weights:
      draft.weights.length < 2
        ? null
        : weights.some((w) => w === null || w < 1)
          ? copy.experiment.start.weightsWhole
          : sum !== 100
            ? copy.experiment.start.weightsSum(sum)
            : null,
    percent: percent !== null && percent >= 1 && percent <= 100 ? null : copy.experiment.start.percentRange,
    name: draft.name === '' ? '' : NAME_PATTERN.test(draft.name) ? null : copy.experiment.start.nameRule,
  }
}

/** True when `startProblems` finds nothing, and the name is not empty. */
export const canStart = (draft: StartDraft): boolean => {
  const p = startProblems(draft)
  return !p.arms && p.weights === null && p.percent === null && p.name === null && draft.name !== ''
}

/** The releases Start can offer: stopped, never run by a device, in no experiment. Oldest first, so the first is the control. */
export const startCandidates = (releases: readonly ReleaseListItem[]): ReleaseListItem[] =>
  releases
    .filter((r) => !r.summary.embedded && !r.enabled && r.everRun !== true && !r.experimentId)
    .sort((a, b) => a.seq - b.seq)

// ---- Raise and End ------------------------------------------------------------------------------------------------

/** A Raise value the UI accepts: a whole number above the current percent, up to 100. Otherwise the line to show. */
export function raiseProblem(text: string, current: number): string | null {
  const value = wholeNumber(text)
  if (value === null || value > 100) return copy.experiment.raise.range(current)
  return value > current ? null : copy.experiment.raise.range(current)
}

/** Why an arm can't be picked as the winner, or null. */
export function armBlock(arm: Experiment['arms'][number]): string | null {
  if (!arm.enabled) return copy.experiment.end.stopped(armName(arm))
  if (arm.paused) return copy.experiment.end.paused(armName(arm))
  return null
}

/** What End will do, in a sentence: `winner` is a release id, or null for no winner. */
export function endSentence(experiment: Experiment, winner: string | null, outside: string): string {
  if (winner === null) return copy.experiment.end.noneSentence(experiment.arms.length, outside)
  const win = experiment.arms.find((a) => a.releaseId === winner)
  const losers = experiment.arms.filter((a) => a.releaseId !== winner).map(armName)
  return win ? copy.experiment.end.winnerSentence(armName(win), losers, experiment.percent) : ''
}

/** The toast after End. */
export function endedToast(experiment: Experiment): string {
  const win = experiment.arms.find((a) => a.releaseId === experiment.winnerReleaseId)
  return experiment.outcome === 'winner' && win
    ? copy.toast.experimentEndedWinner(experiment.name, armName(win))
    : copy.toast.experimentEndedNone(experiment.name)
}
