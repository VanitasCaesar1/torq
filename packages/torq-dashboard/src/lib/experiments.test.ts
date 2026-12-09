import { describe, expect, test } from 'bun:test'
import type { Experiment, ExperimentData, ReleaseListItem } from 'torq-protocol'
import { MIN_SAMPLE, experimentView } from 'torq-protocol'
import {
  armName,
  armsLine,
  endedByRollbackTo,
  nameList,
  outsideName,
  outsideOf,
  runningArmOf,
  runningOf,
} from './experiments'
import {
  NAME_PATTERN,
  armBlock,
  canStart,
  endSentence,
  evenSplit,
  raiseProblem,
  startCandidates,
  startProblems,
  wholeNumber,
} from './experiment-form'
import {
  errorsPerThousand,
  formatPerThousand,
  rateText,
  splitReasonText,
  unevenText,
  verdictLines,
} from './experiment-view'

const experiment = (over: Partial<Experiment> = {}): Experiment => ({
  id: 'exp1',
  appId: 'my-app',
  platform: 'ios',
  channel: 'production',
  frameworkId: 'f1',
  name: 'checkout',
  state: 'running',
  percent: 20,
  arms: [
    { releaseId: 'a', label: 21, weight: 50, enabled: true, paused: false },
    { releaseId: 'b', label: 22, weight: 50, enabled: true, paused: false },
  ],
  outcome: null,
  winnerReleaseId: null,
  createdBy: 'user:u',
  startedAt: '2026-12-05T09:00:00.000Z',
  endedAt: null,
  endedBy: null,
  ...over,
})

const release = (id: string, seq: number, over: Partial<ReleaseListItem> = {}): ReleaseListItem =>
  ({
    seq,
    id,
    label: seq,
    appId: 'my-app',
    platform: 'ios',
    channel: 'production',
    frameworkId: 'f1',
    enabled: true,
    paused: false,
    experimentId: null,
    summary: { embedded: false },
    ...over,
  }) as unknown as ReleaseListItem

describe('names and lists', () => {
  test('an arm is its label, or its short id without one', () => {
    expect(armName({ releaseId: 'a', label: 21 })).toBe('v21')
    expect(armName({ releaseId: '01JG8Q2M3K5N7P9R2T4V6X8Z0B', label: null })).toBe('01JG8Q2M…')
  })

  test('nameList reads as a sentence', () => {
    expect(nameList(['v21'])).toBe('v21')
    expect(nameList(['v21', 'v22'])).toBe('v21 and v22')
    expect(nameList(['v21', 'v22', 'v23'])).toBe('v21, v22 and v23')
  })

  test('the channel row line', () => {
    expect(armsLine(experiment())).toBe('v21 50% / v22 50%')
  })

  test('the name rule is the server’s', () => {
    expect(NAME_PATTERN.test('checkout')).toBe(true)
    expect(NAME_PATTERN.test('a'.repeat(40))).toBe(true)
    expect(NAME_PATTERN.test('a'.repeat(41))).toBe(false)
    expect(NAME_PATTERN.test('-checkout')).toBe(false)
    expect(NAME_PATTERN.test('Checkout')).toBe(false)
    expect(NAME_PATTERN.test('')).toBe(false)
  })

  test('the store build is the outside release when there is none', () => {
    expect(outsideName({ releaseId: 'x', label: 20 })).toBe('v20')
    expect(outsideName({ releaseId: 'embedded', label: null })).toBe('the store build')
    expect(outsideName(null)).toBe('the store build')
  })
})

describe('running experiments', () => {
  test('runningOf keeps the running ones; runningArmOf finds the arm’s experiment', () => {
    const ended = experiment({ id: 'old', state: 'ended' })
    expect(runningOf([ended, experiment()]).map((e) => e.id)).toEqual(['exp1'])
    expect(runningOf(undefined)).toEqual([])
    expect(runningArmOf({ id: 'a', experimentId: 'exp1' }, [experiment()])?.id).toBe('exp1')
    // An arm of an ended experiment is an ordinary release again.
    expect(runningArmOf({ id: 'a', experimentId: 'old' }, [ended])).toBeNull()
    expect(runningArmOf({ id: 'z', experimentId: null }, [experiment()])).toBeNull()
  })

  test('outsideOf: the newest enabled release below the arms on the same framework id', () => {
    const list = [
      release('b', 22, { experimentId: 'exp1', enabled: true }),
      release('a', 21, { experimentId: 'exp1', enabled: true }),
      release('s', 20, { enabled: false }),
      release('p', 19, { paused: true }),
      release('other', 18, { frameworkId: 'f2' }),
    ]
    expect(outsideOf(list, experiment())?.id).toBe('p')
    expect(outsideOf(list.slice(0, 3), experiment())).toBeNull()
  })

  test('a rollback to a point ends the experiments with an arm above it or on its framework id', () => {
    const list = [release('b', 22), release('a', 21), release('v20', 20), release('x', 5, { frameworkId: 'f2' })]
    const running = [experiment()]
    expect(endedByRollbackTo(list, running, { seq: 20, frameworkId: 'f1' }).map((e) => e.id)).toEqual(['exp1'])
    expect(endedByRollbackTo(list, running, { seq: 5, frameworkId: 'f2' }).map((e) => e.id)).toEqual(['exp1'])
    expect(endedByRollbackTo(list, running, { seq: 30, frameworkId: 'f2' })).toEqual([])
  })
})

