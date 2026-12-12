import { describe, expect, test } from 'bun:test'
import {
  RAMP_CAP_FACTOR,
  RAMP_CAP_FLOOR,
  RAMP_GATES,
  RAMP_LIMITS,
  REGRESSION_GAP_POINTS,
  compareReleases,
  expectedLaunches,
  formatDwell,
  parseDwell,
  parseSteps,
  placeRamp,
  rampCap,
  rampForecast,
  rampRegression,
  rampSentence,
  type Ramp,
  type RampDetail,
  type RampEndReason,
  type RampReason,
} from '../src'

const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i)

describe('limits', () => {
  test('1 and 11 steps are refused, 2 and 10 accepted', () => {
    expect(parseSteps('5').ok).toBe(false)
    expect(parseSteps(range(1, 11)).ok).toBe(false)
    expect(parseSteps('5,100')).toEqual({ ok: true, steps: [5, 100] })
    expect(parseSteps(range(1, 10))).toEqual({ ok: true, steps: range(1, 10) })
  })

  test('0 and 101 are refused, 1 and 100 accepted', () => {
    expect(parseSteps('0,50').ok).toBe(false)
    expect(parseSteps('50,101').ok).toBe(false)
    expect(parseSteps([1, 100])).toEqual({ ok: true, steps: [1, 100] })
  })

  test('a repeat, a fall and a fraction are refused', () => {
    expect(parseSteps('5,5,100').ok).toBe(false)
    expect(parseSteps('25,5,100').ok).toBe(false)
    expect(parseSteps('1,2.5,100').ok).toBe(false)
    expect(parseSteps([1, 2.5, 100]).ok).toBe(false)
    expect(parseSteps('1,five,100').ok).toBe(false)
    expect(parseSteps('').ok).toBe(false)
  })

  test('text and numbers are refused with the same words', () => {
    for (const [text, numbers] of [
      ['5', [5]],
      ['5,5', [5, 5]],
      ['0,5', [0, 5]],
    ] as const) {
      expect(parseSteps(text)).toEqual(parseSteps(numbers))
    }
  })

  test('spaces and a percent sign are allowed in text', () => {
    expect(parseSteps(' 1, 5% ,25,100 ')).toEqual({ ok: true, steps: [1, 5, 25, 100] })
  })

  test('dwell 1h and 7d are accepted', () => {
    expect(parseDwell('1h')).toEqual({ ok: true, minutes: 60 })
    expect(parseDwell('7d')).toEqual({ ok: true, minutes: 10080 })
    expect(parseDwell('168h')).toEqual({ ok: true, minutes: 10080 })
    expect(parseDwell('2d')).toEqual({ ok: true, minutes: 2880 })
  })

  test('dwell 0h, 169h, 8d, 30m and 1h30m are refused', () => {
    for (const text of ['0h', '169h', '8d', '30m', '1h30m', '90m', '', '2', 'h']) {
      expect(parseDwell(text).ok).toBe(false)
    }
  })

  test('formatDwell round trips', () => {
    for (const minutes of [60, 120, 1440, 1500, 2880, 10080]) {
      expect(parseDwell(formatDwell(minutes))).toEqual({ ok: true, minutes })
    }
    expect(formatDwell(120)).toBe('2h')
    expect(formatDwell(2880)).toBe('2d')
  })

  test('the constants are the design values', () => {
    expect(RAMP_LIMITS.defaultDwellMinutes).toBe(1440)
    expect(RAMP_LIMITS.minLaunches).toBe(20)
    expect(RAMP_CAP_FACTOR).toBe(3)
    expect(RAMP_CAP_FLOOR).toBe(5)
    expect(REGRESSION_GAP_POINTS).toBe(1)
    expect(RAMP_GATES).toEqual(['failure_cap', 'failure_rate', 'regression', 'dwell', 'sample', 'rate_high'])
  })
})

describe('placeRamp', () => {
  const steps = [10, 50, 100]
  test('below the first step, the release is raised to it', () => {
    expect(placeRamp({ steps, percent: 0 })).toEqual({ step: 0, raiseTo: 10 })
    expect(placeRamp({ steps, percent: 9 })).toEqual({ step: 0, raiseTo: 10 })
  })
  test('on a step, it stays', () => {
    expect(placeRamp({ steps, percent: 10 })).toEqual({ step: 0, raiseTo: null })
    expect(placeRamp({ steps, percent: 50 })).toEqual({ step: 1, raiseTo: null })
  })
  test('between steps, the step below', () => {
    expect(placeRamp({ steps, percent: 60 })).toEqual({ step: 1, raiseTo: null })
    expect(placeRamp({ steps, percent: 11 })).toEqual({ step: 0, raiseTo: null })
  })
  test('above the last step, the last step', () => {
    expect(placeRamp({ steps: [10, 50], percent: 80 })).toEqual({ step: 1, raiseTo: null })
    expect(placeRamp({ steps, percent: 100 })).toEqual({ step: 2, raiseTo: null })
  })
})

