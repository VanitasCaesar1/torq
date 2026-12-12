import { describe, expect, test } from 'bun:test'
import { RAMP_GATES, rampCap, rampForecast, type AuditEntry, type Ramp, type RampDetail } from 'torq-protocol'
import type { Basis } from './estimates'
import {
  DWELL_PRESETS,
  endsAtNextCheck,
  formModel,
  gateRows,
  initialFields,
  isCurrent,
  livingRamp,
  nameOf,
  panelModel,
  rampTag,
  referenceDevices,
  requestOf,
  stamp,
  type FormInput,
} from './ramps'

const detail = (over: Partial<RampDetail> = {}): RampDetail => ({
  n: 34,
  applied: 34,
  failed: 0,
  rate: 0,
  lower: 0,
  upper: 0.1,
  threshold: 0.05,
  minSample: 50,
  elapsedMinutes: 80,
  dwellMinutes: 120,
  capNow: 12,
  capAtDwell: 18,
  comparison: { releaseId: 'prev', label: 13, n: 1000, failed: 10, verdict: 'same', points: 0 },
  gates: {
    failure_cap: 'passed',
    failure_rate: 'passed',
    regression: 'passed',
    dwell: 'waiting',
    sample: 'waiting',
    rate_high: 'passed',
  },
  ...over,
})

const ramp = (over: Partial<Ramp> = {}): Ramp => ({
  releaseId: 'rel-14',
  appId: 'my-app',
  platform: 'ios',
  channel: 'production',
  frameworkId: 'fw',
  steps: [1, 5, 25, 100],
  step: 1,
  dwellMinutes: 120,
  threshold: 0.05,
  minSample: 50,
  referenceDevices: 16_000,
  state: 'active',
  stepStartedAt: '2026-12-11T13:10:00.000Z',
  stepFrom: 1,
  reason: 'dwell',
  detail: detail(),
  checkedAt: '2026-12-11T14:15:00.000Z',
  endReason: null,
  createdBy: 'user:u1',
  createdAt: '2026-12-11T09:00:00.000Z',
  endedBy: null,
  endedAt: null,
  ...over,
})

const release = { id: 'rel-14', label: 14, enabled: true, paused: false, rolloutPercent: 5 }
const entry = (action: string, actor: string, over: Partial<AuditEntry> = {}): AuditEntry => ({
  id: 1,
  at: '2026-12-11T13:02:00.000Z',
  actor,
  actorName: actor.startsWith('user:') ? 'Ana' : null,
  action,
  target: 'rel-14',
  channel: 'ios/production',
  label: 14,
  detail: null,
  ...over,
})

describe('which ramps can still be acted on', () => {
  test('active and held are current; done and ended are not', () => {
    expect(isCurrent(ramp())).toBe(true)
    expect(isCurrent(ramp({ state: 'held' }))).toBe(true)
    expect(isCurrent(ramp({ state: 'done' }))).toBe(false)
    expect(isCurrent(ramp({ state: 'ended' }))).toBe(false)
    expect(isCurrent(null)).toBe(false)
  })

  test('a stopped release, or a held ramp whose release was unpaused, ends at the next check', () => {
    expect(endsAtNextCheck(ramp(), { enabled: false, paused: false })).toBe(true)
    expect(endsAtNextCheck(ramp({ state: 'held' }), { enabled: true, paused: false })).toBe(true)
    expect(endsAtNextCheck(ramp({ state: 'held' }), { enabled: true, paused: true })).toBe(false)
    expect(endsAtNextCheck(ramp(), { enabled: true, paused: false })).toBe(false)
    expect(endsAtNextCheck(ramp({ state: 'done' }), { enabled: false, paused: false })).toBe(false)
  })

  test('the actions apply to a ramp that is not on its way out', () => {
    expect(livingRamp(ramp(), { enabled: true, paused: false })).not.toBeNull()
    expect(livingRamp(ramp(), { enabled: false, paused: false })).toBeNull()
    expect(livingRamp(ramp({ state: 'ended' }), { enabled: true, paused: false })).toBeNull()
    expect(livingRamp(undefined, { enabled: true, paused: false })).toBeNull()
  })
})