describe('Start', () => {
  test('even splits put the remainder on the first arm', () => {
    expect(evenSplit(2)).toEqual([50, 50])
    expect(evenSplit(3)).toEqual([34, 33, 33])
    expect(evenSplit(0)).toEqual([])
    for (const n of [1, 2, 3]) expect(evenSplit(n).reduce((a, b) => a + b, 0)).toBe(100)
  })

  test('whole numbers are digits only', () => {
    expect(wholeNumber(' 40 ')).toBe(40)
    for (const text of ['', '4.5', '-3', '1e2', 'ten']) expect(wholeNumber(text)).toBeNull()
  })

  test('Start needs two or three arms, weights adding to 100, a percent from 1 to 100 and a name', () => {
    const ok = { weights: ['50', '50'], percent: '100', name: 'checkout' }
    expect(canStart(ok)).toBe(true)
    expect(canStart({ ...ok, weights: ['34', '33', '33'] })).toBe(true)
    expect(canStart({ ...ok, weights: ['100'] })).toBe(false)
    expect(canStart({ ...ok, weights: [] })).toBe(false)
    expect(canStart({ ...ok, weights: ['25', '25', '25', '25'] })).toBe(false)
    expect(canStart({ ...ok, weights: ['60', '30'] })).toBe(false)
    expect(canStart({ ...ok, weights: ['100', '0'] })).toBe(false)
    expect(canStart({ ...ok, weights: ['50', 'x'] })).toBe(false)
    expect(canStart({ ...ok, percent: '0' })).toBe(false)
    expect(canStart({ ...ok, percent: '101' })).toBe(false)
    expect(canStart({ ...ok, name: '' })).toBe(false)
    expect(canStart({ ...ok, name: 'Bad Name' })).toBe(false)
  })

  test('the problems name what is wrong, and an empty name only disables the button', () => {
    const p = startProblems({ weights: ['60', '30'], percent: '0', name: '' })
    expect(p.weights).toBe('Weights add up to 90. They must add up to 100.')
    expect(p.percent).toBe('Enter a whole number from 1 to 100.')
    expect(p.name).toBe('')
    expect(startProblems({ weights: ['50', '50'], percent: '10', name: 'Nope' }).name).toContain('1 to 40 characters')
    expect(startProblems({ weights: ['0', '100'], percent: '10', name: 'a' }).weights).toBe(
      'Weights are whole numbers from 1.',
    )
  })

  test('the candidates are stopped releases no device has run, oldest first', () => {
    const list = [
      release('n3', 9, { enabled: false, everRun: false }),
      release('ran', 8, { enabled: false, everRun: true }),
      release('live', 7, { enabled: true }),
      release('arm', 6, { enabled: false, everRun: false, experimentId: 'old' }),
      release('n1', 5, { enabled: false, everRun: false }),
    ]
    expect(startCandidates(list).map((r) => r.id)).toEqual(['n1', 'n3'])
  })
})

describe('Raise and End', () => {
  test('Raise takes a whole number above the current percent, up to 100', () => {
    expect(raiseProblem('50', 20)).toBeNull()
    expect(raiseProblem('100', 20)).toBeNull()
    for (const text of ['20', '19', '101', '', 'x', '30.5']) {
      expect(raiseProblem(text, 20)).toBe('Enter a whole number above 20, up to 100.')
    }
  })

  test('a paused or stopped arm can’t win, and says why', () => {
    const arms = experiment().arms
    expect(armBlock(arms[0]!)).toBeNull()
    expect(armBlock({ ...arms[1]!, paused: true })).toBe('v22 is paused. Unpause it from its Release page to pick it.')
    expect(armBlock({ ...arms[1]!, enabled: false })).toBe('v22 is stopped, so it can’t win.')
  })

  test('the sentences say what End does', () => {
    const e = experiment()
    expect(endSentence(e, 'b', 'v20')).toBe(
      'v22 takes over v21’s devices and stays at 20%. Raise it from its Release page.',
    )
    expect(endSentence(e, null, 'v20')).toBe('Both arms are stopped. Their devices go back to v20.')
    const three = experiment({
      arms: [...e.arms, { releaseId: 'c', label: 23, weight: 34, enabled: true, paused: false }],
    })
    expect(endSentence(three, 'a', 'the store build')).toBe(
      'v21 takes over the devices of v22 and v23 and stays at 20%. Raise it from its Release page.',
    )
    expect(endSentence(three, null, 'the store build')).toBe(
      'All three arms are stopped. Their devices go back to the store build.',
    )
  })
})

