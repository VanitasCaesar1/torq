import type { PutRampResponse } from 'torq-protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { dryRunResponse, decide, runChecks } from '../src/checks/run'
import { RAMPS_SQL, evaluateRamps, rampStatements, rampsBinds, type RampReadRow } from '../src/checks/ramp'
import { previousRelease, rollBack, type ReleaseRow } from '../src/releases'
import { auditRows, clearChecks, counts, itemOf, release, run, type SeedRelease } from './checks-helpers'
import { FRAMEWORK, daysAgo, freshApp, patchRelease } from './helpers'
import { target } from './notify-helpers'
import {
  OTHER_FRAMEWORK,
  actionsOf,
  activeOn,
  cancel,
  dash,
  hold,
  ok,
  racing,
  resume,
  setting,
  startRamp,
  stateOf,
} from './ramps-helpers'
import { env, runScheduled } from './target'

// The ramp check (guarded-rollouts.md, PR 4): when it advances, waits, holds and ends a ramp, what it tells the inbox,
// and what it leaves alone when a person gets there first. `runScheduled(at)` runs the checks at a fixed time, so the
// dwell is measured from a clock the test owns.

const T0 = new Date()
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000)

beforeEach(async () => {
  await clearChecks()
  await env.DB.batch(['ramps', 'experiments'].map((table) => env.DB.prepare(`DELETE FROM ${table}`)))
})

// A run that failed would leave its ramps as they were, which most tests below would read as "nothing happened".
afterEach(async () => {
  const failed = await env.DB.prepare('SELECT error FROM check_runs WHERE ok = 0').all<{ error: string }>()
  expect(failed.results).toEqual([])
})

interface Begin {
  app?: string
  percent?: number
  steps?: number[]
  dwell?: number
  minSample?: number
  /** Active devices yesterday, the reference devices `A`. Default 100,000: a cap far above what a test fails. */
  devices?: number
  /** The previous release's counts (14 days), when it has some. */
  previous?: { applied: number; failed: number }
  paused?: boolean
}

/** A release with a ramp started at `at(0)`. */
async function begin(options: Begin = {}) {
  const app = options.app ?? freshApp()
  let previous: string | undefined
  if (options.previous) {
    previous = await release({ appId: app })
    await counts(previous, options.previous)
  }
  const id = await release({ appId: app, percent: options.percent ?? 1 })
  if ((options.devices ?? 100_000) > 0) await activeOn(daysAgo(1), id, options.devices ?? 100_000)
  const body: Record<string, unknown> = { steps: options.steps ?? [10, 50, 100], dwellMinutes: options.dwell ?? 60 }
  if (options.minSample) body.minSample = options.minSample
  await ok<PutRampResponse>(await startRamp(id, body, { at: at(0) }))
  if (options.paused) await env.DB.prepare('UPDATE releases SET paused = 1 WHERE id = ?').bind(id).run()
  return { app, id, previous }
}

/** Launches on the current step: `counts` dates them yesterday, which the step window counts. */
const launches = (id: string, applied: number, failed = 0) => counts(id, { applied, failed })

interface Stored {
  state: string
  reason: string | null
  step: number
  step_from: number
  op: string
  detail: string | null
  checked_at: string | null
  step_started_at: string
  end_reason: string | null
  ended_by: string | null
  base_applied: number
  base_failed: number
}

const ramp = async (id: string) =>
  (await env.DB.prepare('SELECT * FROM ramps WHERE release_id = ?').bind(id).first<Stored>()) as Stored
const detailOf = async (id: string) => JSON.parse((await ramp(id)).detail as string)
const guardRows = async (...actions: string[]) => (await auditRows(...actions)).filter((row) => row.actor === 'guard')
const outboxOf = async (fingerprint: string) =>
  (
    await env.DB.prepare('SELECT o.id FROM outbox o JOIN items i ON i.id = o.item_id WHERE i.fingerprint = ?')
      .bind(fingerprint)
      .all()
  ).results.length