describe('the gate list', () => {
  test('six rows, in the protocol’s order, each with its state and numbers', () => {
    const rows = gateRows(ramp())
    expect(rows.map((r) => r.gate)).toEqual([...RAMP_GATES])
    expect(rows.map((r) => r.state)).toEqual(['passed', 'passed', 'passed', 'waiting', 'waiting', 'passed'])
    expect(rows.find((r) => r.gate === 'dwell')?.numbers).toBe('1 h 20 min of 2 h')
    expect(rows.find((r) => r.gate === 'sample')?.numbers).toBe('34 of 50 launches')
    expect(rows.find((r) => r.gate === 'failure_cap')?.numbers).toBe(
      '0 failed, up to 12 now and 18 when the dwell ends',
    )
    expect(rows.find((r) => r.gate === 'failure_rate')?.numbers).toBe('Not judged until 50 launches (34 so far)')
    expect(rows.find((r) => r.gate === 'regression')?.numbers).toBe('0.0% against 1.0% on v13')
    expect(rows.find((r) => r.gate === 'rate_high')?.numbers).toBe('0.0% against 5.0%')
  })

  test('before the first check every row waits and has no numbers', () => {
    const rows = gateRows(ramp({ reason: 'new', detail: null, checkedAt: null }))
    expect(rows.map((r) => r.state)).toEqual(Array(6).fill('waiting'))
    expect(rows.every((r) => r.numbers === 'Not checked yet')).toBe(true)
  })

  test('the failure rate reads as a bound once the sample is big enough', () => {
    const rows = gateRows(
      ramp({ detail: detail({ n: 80, applied: 70, failed: 10, rate: 0.125, lower: 0.07, upper: 0.2 }) }),
    )
    expect(rows.find((r) => r.gate === 'failure_rate')?.numbers).toBe('At least 7.0%, limit 5.0%')
  })

  test('a step with no earlier release to compare with says so', () => {
    const rows = gateRows(ramp({ detail: detail({ comparison: null }) }))
    expect(rows.find((r) => r.gate === 'regression')?.numbers).toBe('No earlier release to compare with')
  })
})