describe('the failure cap', () => {
  const at = (referenceDevices: number, fromPercent: number, percent: number, elapsedMinutes = 120) =>
    rampCap({ referenceDevices, fromPercent, percent, threshold: 0.05, elapsedMinutes })

  test("section 2's table, row by row, with a 2-hour dwell", () => {
    // CUJ 1: A = 16,000.
    expect(
      Math.round(expectedLaunches({ referenceDevices: 16000, fromPercent: 0, percent: 1, elapsedMinutes: 120 })),
    ).toBe(13)
    expect(at(16000, 0, 1)).toBe(5)
    expect(
      Math.round(expectedLaunches({ referenceDevices: 16000, fromPercent: 1, percent: 5, elapsedMinutes: 120 })),
    ).toBe(53)
    expect(at(16000, 1, 5)).toBe(8)
    expect(
      Math.round(expectedLaunches({ referenceDevices: 16000, fromPercent: 5, percent: 25, elapsedMinutes: 120 })),
    ).toBe(267)
    expect(at(16000, 5, 25)).toBe(40)
    // A = 400,000.
    expect(
      Math.round(expectedLaunches({ referenceDevices: 400000, fromPercent: 0, percent: 1, elapsedMinutes: 120 })),
    ).toBe(333)
    expect(at(400000, 0, 1)).toBe(50)
    expect(
      Math.round(expectedLaunches({ referenceDevices: 400000, fromPercent: 1, percent: 5, elapsedMinutes: 120 })),
    ).toBe(1333)
    expect(at(400000, 1, 5)).toBe(200)
    expect(
      Math.round(expectedLaunches({ referenceDevices: 400000, fromPercent: 5, percent: 25, elapsedMinutes: 120 })),
    ).toBe(6667)
    expect(at(400000, 5, 25)).toBe(1000)
  })

  test('the floor is 5, also with no reference devices or no time', () => {
    expect(at(0, 0, 5)).toBe(5)
    expect(at(16000, 0, 1, 0)).toBe(5)
  })

  test('it grows for a day and not past it', () => {
    const caps = [0, 60, 360, 720, 1440, 2880, 10080].map((m) => at(400000, 0, 5, m))
    expect(caps).toEqual([...caps].sort((a, b) => a - b))
    expect(caps[4]).toBeGreaterThan(caps[3] as number)
    expect(caps[4]).toBe(caps[5] as number)
    expect(caps[5]).toBe(caps[6] as number)
    expect(caps[4]).toBe(Math.ceil(3 * 0.05 * 400000 * 0.05 - 1e-9))
  })

  // One step of the design's simulation without the noise: launches arrive at `rate` times the expected rate, every
  // one fails. Returns the failed launch at which the cap is reached, or null.
  function failedLaunchAtCap(referenceDevices: number, fromPercent: number, percent: number, rate: number) {
    for (let minutes = 15; minutes <= 72 * 60; minutes += 15) {
      const failed = Math.floor(
        rate * expectedLaunches({ referenceDevices, fromPercent, percent, elapsedMinutes: minutes }),
      )
      if (failed >= rampCap({ referenceDevices, fromPercent, percent, threshold: 0.05, elapsedMinutes: minutes })) {
        return failed
      }
    }
    return null
  }

  test('a release failing on every launch reaches the cap at its fifth failed launch at each table row', () => {
    const rows: [number, number, number][] = [
      [16000, 0, 1],
      [16000, 1, 5],
      [16000, 5, 25],
      [400000, 0, 1],
      [400000, 1, 5],
      [400000, 5, 25],
    ]
    for (const [a, from, to] of rows) {
      const failed = failedLaunchAtCap(a, from, to, 1)
      expect(failed).not.toBeNull()
      // The cap's floor is 5, and the cap only grows as fast as 15% of the expected launches.
      const cap = rampCap({ referenceDevices: a, fromPercent: from, percent: to, threshold: 0.05, elapsedMinutes: 15 })
      expect(failed as number).toBeGreaterThanOrEqual(cap)
      expect(failed as number).toBeGreaterThanOrEqual(5)
    }
    // The small step takes its fifth launch; the large ones trip at the first check.
    expect(failedLaunchAtCap(16000, 0, 1, 1)).toBe(5)
  })

  test('a release whose launches arrive at 14% of the expected rate never reaches the cap', () => {
    for (const [a, from, to] of [
      [16000, 5, 25],
      [400000, 0, 1],
      [400000, 5, 25],
    ] as const) {
      expect(failedLaunchAtCap(a, from, to, 0.14)).toBeNull()
    }
  })
})