describe('advance', () => {
  it('moves on only when every gate passes, writes a guard row, and cannot move twice in a row', async () => {
    const { id } = await begin()
    await launches(id, 10)
    await runScheduled(at(15))
    expect(await ramp(id)).toMatchObject({
      reason: 'dwell',
      step: 0,
      state: 'active',
      checked_at: at(15).toISOString(),
    })

    await launches(id, 39)
    await runScheduled(at(60))
    expect(await ramp(id)).toMatchObject({ reason: 'sample', step: 0 })
    expect((await stateOf(id)).rollout_percent).toBe(10)

    await launches(id, 1)
    await runScheduled(at(75))
    expect(await ramp(id)).toMatchObject({
      step: 1,
      state: 'active',
      reason: 'new',
      step_from: 10,
      step_started_at: at(75).toISOString(),
      detail: null,
      checked_at: null,
      base_applied: 50,
      base_failed: 0,
    })
    expect((await stateOf(id)).rollout_percent).toBe(50)
    const raised = await guardRows('release.rollout')
    expect(raised).toHaveLength(1)
    expect(raised[0]).toMatchObject({ target: id, detail: { from: 10, to: 50, ramp: { step: 2, of: 3 } } })

    // Five minutes later: the new step's dwell has just begun, and its launches are the ones since it began.
    await launches(id, 5)
    await runScheduled(at(80))
    expect(await ramp(id)).toMatchObject({ step: 1, reason: 'dwell' })
    expect((await detailOf(id)).n).toBe(5)
    expect(await guardRows('release.rollout')).toHaveLength(1)

    // The last advance raises to 100 and ends the ramp.
    await launches(id, 45)
    await runScheduled(at(135))
    expect(await ramp(id)).toMatchObject({
      state: 'done',
      end_reason: 'done',
      step: 2,
      reason: null,
      ended_by: 'guard',
    })
    expect((await stateOf(id)).rollout_percent).toBe(100)
    expect((await guardRows('release.rollout')).map((r) => r.detail)).toEqual([
      { from: 10, to: 50, ramp: { step: 2, of: 3 } },
      { from: 50, to: 100, ramp: { step: 3, of: 3 } },
    ])
    expect(await guardRows('ramp.done')).toEqual([expect.objectContaining({ target: id, detail: { percent: 100 } })])
  })
})

describe('waits', () => {
  it('waits on a rate at or over the threshold with no comparison release, and advances under it', async () => {
    const waits = await begin()
    await launches(waits.id, 47, 3)
    const goes = await begin()
    await launches(goes.id, 48, 2)
    await runScheduled(at(60))
    expect(await ramp(waits.id)).toMatchObject({ state: 'active', reason: 'rate_high', step: 0 })
    expect(await ramp(goes.id)).toMatchObject({ state: 'active', reason: 'new', step: 1 })
    expect((await stateOf(waits.id)).rollout_percent).toBe(10)
    expect((await stateOf(goes.id)).rollout_percent).toBe(50)
    expect((await detailOf(waits.id)).gates).toEqual({
      failure_cap: 'passed',
      failure_rate: 'passed',
      regression: 'passed',
      dwell: 'passed',
      sample: 'passed',
      rate_high: 'waiting',
    })
  })

  it('waits on a regression against the comparison release without pausing, and advances when it is the same', async () => {
    const waits = await begin({ previous: { applied: 1980, failed: 20 } })
    await launches(waits.id, 45, 5)
    const goes = await begin({ previous: { applied: 1980, failed: 20 } })
    await launches(goes.id, 48, 2)
    await runScheduled(at(60))
    expect(await ramp(waits.id)).toMatchObject({ state: 'active', reason: 'regression', step: 0 })
    expect((await stateOf(waits.id)).paused).toBe(0)
    expect(await guardRows('release.paused')).toEqual([])
    expect((await detailOf(waits.id)).comparison).toMatchObject({
      releaseId: waits.previous,
      n: 2000,
      failed: 20,
      verdict: 'higher',
    })
    expect(await ramp(goes.id)).toMatchObject({ reason: 'new', step: 1 })
  })
})

describe('the reminder', () => {
  it('opens ramp_waiting a day after the dwell ended, without a message, and resolves after an advance and two runs', async () => {
    await target()
    // Healthy at 4% (2 of 50), but higher than a clean comparison release: the ramp waits on `regression`.
    const { app, id } = await begin({ previous: { applied: 2000, failed: 0 } })
    await launches(id, 48, 2)
    await runScheduled(at(60 + 24 * 60 - 1))
    expect(await ramp(id)).toMatchObject({ reason: 'regression' })
    expect(await itemOf(`ramp_waiting:${id}`)).toBeNull()

    await runScheduled(at(60 + 24 * 60))
    const reminder = await itemOf(`ramp_waiting:${id}`)
    expect(reminder).toMatchObject({ kind: 'ramp_waiting', severity: 'reminder', state: 'open', acted_by: 'guard' })
    expect(reminder?.app_id).toBe(app)
    expect(await outboxOf(`ramp_waiting:${id}`)).toBe(0)
    // `rollout_waiting` would be true of this release (healthy, 25 hours at 10%), but its ramp raises it.
    expect(await itemOf(`rollout_waiting:${id}`)).toBeNull()

    // The release is healthy enough to clear the regression: the next run advances, and two more runs resolve the item.
    await launches(id, 2000)
    await runScheduled(at(60 + 24 * 60 + 15))
    expect(await ramp(id)).toMatchObject({ step: 1 })
    expect((await itemOf(`ramp_waiting:${id}`))?.state).toBe('open')
    await runScheduled(at(60 + 24 * 60 + 30))
    expect((await itemOf(`ramp_waiting:${id}`))?.state).toBe('resolved')
  })

  it('leaves rollout_waiting to a release without a ramp', async () => {
    const { id } = await begin({ previous: { applied: 2000, failed: 0 } })
    await launches(id, 48, 2)
    await runScheduled(at(60 + 24 * 60))
    expect(await itemOf(`rollout_waiting:${id}`)).toBeNull()
    await ok(await cancel(id, { at: at(60 + 24 * 60) }))
    await runScheduled(at(60 + 24 * 60 + 15))
    expect(await itemOf(`rollout_waiting:${id}`)).toMatchObject({ kind: 'rollout_waiting' })
  })
})