describe('the panel', () => {
  const basis = { day: '2026-12-10', total: 10_000, releases: [] } as Basis

  test('an active ramp: the track, the sentence from the reason, the gates and the next step', () => {
    const model = panelModel({ ramp: ramp(), release, basis })
    expect(model.kind).toBe('active')
    expect(model.track?.text).toBe('Step 2 of 4')
    expect(model.track?.steps.map((s) => s.mark)).toEqual(['passed', 'current', 'next', 'next'])
    expect(model.sentence).toBe('Waiting until 15:10: each step lasts at least 2 hours.')
    expect(model.checkedClock).toBe('14:15')
    expect(model.gates).toHaveLength(6)
    // The Raise dialog's estimate: the channel's active devices times the share added, 5% to 25%.
    expect(model.next).toEqual({ percent: 25, devices: 2000 })
  })

  test('the first check has not run: no clock, and the wait for it', () => {
    const model = panelModel({
      ramp: ramp({ step: 0, reason: 'new', detail: null, checkedAt: null }),
      release,
      basis,
    })
    expect(model.sentence).toBe('Waiting for the first check, within 15 minutes.')
    expect(model.checkedClock).toBeNull()
  })

  test.each([
    ['sample', 'Waiting for launches: 34 of 50 on this step.'],
    ['paused', 'The release is paused. The ramp waits until it is unpaused.'],
  ] as const)('a wait for %s', (reason, text) => {
    expect(panelModel({ ramp: ramp({ reason }), release, basis }).sentence).toBe(text)
  })

  test('a point rate above the threshold waits, with its numbers', () => {
    const d = detail({ n: 50, applied: 47, failed: 3, rate: 0.06 })
    const model = panelModel({ ramp: ramp({ reason: 'rate_high', detail: d }), release, basis })
    expect(model.sentence).toBe('Waiting for the failure rate to fall under 5%: 6.0% on this step (3 of 50).')
  })

  test('a regression waits, and says what to do', () => {
    const d = detail({ n: 50, failed: 3, rate: 0.06 })
    const model = panelModel({ ramp: ramp({ reason: 'regression', detail: d }), release, basis })
    expect(model.sentence).toBe(
      'This step fails more often than v13 (6.0% against 1.0%). Waiting until more launches clear it or a person acts: raise by hand or cancel.',
    )
  })

  test('a held ramp is critical, has the hold’s sentence and no next step', () => {
    const d = detail({ n: 80, failed: 10, rate: 0.125, lower: 0.056, upper: 0.2 })
    const model = panelModel({
      ramp: ramp({ state: 'held', reason: 'failure_rate', detail: d }),
      release: { ...release, paused: true },
      basis,
    })
    expect(model.kind).toBe('held')
    expect(model.sentence).toBe(
      'Held at 5%: the failure rate on this step is at least 5.6%, above 5%. The release is paused.',
    )
    expect(model.next).toBeNull()
  })

  test('waiting to end: after a stop, and after an unpause of a held ramp', () => {
    const stopped = panelModel({ ramp: ramp(), release: { ...release, enabled: false }, basis })
    expect(stopped.kind).toBe('ending')
    expect(stopped.sentence).toBe('The ramp ends at the next check.')
    expect(stopped.gates).toEqual([])
    const unpaused = panelModel({ ramp: ramp({ state: 'held', reason: 'failure_rate' }), release, basis })
    expect(unpaused.kind).toBe('ending')
    expect(unpaused.sentence).toBe('The ramp ends at the next check.')
  })

  test('done: one line with the day and time', () => {
    const model = panelModel({
      ramp: ramp({
        state: 'done',
        step: 3,
        endReason: 'done',
        endedAt: '2026-12-11T07:00:00.000Z',
        reason: null,
        detail: null,
      }),
      release,
      basis,
    })
    expect(model.kind).toBe('finished')
    expect(model.sentence).toBe('Ramp finished at 100% on 11 Dec, 07:00')
    expect(model.track).toBeNull()
    expect(model.gates).toEqual([])
  })

  test('cancelled by a person, with the name from the audit row', () => {
    const entries = [entry('ramp.ended', 'user:u1')]
    const model = panelModel({
      ramp: ramp({ state: 'ended', endReason: 'cancelled', endedBy: 'user:u1', endedAt: '2026-12-11T13:02:00.000Z' }),
      release,
      basis,
      entries,
    })
    expect(model.kind).toBe('ended')
    expect(model.sentence).toBe('Ramp cancelled by Ana on 11 Dec, 13:02')
  })

  test('cancelled because a person unpaused a held release: the ramp check wrote the end', () => {
    const entries = [
      entry('ramp.ended', 'guard', { detail: { cause: 'cancelled', by: 'user:u1' } }),
      entry('release.unpaused', 'user:u1'),
    ]
    const model = panelModel({
      ramp: ramp({ state: 'ended', endReason: 'cancelled', endedBy: 'user:u1', endedAt: '2026-12-11T13:15:00.000Z' }),
      release,
      basis,
      entries,
    })
    expect(model.sentence).toBe('Ramp cancelled: v14 was unpaused by Ana')
  })

  test('ended because the release was stopped', () => {
    const entries = [entry('release.stopped', 'user:u1')]
    const model = panelModel({
      ramp: ramp({ state: 'ended', endReason: 'stopped', endedBy: 'user:u1', endedAt: '2026-12-11T13:15:00.000Z' }),
      release,
      basis,
      entries,
    })
    expect(model.sentence).toBe('Ramp ended: v14 was stopped by Ana')
  })

  test('the people who ended it are named from what the page holds, never invented', () => {
    expect(nameOf('user:u1', [entry('release.stopped', 'user:u1')])).toBe('Ana')
    expect(nameOf('user:u2', [entry('release.stopped', 'user:u1')])).toBeNull()
    expect(nameOf('user:u2', [], { id: 'u2', name: 'Sam' })).toBe('Sam')
    expect(nameOf('admin-token', [])).toBe('Admin token')
    expect(nameOf('guard', [])).toBeNull()
    expect(nameOf(null, [])).toBeNull()
  })

  test('replaced and superseded say so', () => {
    const base = { state: 'ended', endedAt: '2026-12-11T13:02:00.000Z' } as const
    expect(panelModel({ ramp: ramp({ ...base, endReason: 'replaced' }), release, basis }).sentence).toBe(
      'Ramp replaced by another ramp for the same framework id on 11 Dec, 13:02',
    )
    expect(panelModel({ ramp: ramp({ ...base, endReason: 'superseded' }), release, basis }).sentence).toBe(
      'Ramp ended: a newer release reached 100% on 11 Dec, 13:02',
    )
  })

  test('the times are UTC', () => {
    expect(stamp('2026-12-11T23:59:00.000Z')).toBe('11 Dec, 23:59')
  })
})