describe('regression', () => {
  test('higher by 0.9 points passes, by 1.0 waits', () => {
    const base = { f: 200, n: 20000 }
    const nine = rampRegression({ f: 380, n: 20000 }, base, 50)
    expect(nine.result?.verdict).toBe('higher')
    expect(nine.result?.points).toBeCloseTo(0.9, 9)
    expect(nine.waits).toBe(false)
    const one = rampRegression({ f: 400, n: 20000 }, base, 50)
    expect(one.result?.verdict).toBe('higher')
    expect(one.result?.points).toBeCloseTo(1, 9)
    expect(one.waits).toBe(true)
  })

  test('the result is the one compareReleases gives', () => {
    const step = { f: 3, n: 50 }
    const previous = { f: 20, n: 2000 }
    expect(rampRegression(step, previous, 50).result).toEqual(compareReleases(step, previous, 50))
  })

  test('with no comparison release, or too few launches on either side, it passes', () => {
    expect(rampRegression({ f: 30, n: 50 }, null, 50)).toEqual({ result: null, waits: false })
    const few = rampRegression({ f: 30, n: 50 }, { f: 1, n: 10 }, 50)
    expect(few.result?.verdict).toBe('too_few_b')
    expect(few.waits).toBe(false)
    expect(rampRegression({ f: 3, n: 10 }, { f: 20, n: 2000 }, 50).waits).toBe(false)
  })

  test('a step that is not higher passes', () => {
    expect(rampRegression({ f: 1, n: 100 }, { f: 20, n: 2000 }, 50).waits).toBe(false)
  })
})

describe('the forecast', () => {
  const cuj1 = { steps: [1, 5, 25, 100], startPercent: 0, dwellMinutes: 120, minSample: 50, referenceDevices: 16000 }

  test("CUJ 1's one warning: step 1% expects about 40 launches within 6h against 50", () => {
    const warnings = rampForecast(cuj1)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatchObject({
      step: 1,
      percent: 1,
      minSample: 50,
      withinMinutes: 360,
      addsNoDevices: false,
      capTooLate: false,
    })
    expect(warnings[0]?.expectedLaunches).toBeCloseTo(40, 9)
  })

  test("CUJ 3's numbers: 300 devices, 1, 10, 100, 2h dwell", () => {
    const warnings = rampForecast({ ...cuj1, steps: [1, 10, 100], referenceDevices: 300 })
    expect(warnings.map((w) => [w.step, w.percent, Math.round(w.expectedLaunches), w.capTooLate])).toEqual([
      [1, 1, 1, true],
      [2, 10, 7, true],
    ])
  })

  test('the last step never has a warning', () => {
    const warnings = rampForecast({ ...cuj1, steps: [1, 100], referenceDevices: 1 })
    expect(warnings.map((w) => w.step)).toEqual([1])
  })

  test('a first step at the release own percent adds no devices', () => {
    const warnings = rampForecast({ ...cuj1, steps: [5, 25, 100], startPercent: 5 })
    expect(warnings[0]).toMatchObject({ step: 1, percent: 5, addsNoDevices: true, capTooLate: false })
    expect(warnings[0]?.expectedLaunches).toBe(0)
  })

  test('a step the cap cannot act on in one dwell warns even when it reaches the minimum', () => {
    // 20 launches needed; 3 dwells of 1h expect 4.8 x ... use a large dwell instead: 1h dwell, one dwell expects < 5.
    const warnings = rampForecast({
      ...cuj1,
      steps: [1, 100],
      dwellMinutes: 60,
      referenceDevices: 16000,
      minSample: 20,
    })
    // 160 a day: 6.7 in one hour, 20 in three. Enough for both, so no warning.
    expect(warnings).toEqual([])
    const small = rampForecast({ ...cuj1, steps: [1, 100], dwellMinutes: 60, referenceDevices: 10000, minSample: 20 })
    expect(small[0]).toMatchObject({ capTooLate: true })
    expect(small[0]?.expectedLaunches).toBeCloseTo(12.5, 9)
  })

  test('a healthy plan has none', () => {
    expect(rampForecast({ ...cuj1, referenceDevices: 400000 })).toEqual([])
  })

  test('the estimate stops growing after a day', () => {
    const [w] = rampForecast({ ...cuj1, steps: [1, 100], dwellMinutes: 7 * 1440, referenceDevices: 1000 })
    // 1,000 devices add 10 launches a day; three 7-day dwells expect no more than the one day.
    expect(w?.expectedLaunches).toBeCloseTo(10, 9)
    expect(w?.capTooLate).toBe(false)
  })
})