describe('step counts', () => {
  it('counts events dated yesterday posted after the step started, and not earlier ones, rows of 1999 and 2099, or incompatible', async () => {
    const app = freshApp()
    const id = await release({ appId: app, percent: 1 })
    await activeOn(daysAgo(1), id, 100_000)
    // Before the step: in the baseline, not in the step.
    await counts(id, { applied: 100, failed: 10, incompatible: 7 })
    await ok(await startRamp(id, { steps: [10, 50, 100], dwellMinutes: 60 }, { at: at(0) }))
    await counts(id, { applied: 30, failed: 1, incompatible: 500 })
    for (const day of ['1999-01-01', '2099-01-01']) {
      for (const [event, reason] of [
        ['applied', ''],
        ['failed', 'js_error'],
      ]) {
        await env.DB.prepare('INSERT INTO stats (release_id, day, event, reason, count) VALUES (?, ?, ?, ?, 900)')
          .bind(id, day, event, reason)
          .run()
      }
    }
    await runScheduled(at(15))
    expect(await detailOf(id)).toMatchObject({ n: 31, applied: 30, failed: 1 })
  })

  it('moves neither the rate nor the cap with incompatible failures', async () => {
    const { id } = await begin({ devices: 0 })
    await launches(id, 50)
    await counts(id, { incompatible: 5000 })
    await runScheduled(at(60))
    expect(await ramp(id)).toMatchObject({ state: 'active', step: 1 })
    expect(await guardRows('release.paused')).toEqual([])
  })
})

describe('holds', () => {
  it('holds 6 of 50 on failure_rate: one pause, a ramp_held item by guard and its outbox row in the same run', async () => {
    await target()
    const { app, id } = await begin({ previous: { applied: 1980, failed: 20 } })
    await launches(id, 44, 6)
    await runScheduled(at(15))
    expect(await ramp(id)).toMatchObject({ state: 'held', reason: 'failure_rate', step: 0 })
    expect((await stateOf(id)).paused).toBe(1)
    expect((await stateOf(id)).rollout_percent).toBe(10)
    expect(await guardRows('release.paused')).toEqual([
      expect.objectContaining({ target: id, detail: { percent: 10 } }),
    ])
    const held = await guardRows('ramp.held')
    expect(held).toHaveLength(1)
    expect(held[0]?.detail).toMatchObject({ reason: 'failure_rate', step: 1, percent: 10, n: 50, failed: 6 })

    const item = await itemOf(`ramp_held:${id}`)
    expect(item).toMatchObject({ kind: 'ramp_held', severity: 'alert', state: 'open', acted_by: 'guard', app_id: app })
    expect(item?.title).toBe('Ramp held at 10% (step 1 of 3)')
    expect(await outboxOf(`ramp_held:${id}`)).toBe(1)
    expect((await auditRows('item.opened')).filter((r) => r.actor === 'guard')).toHaveLength(1)
    // The other checks keep their own alerts beside it.
    expect(await itemOf(`failure_rate:${id}`)).toMatchObject({ state: 'open' })
    expect(await itemOf(`regression:${id}`)).toMatchObject({ state: 'open' })

    // A later run refreshes the item and the numbers, and writes no second pause or hold.
    await launches(id, 20, 4)
    await runScheduled(at(30))
    expect(await guardRows('release.paused')).toHaveLength(1)
    expect(await guardRows('ramp.held')).toHaveLength(1)
    expect((await detailOf(id)).failed).toBe(10)
    expect(await outboxOf(`ramp_held:${id}`)).toBe(1)
  })

  it('writes the check pause, not its own, when auto-pause got there first in the run, and still holds the ramp', async () => {
    await setting('failure_rate', { autoPause: true })
    const { id } = await begin()
    await launches(id, 44, 6)
    await runScheduled(at(15))
    expect(await ramp(id)).toMatchObject({ state: 'held', reason: 'failure_rate' })
    const paused = await auditRows('release.paused')
    expect(paused).toEqual([expect.objectContaining({ actor: 'check:failure_rate', target: id })])
    expect(await guardRows('ramp.held')).toHaveLength(1)
    expect(await itemOf(`ramp_held:${id}`)).toMatchObject({ state: 'open' })
  })

  it('holds a release that fails 5 launches at a rate that would not trip the rate gate', async () => {
    const { id } = await begin({ devices: 0 })
    await launches(id, 45, 5)
    await runScheduled(at(15))
    // 5 of 50 is 10%, lower bound 4.35%: under the threshold, so only the cap (floor 5) can hold it.
    expect(await ramp(id)).toMatchObject({ state: 'held', reason: 'failure_cap' })
  })

  it('leaves no ramp_held item or message for a hold a cancel beat to the write', async () => {
    await target()
    const { id } = await begin()
    await launches(id, 44, 6)
    const raced = racing(async () => void (await cancel(id, { at: at(14) })))
    await run(at(15), {}, { DB: raced })
    expect(await ramp(id)).toMatchObject({ state: 'ended', end_reason: 'cancelled' })
    expect(await itemOf(`ramp_held:${id}`)).toBeNull()
    expect(await outboxOf(`ramp_held:${id}`)).toBe(0)
    expect(await guardRows('release.paused')).toEqual([])
    expect(await guardRows('ramp.held')).toEqual([])
    expect((await stateOf(id)).paused).toBe(0)
  })

  it('leaves no ramp_held item or message for a refresh a resume beat to the write', async () => {
    await target()
    const { id } = await begin()
    // Held without an item (as a hold of an older run whose item was resolved), the release paused.
    await hold(id)
    await env.DB.prepare('UPDATE releases SET paused = 1 WHERE id = ?').bind(id).run()
    const raced = racing(async () => void (await resume(id, { at: at(14) })))
    await run(at(15), {}, { DB: raced })
    expect(await ramp(id)).toMatchObject({ state: 'active', reason: 'new' })
    expect(await itemOf(`ramp_held:${id}`)).toBeNull()
    expect(await outboxOf(`ramp_held:${id}`)).toBe(0)
  })
})