describe('the channel tag', () => {
  test('"ramp 2/4" while active, "ramp held" while held, nothing once done or ended', () => {
    expect(rampTag(ramp())).toBe('ramp 2/4')
    expect(rampTag(ramp({ state: 'held' }))).toBe('ramp held')
    expect(rampTag(ramp({ state: 'done' }))).toBeNull()
    expect(rampTag(ramp({ state: 'ended' }))).toBeNull()
    expect(rampTag(null)).toBeNull()
  })
})

describe('the Set up and Edit dialog', () => {
  const reference = { devices: 16_000, threshold: 0.05, minSample: 50 }
  const rolling = { rolloutPercent: 0, everRun: false }
  const fields = (over: Partial<FormInput> = {}): FormInput => ({
    stepsText: '1, 5, 25, 100',
    dwellText: '2',
    minText: '',
    ...over,
  })
  const model = (over: Partial<FormInput> = {}, release = rolling, ref = reference) =>
    formModel({ fields: fields(over), release, reference: ref, basis: null })

  test('a plan the CLI accepts is valid, and Start can send it', () => {
    const m = model()
    expect(m.valid).toBe(true)
    expect(m.steps).toEqual([1, 5, 25, 100])
    expect(m.dwellMinutes).toBe(120)
    expect(requestOf(m, fields(), false)).toEqual({ steps: [1, 5, 25, 100], dwellMinutes: 120 })
    expect(requestOf(model({ minText: '80' }), fields({ minText: '80' }), true)).toEqual({
      steps: [1, 5, 25, 100],
      dwellMinutes: 120,
      minSample: 80,
      replace: true,
    })
  })

  test('steps are refused with the CLI’s own words', () => {
    expect(model({ stepsText: '5, 5, 100' }).problems.steps).toBe('Steps must rise: each one above the one before.')
    expect(model({ stepsText: '5' }).problems.steps).toBe('A ramp needs 2 to 10 steps, not 1.')
    expect(model({ stepsText: '5, 120' }).problems.steps).toBe('Each step must be a whole percent from 1 to 100.')
    expect(model({ stepsText: '5, x' }).problems.steps).toBe(
      'Steps must be whole percents separated by commas, such as 1,5,25,100.',
    )
    expect(model({ stepsText: '1, 2.5, 100' }).problems.steps).toBe('Steps must be whole percents, such as 1,5,25,100.')
    expect(model({ stepsText: '5, 25%, 100%' }).valid).toBe(true)
    expect(model({ stepsText: '' }).problems.steps).toBeNull()
    expect(model({ stepsText: '' }).valid).toBe(false)
  })

  test('the last step must be above where the release is', () => {
    const m = model({ stepsText: '5, 25' }, { rolloutPercent: 25, everRun: true })
    expect(m.problems.steps).toBe('The last step must be above the current 25%.')
    expect(m.valid).toBe(false)
  })

  test('the dwell is whole hours from 1 to 168, and the minimum is 20 to 1,000,000 launches', () => {
    expect(model({ dwellText: '0' }).problems.dwell).toBe('The dwell must be whole hours, from 1 to 168.')
    expect(model({ dwellText: '169' }).problems.dwell).toBe('The dwell must be whole hours, from 1 to 168.')
    expect(model({ dwellText: '1.5' }).problems.dwell).toBe('The dwell must be whole hours, from 1 to 168.')
    expect(model({ dwellText: '168' }).dwellMinutes).toBe(168 * 60)
    for (const hours of DWELL_PRESETS) expect(model({ dwellText: String(hours) }).valid).toBe(true)
    expect(model({ minText: '19' }).problems.minSample).toBe(
      'Minimum launches must be a whole number from 20 to 1,000,000.',
    )
    expect(model({ minText: '20' }).valid).toBe(true)
    expect(model({ minText: '1000001' }).valid).toBe(false)
  })

  test('the caps and the forecast are the protocol’s, and change as the fields change', () => {
    const m = model({ dwellText: '6' })
    expect(m.caps).toEqual(
      [1, 5, 25, 100].map((percent, i) => ({
        percent,
        cap: rampCap({
          referenceDevices: 16_000,
          fromPercent: i === 0 ? 0 : ([1, 5, 25, 100][i - 1] as number),
          percent,
          threshold: 0.05,
          elapsedMinutes: 360,
        }),
      })),
    )
    expect(m.warnings).toEqual(
      rampForecast({
        steps: [1, 5, 25, 100],
        startPercent: 0,
        dwellMinutes: 360,
        minSample: 50,
        referenceDevices: 16_000,
      }),
    )
    // Fewer devices stall the first step.
    const small = model({}, rolling, { ...reference, devices: 200 })
    expect(small.warnings.length).toBeGreaterThan(0)
    expect(small.warnings[0]?.percent).toBe(1)
    // A longer dwell raises every cap.
    expect(model({ dwellText: '24' }).caps[1]!.cap).toBeGreaterThan(model({ dwellText: '2' }).caps[1]!.cap)
  })

  test('a step at the release’s own percent adds no devices', () => {
    const m = model({ stepsText: '25, 50, 100' }, { rolloutPercent: 25, everRun: true })
    expect(m.warnings.find((w) => w.step === 1)?.addsNoDevices).toBe(true)
  })

  test('the placement: below the first step the release is raised, otherwise it stays on its step (R8)', () => {
    const raised = model({ stepsText: '10, 50, 100' }, { rolloutPercent: 5, everRun: true })
    expect(raised.placement).toEqual({ step: 0, percent: 10, raiseTo: 10 })
    expect(raised.raise).toEqual({ to: 10, devices: null })
    const stays = model({ stepsText: '5, 25, 100' }, { rolloutPercent: 25, everRun: true })
    expect(stays.placement).toEqual({ step: 1, percent: 25, raiseTo: null })
    expect(stays.raise).toBeNull()
  })

  test('the first step of a release nobody has run counts from 0, one that has been run from its percent', () => {
    const fresh = model({ stepsText: '10, 50, 100' }, { rolloutPercent: 10, everRun: false })
    const run = model({ stepsText: '10, 50, 100' }, { rolloutPercent: 10, everRun: true })
    expect(fresh.caps[0]!.cap).toBeGreaterThan(run.caps[0]!.cap)
  })

  test('an edit opens with the ramp’s values', () => {
    expect(initialFields(ramp({ steps: [5, 25, 100], dwellMinutes: 360, minSample: 80 }))).toEqual({
      stepsText: '5, 25, 100',
      dwellText: '6',
      minText: '80',
    })
    expect(initialFields(null)).toEqual({ stepsText: '1, 5, 25, 100', dwellText: '24', minText: '' })
  })

  test('the dialog’s estimate of the devices on a build: its enabled releases, else the channel', () => {
    const item = (id: string, frameworkId: string, adoption: number, enabled = true) =>
      ({ id, frameworkId, enabled, summary: { adoptionPercent: adoption } }) as unknown as Basis['releases'][number]
    const basis = {
      day: '2026-12-10',
      total: 10_000,
      releases: [item('a', 'fw', 30), item('b', 'fw', 20), item('c', 'other', 50), item('d', 'fw', 10, false)],
    } as Basis
    expect(referenceDevices(basis, { frameworkId: 'fw' })).toBe(5000)
    expect(referenceDevices(basis, { frameworkId: 'new' })).toBe(10_000)
  })
})