describe('sentences', () => {
  const gates = {
    failure_cap: 'passed',
    failure_rate: 'passed',
    regression: 'passed',
    dwell: 'passed',
    sample: 'passed',
    rate_high: 'passed',
  } as const
  const detail = (over: Partial<RampDetail> = {}): RampDetail => ({
    n: 50,
    applied: 47,
    failed: 3,
    rate: 0.06,
    lower: 0.0206,
    upper: 0.1622,
    threshold: 0.05,
    minSample: 50,
    elapsedMinutes: 120,
    dwellMinutes: 120,
    capNow: 8,
    capAtDwell: 8,
    comparison: { releaseId: 'r13', label: 13, n: 2000, failed: 20, verdict: 'higher', points: 5 },
    gates: { ...gates },
    ...over,
  })
  const ramp = (over: Partial<Ramp> = {}): Ramp => ({
    releaseId: 'r14',
    appId: 'myapp',
    platform: 'ios',
    channel: 'production',
    frameworkId: 'f'.repeat(64),
    steps: [1, 5, 25, 100],
    step: 1,
    dwellMinutes: 120,
    threshold: 0.05,
    minSample: 50,
    referenceDevices: 16000,
    state: 'active',
    stepStartedAt: '2026-12-12T12:30:00.000Z',
    stepFrom: 1,
    reason: 'new',
    detail: detail(),
    checkedAt: '2026-12-12T13:00:00.000Z',
    endReason: null,
    createdBy: 'user:1',
    createdAt: '2026-12-12T10:00:00.000Z',
    endedBy: null,
    endedAt: null,
    ...over,
  })
  const labels = { release: 14 }

  test('one sentence per reason', () => {
    const reasons: Record<RampReason, string> = {
      new: 'Waiting for the first check, within 15 minutes.',
      dwell: 'Waiting until 14:30: each step lasts at least 2 hours.',
      sample: 'Waiting for launches: 34 of 50 on this step.',
      rate_high: 'Waiting for the failure rate to fall under 5%: 6.0% on this step (3 of 50).',
      regression:
        'This step fails more often than v13 (6.0% against 1.0%). Waiting until more launches clear it or a person acts: raise by hand or cancel.',
      paused: 'The release is paused. The ramp waits until it is unpaused.',
      failure_cap:
        'Held at 5%: 40 failed launches on this step, three times the threshold of the 53 launches expected by now. The release is paused.',
      failure_rate: 'Held at 5%: the failure rate on this step is at least 5.6%, above 5%. The release is paused.',
      moved: 'Moved to step 2 after a raise by hand. The step starts again.',
    }
    const over: Partial<Record<RampReason, Partial<Ramp>>> = {
      sample: { detail: detail({ n: 34 }) },
      failure_cap: { state: 'held', detail: detail({ failed: 40, n: 60, elapsedMinutes: 120 }) },
      failure_rate: { state: 'held', detail: detail({ lower: 0.0562 }) },
    }
    for (const [reason, sentence] of Object.entries(reasons) as [RampReason, string][]) {
      expect(rampSentence(ramp({ reason, ...over[reason] }), labels)).toBe(sentence)
    }
  })

  test('the cap sentence reads the expected launches from the frozen reference devices', () => {
    const held = ramp({
      step: 2,
      stepFrom: 5,
      state: 'held',
      reason: 'failure_cap',
      detail: detail({ failed: 40, elapsedMinutes: 120 }),
    })
    expect(rampSentence(held, labels)).toBe(
      'Held at 25%: 40 failed launches on this step, three times the threshold of the 267 launches expected by now. The release is paused.',
    )
  })

  test('a regression with no named comparison release says the previous release', () => {
    const sentence = rampSentence(ramp({ reason: 'regression', detail: detail({ comparison: null }) }), labels)
    expect(sentence).toStartWith('This step fails more often than the previous release.')
  })

  test('one sentence per end reason', () => {
    const ended: Record<RampEndReason, string> = {
      done: 'Finished at 100%.',
      cancelled: 'Ramp cancelled at 5% by Ana.',
      replaced: 'Ramp replaced by another ramp for the same framework id by Ana.',
      superseded: 'Ramp ended: a newer release reached 100%.',
      stopped: 'Ramp ended: v14 was stopped by Ana.',
    }
    for (const [endReason, sentence] of Object.entries(ended) as [RampEndReason, string][]) {
      const state = endReason === 'done' ? 'done' : 'ended'
      expect(rampSentence(ramp({ state, endReason, reason: null }), { release: 14, endedBy: 'Ana' })).toBe(sentence)
    }
    expect(rampSentence(ramp({ state: 'ended', endReason: 'stopped', reason: null }), { release: 14 })).toBe(
      'Ramp ended: v14 was stopped.',
    )
  })
})