describe('leaving a hold', () => {
  /** A held ramp with its item, on a release that is paused. */
  async function held(options: Begin = {}) {
    const made = await begin(options)
    await launches(made.id, 44, 6)
    await runScheduled(at(15))
    expect((await ramp(made.id)).state).toBe('held')
    return made
  }

  it('resolves the item on Resume, keeps the failure_rate alert, advances a healthy step and sends a second hold', async () => {
    await target()
    const { id } = await held()
    expect(await outboxOf(`ramp_held:${id}`)).toBe(1)
    await ok(await resume(id, { at: at(20) }))
    expect((await itemOf(`ramp_held:${id}`))?.state).toBe('resolved')
    expect((await itemOf(`failure_rate:${id}`))?.state).toBe('open')
    expect((await stateOf(id)).paused).toBe(0)

    await launches(id, 50)
    await runScheduled(at(85))
    expect(await ramp(id)).toMatchObject({ step: 1, state: 'active' })
    expect((await stateOf(id)).rollout_percent).toBe(50)

    await launches(id, 44, 6)
    await runScheduled(at(100))
    expect(await ramp(id)).toMatchObject({ state: 'held', step: 1 })
    // Sent in that run: the item is marked at its time. (The outbox count is not asserted: where the target cannot be
    // reached, as on the Bun target, the first message is still waiting and a second row is not made beside it.)
    expect(await itemOf(`ramp_held:${id}`)).toMatchObject({ state: 'open', last_notified_at: at(100).toISOString() })
  })

  const ends: [string, (id: string, app: string) => Promise<unknown>][] = [
    ['unpause by hand', (id) => dash('PATCH', `/v1/dash/releases/${id}`, { paused: false }, { at: at(20) })],
    ['re-enable', (id) => dash('PATCH', `/v1/dash/releases/${id}`, { enabled: true }, { at: at(20) })],
    [
      'rollback to the release',
      (id, app) =>
        rollBack(env.DB, 'user:rolled', at(20), { appId: app, platform: 'ios', channel: 'production' }, { to: id }),
    ],
  ]
  for (const [name, act] of ends) {
    it(`ends a held ramp as cancelled after ${name}, naming the person, and resolves the item after two clean runs`, async () => {
      const { id, app } = await held()
      await act(id, app)
      const actor = (
        await env.DB.prepare(
          "SELECT actor FROM audit WHERE target = ? AND action IN ('release.unpaused', 'release.enabled', 'release.rollback') ORDER BY id DESC",
        )
          .bind(id)
          .first<{ actor: string }>()
      )?.actor
      expect(actor).toBeTruthy()
      await runScheduled(at(30))
      expect(await ramp(id)).toMatchObject({ state: 'ended', end_reason: 'cancelled', ended_by: actor })
      expect((await guardRows('ramp.ended'))[0]?.detail).toMatchObject({ cause: 'cancelled', by: actor })
      expect((await stateOf(id)).rollout_percent).toBe(10)
      // The item stays through one clean run and is resolved by the second.
      expect((await itemOf(`ramp_held:${id}`))?.state).toBe('open')
      await runScheduled(at(45))
      expect(await itemOf(`ramp_held:${id}`)).toMatchObject({ state: 'resolved', acted_by: 'guard' })
    })
  }
})