describe('numbers', () => {
  test('JavaScript errors per 1,000 active device-days; none with no active devices', () => {
    expect(errorsPerThousand({ jsErrors: 5, activeDeviceDays: 2000 })).toBe(2.5)
    expect(errorsPerThousand({ jsErrors: 5, activeDeviceDays: 0 })).toBeNull()
    expect(formatPerThousand(2.5)).toBe('2.5')
    expect(formatPerThousand(0)).toBe('0.0')
    expect(formatPerThousand(null)).toBe('—')
  })

  test('a rate under the sample shows its counts', () => {
    expect(rateText({ f: 0, n: 0 }, MIN_SAMPLE)).toBe('—')
    expect(rateText({ f: 3, n: 11 }, MIN_SAMPLE)).toBe('3 of 11')
    expect(rateText({ f: 5, n: 100 }, MIN_SAMPLE)).toBe('5.0%')
  })
})

const counts = (f: number, n: number, downloads = n) => ({
  f,
  n,
  downloads,
  jsErrors: 0,
  activeDeviceDays: 0,
  notMarked: 0,
})

const data = (
  over: Partial<ExperimentData> & { a?: ReturnType<typeof counts>; b?: ReturnType<typeof counts> },
): ExperimentData => ({
  experiment: over.experiment ?? experiment(),
  since: '2026-12-05',
  until: '2026-12-05',
  outside: { releaseId: 'v20', label: 20 },
  arms: [
    { releaseId: 'a', counts: over.a ?? counts(2, 400, 500) },
    { releaseId: 'b', counts: over.b ?? counts(40, 400, 500) },
  ],
  days: [],
})

describe('verdict lines and the split check', () => {
  test('a later arm that fails more often', () => {
    const view = experimentView(data({}), MIN_SAMPLE)
    expect(verdictLines(view, MIN_SAMPLE)).toEqual(['v22 fails more often than v21: 9.5 points higher.'])
  })

  test('a later arm that fails less often, and no clear difference', () => {
    const lower = experimentView(data({ a: counts(40, 400, 500), b: counts(2, 400, 500) }), MIN_SAMPLE)
    expect(verdictLines(lower, MIN_SAMPLE)).toEqual(['v22 fails less often than v21: 9.5 points lower.'])
    const same = experimentView(data({ a: counts(10, 400, 500), b: counts(11, 400, 500) }), MIN_SAMPLE)
    expect(verdictLines(same, MIN_SAMPLE)).toEqual(['No clear difference between v22 and v21.'])
  })

  test('too few launches names the arm that has too few', () => {
    const first = experimentView(data({ a: counts(1, 12, 500) }), MIN_SAMPLE)
    expect(verdictLines(first, MIN_SAMPLE)).toEqual(['Too few launches on v21 to compare (12 of 20).'])
    const later = experimentView(data({ b: counts(1, 7, 500) }), MIN_SAMPLE)
    expect(verdictLines(later, MIN_SAMPLE)).toEqual(['Too few launches on v22 to compare (7 of 20).'])
  })

  test('three arms: each later arm against the first', () => {
    const three = experiment({
      arms: [...experiment().arms, { releaseId: 'c', label: 23, weight: 34, enabled: true, paused: false }],
    })
    const view = experimentView(
      { ...data({ experiment: three }), arms: [...data({}).arms, { releaseId: 'c', counts: counts(10, 400, 500) }] },
      MIN_SAMPLE,
    )
    expect(verdictLines(view, MIN_SAMPLE)).toHaveLength(2)
    expect(verdictLines(view, MIN_SAMPLE)[1]).toContain('v23')
  })

  test('the split check’s reasons as the screen words them', () => {
    expect(splitReasonText({ kind: 'arm_paused', label: 'v22' })).toBe('Split check not run: v22 is paused.')
    expect(splitReasonText({ kind: 'arm_stopped', label: 'v22' })).toBe('Split check not run: v22 is stopped.')
    expect(splitReasonText({ kind: 'too_few', expected: 3 })).toBe('Split check not run: too few downloads yet.')
    expect(splitReasonText({ kind: 'ended' })).toBeNull()
  })

  test('an uneven split names the arm furthest from its weight', () => {
    expect(unevenText(experiment(), [0.61, 0.39])).toBe(
      'The split looks uneven: v21 has 61% of downloads for a 50% weight. A store build first seen during the experiment can cause this.',
    )
  })

  test('the view runs the split check on the downloads', () => {
    const paused = experiment({ arms: experiment().arms.map((a, i) => (i === 1 ? { ...a, paused: true } : a)) })
    const view = experimentView(data({ experiment: paused }), MIN_SAMPLE)
    expect(view.split).toEqual({ ran: false, reason: { kind: 'arm_paused', label: 'v22' } })
    const skewed = experimentView(data({ a: counts(2, 400, 900), b: counts(40, 400, 100) }), MIN_SAMPLE)
    expect(skewed.split.ran && !skewed.split.even).toBe(true)
  })
})