describe('the failure cap', () => {
  it('holds a release failing every launch under ten times as many forged applied events, at its fifth failure', async () => {
    const { id } = await begin({ devices: 16_000, steps: [1, 5, 25, 100], percent: 1 })
    await launches(id, 40, 4)
    await runScheduled(at(15))
    expect(await ramp(id)).toMatchObject({ state: 'active' })
    await launches(id, 10, 1)
    await runScheduled(at(30))
    expect(await ramp(id)).toMatchObject({ state: 'held', reason: 'failure_cap' })
    expect(await guardRows('ramp.held')).toEqual([
      expect.objectContaining({ detail: expect.objectContaining({ reason: 'failure_cap', failed: 5, cap: 5 }) }),
    ])
  })

  /** A ramp row as `RAMPS_SQL` reads it, for the pure rules. */
  const row = (over: Partial<RampReadRow> = {}): RampReadRow => ({
    release_id: 'r1',
    app_id: 'app',
    platform: 'ios',
    channel: 'production',
    framework_id: FRAMEWORK,
    steps: '[1,5,25,100]',
    step: 0,
    dwell_minutes: 120,
    threshold: 0.05,
    min_sample: 50,
    reference_devices: 400_000,
    state: 'active',
    step_started_at: T0.toISOString(),
    step_from: 0,
    base_applied: 0,
    base_failed: 0,
    reason: 'new',
    detail: null,
    checked_at: null,
    op: 'op',
    created_by: 'user:a',
    created_at: T0.toISOString(),
    seq: 1,
    label: 1,
    enabled: 1,
    paused: 0,
    rollout_percent: 1,
    release_created_at: at(-1000).toISOString(),
    experiment_id: null,
    arm_running: 0,
    superseded: 0,
    total_applied: 0,
    total_failed: 0,
    comparison_id: null,
    comparison_label: null,
    comparison_applied: 0,
    comparison_failed: 0,
    stopped_by: null,
    stopped_at: null,
    unpaused_by: null,
    ...over,
  })
  const capAt = (minutes: number, over: Partial<RampReadRow> = {}) =>
    evaluateRamps({ ramps: [row(over)], now: at(minutes) })[0]?.detail.capNow

  it('grows with time for a day, stops growing, and never changes with the counts', () => {
    // A = 400,000 and a step that adds 1 point: 4,000 launches a day, 15% of them is 600.
    expect(capAt(0)).toBe(5)
    expect(capAt(12 * 60)).toBe(300)
    expect(capAt(24 * 60)).toBe(600)
    expect(capAt(48 * 60)).toBe(600)
    expect(capAt(7 * 24 * 60)).toBe(600)
    for (const counted of [{}, { total_applied: 100_000 }, { total_applied: 5, total_failed: 4 }]) {
      expect(capAt(12 * 60, counted)).toBe(300)
    }
  })
})

describe('the comparison release', () => {
  const comparisonOf = async (id: string) => {
    const { results } = await env.DB.prepare(RAMPS_SQL)
      .bind(...rampsBinds(new Date()))
      .all<RampReadRow>()
    return results.find((r) => r.release_id === id)?.comparison_id ?? null
  }
  /** A current ramp row planted directly, so any release can be asked about; removed by `unplant`. */
  const plant = (r: ReleaseRow) =>
    env.DB.prepare(
      `INSERT INTO ramps (release_id, app_id, platform, channel, framework_id, steps, step, dwell_minutes, threshold,
         min_sample, reference_devices, state, step_started_at, step_from, base_applied, base_failed, op, created_by,
         created_at) VALUES (?, ?, ?, ?, ?, '[10,100]', 0, 60, 0.05, 50, 0, 'active', ?, 0, 0, 0, 'op', 'user:a', ?)`,
    )
      .bind(r.id, r.app_id, r.platform, r.channel, r.framework_id, at(0).toISOString(), at(0).toISOString())
      .run()
  const unplant = (id: string) => env.DB.prepare('DELETE FROM ramps WHERE release_id = ?').bind(id).run()

  it('is the previous release, paused or not, and never a stopped one', async () => {
    const app = freshApp()
    const live = await release({ appId: app })
    const paused = await release({ appId: app, paused: true })
    await release({ appId: app, enabled: false })
    const mine = await release({ appId: app, percent: 5 })
    await ok(await startRamp(mine, { steps: [10, 100] }, { at: at(0) }))
    expect(await comparisonOf(mine)).toBe(paused)
    await env.DB.prepare('UPDATE releases SET paused = 0 WHERE id = ?').bind(paused).run()
    await env.DB.prepare('UPDATE releases SET enabled = 0 WHERE id = ?').bind(paused).run()
    expect(await comparisonOf(mine)).toBe(live)
  })

  const allRows = async (app: string) =>
    (await env.DB.prepare('SELECT * FROM releases WHERE app_id = ? ORDER BY seq').bind(app).all<ReleaseRow>()).results

  it('equals previousRelease on the rows of the previous-release case of console-read.test.ts', async () => {
    const app = freshApp()
    const plan: Partial<SeedRelease>[] = [
      {},
      { paused: true },
      { enabled: false },
      { frameworkId: 'c'.repeat(64) },
      { enabled: false, paused: true },
      {},
      { paused: true, percent: 10 },
      { enabled: false },
      { platform: 'android' },
      {},
    ]
    for (const options of plan) await release({ appId: app, ...options })
    for (const row of await allRows(app)) {
      await plant(row)
      expect(await comparisonOf(row.id), `previous of seq ${row.seq}`).toBe(
        (await previousRelease(env.DB, row))?.id ?? null,
      )
      await unplant(row.id)
    }
  })

  it('skips the arms of its own experiment, as previousRelease does', async () => {
    const app = freshApp()
    const ids: string[] = []
    for (const options of [
      {},
      {},
      {},
      {},
      { enabled: false },
      {},
      {},
      { paused: true },
      {},
    ] as Partial<SeedRelease>[]) {
      ids.push(await release({ appId: app, ...options }))
    }
    const mark = (experiment: string, ...indexes: number[]) =>
      Promise.all(
        indexes.map((i) =>
          env.DB.prepare('UPDATE releases SET experiment_id = ? WHERE id = ?')
            .bind(experiment, ids[i] as string)
            .run(),
        ),
      )
    await mark('x1', 1, 2, 3)
    await mark('x2', 6, 7)
    for (const row of await allRows(app)) {
      await plant(row)
      expect(await comparisonOf(row.id), `previous of seq ${row.seq}`).toBe(
        (await previousRelease(env.DB, row))?.id ?? null,
      )
      await unplant(row.id)
    }
  })

  it('reads the ramps through ramps_current and the comparison through releases_target_v2', async () => {
    const plan = (
      await env.DB.prepare(`EXPLAIN QUERY PLAN ${RAMPS_SQL}`)
        .bind(...rampsBinds(new Date()))
        .all<{ detail: string }>()
    ).results
      .map((r) => r.detail)
      .join(' | ')
    expect(plan).toMatch(/ramps_current/)
    expect(plan).toMatch(/releases_target_v2/)
  })
})

describe('pauses and raises', () => {
  it('waits on a paused release, whatever the step says, and holds nothing', async () => {
    const { id } = await begin({ paused: true })
    await launches(id, 44, 6)
    await runScheduled(at(15))
    expect(await ramp(id)).toMatchObject({ state: 'active', reason: 'paused' })
    expect(await guardRows('ramp.held')).toEqual([])
    expect((await detailOf(id)).n).toBe(50)
  })

  it('moves a raise by hand to 60% onto the 50% step and starts it again', async () => {
    const { id } = await begin({ steps: [10, 50, 100] })
    await launches(id, 10)
    await ok(await dash('PATCH', `/v1/dash/releases/${id}`, { rolloutPercent: 60 }, { at: at(10) }))
    await runScheduled(at(15))
    expect(await ramp(id)).toMatchObject({
      step: 1,
      state: 'active',
      reason: 'moved',
      step_from: 10,
      step_started_at: at(15).toISOString(),
      base_applied: 10,
    })
    expect((await stateOf(id)).rollout_percent).toBe(60)
    expect(await guardRows('ramp.moved')).toEqual([
      expect.objectContaining({ target: id, detail: { fromStep: 1, toStep: 2, percent: 50 } }),
    ])
    // A raise that stays on the same step does not restart it at every run.
    await runScheduled(at(30))
    expect(await ramp(id)).toMatchObject({ step: 1, step_started_at: at(15).toISOString() })
    expect(await guardRows('ramp.moved')).toHaveLength(1)
  })

  it('counts a step skipped by a raise by hand from the step the ramp was on', async () => {
    const { id } = await begin({ steps: [10, 25, 50, 100] })
    await ok(await dash('PATCH', `/v1/dash/releases/${id}`, { rolloutPercent: 60 }, { at: at(10) }))
    await runScheduled(at(15))
    expect(await ramp(id)).toMatchObject({ step: 2, reason: 'moved', step_from: 10 })
    expect(await guardRows('ramp.moved')).toEqual([
      expect.objectContaining({ target: id, detail: { fromStep: 1, toStep: 3, percent: 50 } }),
    ])
  })

  it('makes a raise by hand to 100% finish the ramp', async () => {
    const { id } = await begin()
    await ok(await dash('PATCH', `/v1/dash/releases/${id}`, { rolloutPercent: 100 }, { at: at(10) }))
    await runScheduled(at(15))
    expect(await ramp(id)).toMatchObject({ state: 'done', end_reason: 'done' })
    expect(await guardRows('ramp.done')).toHaveLength(1)
    expect((await stateOf(id)).rollout_percent).toBe(100)
  })

  it('changes nothing for a raise by hand on a held ramp until Resume', async () => {
    const { id } = await begin()
    await launches(id, 44, 6)
    await runScheduled(at(15))
    expect((await ramp(id)).state).toBe('held')
    await ok(await dash('PATCH', `/v1/dash/releases/${id}`, { rolloutPercent: 60 }, { at: at(20) }))
    await runScheduled(at(30))
    expect(await ramp(id)).toMatchObject({ state: 'held', step: 0 })
    expect(await guardRows('ramp.moved')).toEqual([])
    await ok(await resume(id, { at: at(40) }))
    expect(await ramp(id)).toMatchObject({ state: 'active', step: 1, step_from: 10 })
  })
})

describe('ends', () => {
  it('ends an active or a held ramp when a newer release on its framework id is at 100%, and only then', async () => {
    const active = await begin()
    const held = await begin()
    await launches(held.id, 44, 6)
    await runScheduled(at(15))
    expect((await ramp(held.id)).state).toBe('held')
    // Another framework id never shares a device, so it overtakes nothing.
    await release({ appId: active.app, frameworkId: OTHER_FRAMEWORK, percent: 100 })
    await runScheduled(at(30))
    expect((await ramp(active.id)).state).toBe('active')
    await release({ appId: active.app })
    await release({ appId: held.app })
    await runScheduled(at(45))
    for (const id of [active.id, held.id]) {
      expect(await ramp(id)).toMatchObject({ state: 'ended', end_reason: 'superseded', ended_by: null })
    }
    expect((await guardRows('ramp.ended')).map((r) => r.detail)).toEqual([
      expect.objectContaining({ cause: 'superseded' }),
      expect.objectContaining({ cause: 'superseded' }),
    ])
  })

  const stops: [string, (id: string, app: string) => Promise<unknown>][] = [
    ['the admin PATCH', (id) => patchRelease(id, { enabled: false })],
    ['the console', (id) => dash('PATCH', `/v1/dash/releases/${id}`, { enabled: false }, { at: at(20) })],
    [
      'a rollback to an older release',
      async (id, app) => {
        const older = await release({ appId: app, createdAt: new Date(T0.getTime() - 86_400_000 * 3) })
        // The older release was published after the ramped one, so make it older by sequence too.
        await env.DB.prepare('UPDATE releases SET seq = seq - 1000000 WHERE id = ?').bind(older).run()
        await rollBack(env.DB, 'user:rb', at(20), { appId: app, platform: 'ios', channel: 'production' }, { to: older })
      },
    ],
    [
      'a rollback of the newest',
      (_id, app) =>
        rollBack(env.DB, 'user:rb', at(20), { appId: app, platform: 'ios', channel: 'production' }, { newest: true }),
    ],
    [
      'a rollback to the store build',
      (_id, app) =>
        rollBack(env.DB, 'user:rb', at(20), { appId: app, platform: 'ios', channel: 'production' }, { embedded: true }),
    ],
  ]
  for (const [name, stop] of stops) {
    it(`ends the ramp at the next run as stopped after ${name}, naming the person`, async () => {
      const { id, app } = await begin()
      await stop(id, app)
      const row = await env.DB.prepare(
        "SELECT actor FROM audit WHERE target = ? AND action IN ('release.stopped', 'release.rollback') ORDER BY id DESC",
      )
        .bind(id)
        .first<{ actor: string }>()
      expect(row?.actor).toBeTruthy()
      await runScheduled(at(30))
      expect(await ramp(id)).toMatchObject({ state: 'ended', end_reason: 'stopped', ended_by: row?.actor })
      expect((await guardRows('ramp.ended'))[0]?.detail).toMatchObject({ cause: 'stopped', by: row?.actor })
    })
  }

  it('ends the ramp after a stop and a re-enable before the run, and never raises', async () => {
    const { id } = await begin()
    await launches(id, 50)
    await ok(await dash('PATCH', `/v1/dash/releases/${id}`, { enabled: false }, { at: at(61) }))
    await ok(await dash('PATCH', `/v1/dash/releases/${id}`, { enabled: true }, { at: at(62) }))
    await runScheduled(at(65))
    expect(await ramp(id)).toMatchObject({ state: 'ended', end_reason: 'stopped' })
    expect((await stateOf(id)).rollout_percent).toBe(10)
    expect(await guardRows('release.rollout')).toEqual([])
  })

  it('does not end a ramp for a stop dated before its step started', async () => {
    const app = freshApp()
    const id = await release({ appId: app, percent: 1 })
    for (const [minutes, action] of [
      [-20, 'release.stopped'],
      [-10, 'release.enabled'],
    ] as const) {
      await env.DB.prepare('INSERT INTO audit (at, actor, action, target, detail) VALUES (?, ?, ?, ?, NULL)')
        .bind(at(minutes).toISOString(), 'user:old', action, id)
        .run()
    }
    await ok(await startRamp(id, { steps: [10, 100], dwellMinutes: 60 }, { at: at(0) }))
    await runScheduled(at(15))
    expect(await ramp(id)).toMatchObject({ state: 'active', reason: 'dwell' })
  })
})

describe('scale', () => {
  it('evaluates a ramp on a release beyond the live set with its comparison release', async () => {
    const app = freshApp()
    const ids: string[] = []
    for (let i = 0; i < 120; i++) ids.push(await release({ appId: app, percent: 50 }))
    const mine = ids[10] as string
    await counts(ids[9] as string, { applied: 1980, failed: 20 })
    await env.DB.prepare('UPDATE releases SET rollout_percent = 5 WHERE id = ?').bind(mine).run()
    await ok(await startRamp(mine, { steps: [10, 100], dwellMinutes: 60 }, { at: at(0) }))
    await launches(mine, 45, 5)
    await runScheduled(at(15))
    expect((await detailOf(mine)).comparison).toMatchObject({ releaseId: ids[9], failed: 20, n: 2000 })
  })

  it('judges the ramp items of a release the stats read held back', async () => {
    const app = freshApp()
    const id = await release({ appId: app, percent: 10 })
    await counts(id, { applied: 80, failed: 20 })
    const newest = await release({ appId: app, channel: 'beta' })
    await counts(newest, { applied: 10 })
    await run(at(0))
    expect((await itemOf(`failure_rate:${id}`))?.clean_runs).toBe(0)
    // An old ramp_held item whose ramp has ended: nothing is true of it any more.
    await env.DB.prepare(
      `INSERT INTO items (app_id, number, kind, severity, fingerprint, platform, channel, release_id, state, title,
         detail, first_at, last_at, clean_runs, acted_by, acted_at)
       VALUES (?, 99, 'ramp_held', 'alert', ?, 'ios', 'production', ?, 'open', 'Ramp held', '{}', ?, ?, 0, 'guard', ?)`,
    )
      .bind(app, `ramp_held:${id}`, id, at(0).toISOString(), at(0).toISOString(), at(0).toISOString())
      .run()
    // A cap of 2 rows reads the newest release's row and the older release's first row: the older one is held back.
    const result = await run(at(15), { statRowCap: 2 })
    expect(result.skipped).toBeGreaterThan(0)
    expect((await itemOf(`failure_rate:${id}`))?.clean_runs).toBe(0)
    expect((await itemOf(`ramp_held:${id}`))?.clean_runs).toBe(1)
  })
})

describe('races', () => {
  /** A ramp that advances at `at(65)`. */
  async function ready() {
    const made = await begin()
    await launches(made.id, 50)
    return made
  }
  const noGuardWrites = async (id: string) => {
    expect((await stateOf(id)).rollout_percent).toBe(10)
    expect(await guardRows('release.rollout')).toEqual([])
    expect((await ramp(id)).step).toBe(0)
  }

  it('leaves no raise and no audit row for a cancel between the read and the write', async () => {
    const { id } = await ready()
    await run(at(65), {}, { DB: racing(async () => void (await cancel(id, { at: at(64) }))) })
    await noGuardWrites(id)
    expect((await actionsOf(id)).map((r) => r.actor).filter((actor) => actor === 'guard')).toEqual([])
  })

  const interleaved: [string, (id: string) => Promise<unknown>][] = [
    ['a pause', (id) => dash('PATCH', `/v1/dash/releases/${id}`, { paused: true }, { at: at(64) })],
    ['a stop', (id) => dash('PATCH', `/v1/dash/releases/${id}`, { enabled: false }, { at: at(64) })],
    [
      'a stop and a re-enable',
      async (id) => {
        await dash('PATCH', `/v1/dash/releases/${id}`, { enabled: false }, { at: at(64) })
        await dash('PATCH', `/v1/dash/releases/${id}`, { enabled: true }, { at: at(64) })
      },
    ],
  ]
  for (const [name, act] of interleaved) {
    it(`leaves no raise and no audit row for ${name} between the read and the write`, async () => {
      const { id } = await ready()
      await run(at(65), {}, { DB: racing(async () => void (await act(id))) })
      await noGuardWrites(id)
    })
  }

  it('moves the ramp once when the same batch is applied twice', async () => {
    const { id } = await ready()
    const plan = await decide({ DB: env.DB, BUNDLES: env.BUNDLES, DEVICE: env.DEVICE }, at(65))
    const statements = () => rampStatements(env.DB, plan.rampChanges, at(65))
    await env.DB.batch(statements())
    await env.DB.batch(statements())
    expect(await ramp(id)).toMatchObject({ step: 1 })
    expect((await stateOf(id)).rollout_percent).toBe(50)
    expect(await guardRows('release.rollout')).toHaveLength(1)
  })
})

describe('the dry run', () => {
  it('lists the planned ramp changes and writes nothing', async () => {
    const advancing = await begin()
    await launches(advancing.id, 50)
    const holding = await begin()
    await launches(holding.id, 44, 6)
    const before = await ramp(advancing.id)
    const auditBefore = (await auditRows()).length

    const result = await runChecks({ DB: env.DB, BUNDLES: env.BUNDLES, DEVICE: env.DEVICE }, at(65), { dryRun: true })
    if (!result.ran || !result.dryRun) throw new Error('expected a dry run')
    const answer = dryRunResponse(result.plan)
    expect(answer.ramps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ releaseId: advancing.id, change: 'advance', fromPercent: 10, toPercent: 50 }),
        expect.objectContaining({ releaseId: holding.id, change: 'hold', reason: 'failure_rate', toPercent: null }),
      ]),
    )
    // The hold's alert would open, and nothing was written.
    expect(answer.opened.map((i) => i.kind)).toContain('ramp_held')
    expect(await ramp(advancing.id)).toEqual(before)
    expect((await auditRows()).length).toBe(auditBefore)
    expect(await itemOf(`ramp_held:${holding.id}`)).toBeNull()
  })
})
