import type { PutRampResponse, Ramp, RampsResponse, ReleasesResponse } from 'torq-protocol'
import { beforeEach, describe, expect, it } from 'vitest'
import { browserCall, seedMember } from './console-helpers'
import { arms, started } from './experiments-helpers'
import { daysAgo, freshApp } from './helpers'
import {
  OTHER_FRAMEWORK,
  actionsOf,
  activeOn,
  cancel,
  consoleCall,
  counts,
  dash,
  error,
  heldItem,
  hold,
  itemState,
  ok,
  racing,
  rampCount,
  rampOf,
  release,
  resume,
  setting,
  startRamp,
  stateOf,
  tick,
} from './ramps-helpers'
import { seedToken } from './token-helpers'
import { putRamp } from '../src/ramps'
import { raiseStatements } from '../src/releases'
import { env } from './target'

// The console's ramp routes and the ramp rows on the release reads (guarded-rollouts.md, PR 3): starting, editing,
// cancelling and resuming a ramp. The ramp check that moves and holds ramps is PR 4, so a hold is written directly here.

const STEPS = [5, 25, 100]
const T0 = new Date(Date.now() - 3_600_000)
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000)

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM check_settings').run()
})

const labelOf = async (id: string) =>
  (await env.DB.prepare('SELECT label FROM releases WHERE id = ?').bind(id).first<{ label: number }>())?.label

const labels = (rows: { action: string }[]) => rows.map((r) => r.action)

describe('start', () => {
  it('raises a release below the first step with one release.rollout row and one ramp.started row', async () => {
    const app = freshApp()
    const id = await release({ appId: app, percent: 1 })
    const answer = await ok<PutRampResponse>(await startRamp(id, { steps: STEPS, dwellMinutes: 120 }, { at: at(0) }))
    expect(answer.ramp).toMatchObject({
      releaseId: id,
      steps: STEPS,
      step: 0,
      state: 'active',
      reason: 'new',
      dwellMinutes: 120,
      stepFrom: 1,
      stepStartedAt: at(0).toISOString(),
      createdBy: 'admin-token',
    })
    expect(answer.release.rolloutPercent).toBe(5)
    expect(answer.release.ramp?.releaseId).toBe(id)
    expect(answer.replaced).toBeNull()
    expect((await stateOf(id)).rollout_percent).toBe(5)
    const rows = await actionsOf(id)
    expect(labels(rows)).toEqual(['release.rollout', 'ramp.started'])
    expect(rows[0]?.detail).toEqual({ from: 1, to: 5, ramp: { step: 1, of: 3 } })
    expect(rows[1]?.detail).toMatchObject({
      steps: STEPS,
      dwellMinutes: 120,
      threshold: 0.05,
      minSample: 50,
      referenceDevices: 0,
      replaced: null,
    })
    expect(rows[1]?.detail.caps).toHaveLength(3)
  })

  it('places a release between steps without a raise', async () => {
    const id = await release({ appId: freshApp(), percent: 30 })
    const { ramp } = await ok<PutRampResponse>(await startRamp(id, { steps: STEPS }))
    expect([ramp.step, ramp.stepFrom, ramp.dwellMinutes]).toEqual([1, 5, 1440])
    expect((await stateOf(id)).rollout_percent).toBe(30)
    expect(labels(await actionsOf(id))).toEqual(['ramp.started'])
  })

  it('counts the first step of a release no device has run from 0, and one a device has run from its percent', async () => {
    const app = freshApp()
    const fresh = await release({ appId: app, percent: 5, frameworkId: OTHER_FRAMEWORK })
    await activeOn(daysAgo(1), fresh, 1000)
    const a = await ok<PutRampResponse>(await startRamp(fresh, { steps: STEPS, dwellMinutes: 120 }))
    expect(a.ramp.stepFrom).toBe(0)
    expect(a.warnings.some((w) => w.addsNoDevices)).toBe(false)

    const run = await release({ appId: app, percent: 5 })
    await counts(run, { downloaded: 3 })
    await activeOn(daysAgo(1), run, 1000)
    const b = await ok<PutRampResponse>(await startRamp(run, { steps: STEPS, dwellMinutes: 120 }))
    expect(b.ramp.stepFrom).toBe(5)
    expect(b.warnings.find((w) => w.step === 1)).toMatchObject({ addsNoDevices: true })
  })

  it('stores baselines equal to the clamped sums, and never counts rows dated 1999 or 2099', async () => {
    const id = await release({ appId: freshApp(), percent: 5 })
    // The release is 10 days old: the sums run from the day before it was created (11 days ago) to the day after now.
    await counts(id, { applied: 7, failed: 3, incompatible: 4, ago: 9 })
    await counts(id, { applied: 20, ago: 1 })
    await counts(id, { applied: 1000, failed: 1000, ago: 12 })
    for (const day of ['1999-01-01', '2099-01-01']) {
      for (const [event, reason] of [
        ['applied', ''],
        ['failed', 'js_error'],
      ]) {
        await env.DB.prepare('INSERT INTO stats (release_id, day, event, reason, count) VALUES (?, ?, ?, ?, 500)')
          .bind(id, day, event, reason)
          .run()
      }
    }
    await startRamp(id, { steps: [10, 50] })
    const row = await rampOf(id)
    expect([row?.base_applied, row?.base_failed]).toEqual([27, 3])
  })

  it('sums the reference devices over one framework id, and the channel for a new framework id', async () => {
    const app = freshApp()
    const day = daysAgo(1)
    const mine = await release({ appId: app, percent: 10 })
    const other = await release({ appId: app, percent: 100, frameworkId: OTHER_FRAMEWORK })
    const stopped = await release({ appId: app, enabled: false })
    await activeOn(day, mine, 100)
    await activeOn(day, other, 50)
    await activeOn(day, stopped, 40)
    const a = await ok<PutRampResponse>(await startRamp(mine, { steps: [20, 100] }))
    expect(a.ramp.referenceDevices).toBe(100)

    const fresh = await release({ appId: app, percent: 10, frameworkId: 'c'.repeat(64) })
    const b = await ok<PutRampResponse>(await startRamp(fresh, { steps: [20, 100] }))
    expect(b.ramp.referenceDevices).toBe(190)
  })

  it("counts only the devices on a React Native release's fingerprint as reference devices", async () => {
    const app = freshApp()
    const day = daysAgo(1)
    const native = 'd'.repeat(64)
    const mine = await release({ appId: app, percent: 10, frameworkId: native, framework: 'react-native' })
    const sameId = await release({ appId: app, percent: 100, frameworkId: native, framework: 'react-native' })
    const other = await release({ appId: app, percent: 100, frameworkId: 'e'.repeat(64), framework: 'react-native' })
    const nitro = await release({ appId: app, percent: 100 })
    await activeOn(day, mine, 60)
    await activeOn(day, sameId, 40)
    await activeOn(day, other, 50)
    await activeOn(day, nitro, 30)
    const answer = await ok<PutRampResponse>(await startRamp(mine, { steps: [20, 100] }))
    expect(answer.ramp.referenceDevices).toBe(100)
  })

  it('answers the forecast, and takes the threshold and minimum from Settings, Checks', async () => {
    await setting('failure_rate', { threshold: 0.08, minSample: 30 })
    const id = await release({ appId: freshApp(), percent: 1 })
    const answer = await ok<PutRampResponse>(await startRamp(id, { steps: [10, 50, 100], dwellMinutes: 120 }))
    expect(answer.ramp).toMatchObject({ threshold: 0.08, minSample: 30, referenceDevices: 0 })
    // No active devices: every step before the last expects nothing, so both warn.
    expect(answer.warnings.map((w) => [w.step, w.percent, w.minSample, w.capTooLate])).toEqual([
      [1, 10, 30, true],
      [2, 50, 30, true],
    ])
    const own = await release({ appId: freshApp(), percent: 1 })
    const given = await ok<PutRampResponse>(await startRamp(own, { steps: [10, 100], minSample: 25 }))
    expect(given.ramp.minSample).toBe(25)
    expect(given.ramp.threshold).toBe(0.08)
  })

  it('refuses without leaving a ramp row or an audit row', async () => {
    const app = freshApp()
    const armIds = await arms(app)
    await started(app, armIds)
    const [armA] = armIds
    const stopped = await release({ appId: app, enabled: false })
    const high = await release({ appId: app, percent: 25 })
    const plain = await release({ appId: app, percent: 1, frameworkId: OTHER_FRAMEWORK })
    const before = await rampCount()

    const cases: [string, Record<string, unknown>, number, string][] = [
      ['nope', { steps: STEPS }, 404, 'not_found'],
      [armA as string, { steps: STEPS }, 409, 'experiment_arm'],
      [stopped, { steps: STEPS }, 409, 'conflict'],
      [high, { steps: [5, 25] }, 400, 'invalid_request'],
      [plain, { steps: [5] }, 400, 'invalid_request'],
      [plain, { steps: [5, 4] }, 400, 'invalid_request'],
      [plain, { steps: STEPS, dwellMinutes: 90 }, 400, 'invalid_request'],
      [plain, { steps: STEPS, dwellMinutes: 30 }, 400, 'invalid_request'],
      [plain, { steps: STEPS, minSample: 10 }, 400, 'invalid_request'],
      [plain, { steps: STEPS, replace: 'yes' }, 400, 'invalid_request'],
    ]
    for (const [id, body, status, code] of cases) {
      const answer = await error(await startRamp(id, body))
      expect([id, answer.status, answer.error]).toEqual([id, status, code])
    }
    expect(await rampCount()).toBe(before)
    for (const id of [stopped, high, plain]) expect(await actionsOf(id)).toEqual([])
    expect((await error(await startRamp(high, { steps: [5, 25] }))).message).toBe(
      'The last step must be above the current 25%.',
    )
  })
})

describe('one current ramp per framework id', () => {
  it('refuses a second ramp with ramp_active naming the first, allows another framework id, and replaces on request', async () => {
    const app = freshApp()
    const first = await release({ appId: app, percent: 25 })
    const second = await release({ appId: app, percent: 1 })
    const other = await release({ appId: app, percent: 1, frameworkId: OTHER_FRAMEWORK })
    await ok(await startRamp(first, { steps: [25, 50, 100] }))

    const refused = await error(await startRamp(second, { steps: STEPS }))
    expect([refused.status, refused.error]).toEqual([409, 'ramp_active'])
    expect(refused.message).toContain(`v${await labelOf(first)}`)
    expect(await rampOf(second)).toBeNull()
    expect(await actionsOf(second)).toEqual([])

    expect((await startRamp(other, { steps: STEPS })).status).toBe(200)

    const replaced = await ok<PutRampResponse>(await startRamp(second, { steps: STEPS, replace: true }))
    expect(replaced.replaced).toEqual({ releaseId: first, label: await labelOf(first) })
    expect(await rampOf(first)).toMatchObject({ state: 'ended', end_reason: 'replaced', ended_by: 'admin-token' })
    expect((await stateOf(first)).rollout_percent).toBe(25)
    const rows = await actionsOf(first)
    expect(rows[rows.length - 1]).toMatchObject({
      action: 'ramp.ended',
      detail: { cause: 'replaced', step: 1, percent: 25 },
    })
    expect((await actionsOf(second)).find((r) => r.action === 'ramp.started')?.detail.replaced).toBe(first)
  })

  it('leaves one ramp when two starts race, and answers ramp_active to the loser', async () => {
    const app = freshApp()
    const winner = await release({ appId: app, percent: 1 })
    const loser = await release({ appId: app, percent: 1 })
    const db = racing(async () => {
      await startRamp(winner, { steps: STEPS })
    })
    await expect(putRamp(db, 'admin-token', new Date(), loser, { steps: STEPS })).rejects.toMatchObject({
      code: 'ramp_active',
    })
    expect(await rampOf(loser)).toBeNull()
    expect(await rampOf(winner)).toMatchObject({ state: 'active' })
    expect(await actionsOf(loser)).toEqual([])
    expect((await stateOf(loser)).rollout_percent).toBe(1)
  })

  it('reuses the row of a release whose last ramp ended', async () => {
    const id = await release({ appId: freshApp(), percent: 1 })
    await ok(await startRamp(id, { steps: STEPS }))
    const first = await rampOf(id)
    await ok(await cancel(id))
    expect((await rampOf(id))?.state).toBe('ended')
    await tick()
    await ok(await startRamp(id, { steps: [25, 100], dwellMinutes: 60 }))
    const second = await rampOf(id)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM ramps WHERE release_id = ?').bind(id).first('n')).toBe(1)
    expect(second).toMatchObject({ state: 'active', end_reason: null, ended_by: null, ended_at: null, step: 0 })
    expect(second?.op).not.toBe(first?.op)
    expect(second?.dwell_minutes).toBe(60)
  })
})

describe('edit', () => {
  it('keeps what the body leaves out, and keeps the reference devices', async () => {
    const app = freshApp()
    const id = await release({ appId: app, percent: 1 })
    await activeOn(daysAgo(1), id, 100)
    await ok(await startRamp(id, { steps: STEPS, dwellMinutes: 120, minSample: 40 }))
    await activeOn(daysAgo(1), id, 900)
    const { ramp } = await ok<PutRampResponse>(await startRamp(id, { steps: [5, 50, 100] }))
    expect(ramp).toMatchObject({ steps: [5, 50, 100], dwellMinutes: 120, minSample: 40, referenceDevices: 100 })
    const edited = (await actionsOf(id)).find((r) => r.action === 'ramp.edited')
    expect(edited?.detail).toEqual({
      from: { steps: STEPS, dwellMinutes: 120, minSample: 40 },
      to: { steps: [5, 50, 100], dwellMinutes: 120, minSample: 40 },
    })
  })

  it('keeps the step start and count when the placement stays, and starts the step again after a raise', async () => {
    const id = await release({ appId: freshApp(), percent: 1 })
    await ok(await startRamp(id, { steps: STEPS }, { at: at(0) }))
    await counts(id, { applied: 10 })
    const same = await ok<PutRampResponse>(await startRamp(id, { steps: STEPS, dwellMinutes: 180 }, { at: at(5) }))
    expect(same.ramp).toMatchObject({ stepStartedAt: at(0).toISOString(), stepFrom: 1, dwellMinutes: 180 })
    expect((await rampOf(id))?.base_applied).toBe(0)

    const raised = await ok<PutRampResponse>(await startRamp(id, { steps: [10, 25, 100] }, { at: at(10) }))
    expect(raised.ramp).toMatchObject({ step: 0, stepStartedAt: at(10).toISOString(), stepFrom: 5, reason: 'new' })
    expect(raised.release.rolloutPercent).toBe(10)
    expect((await rampOf(id))?.base_applied).toBe(10)
    const rows = await actionsOf(id)
    expect(rows.filter((r) => r.action === 'release.rollout').map((r) => r.detail)).toEqual([
      { from: 1, to: 5, ramp: { step: 1, of: 3 } },
      { from: 5, to: 10, ramp: { step: 1, of: 3 } },
    ])
  })

  it('starts the step again when its percent changes without a raise, and refuses a held ramp', async () => {
    const id = await release({ appId: freshApp(), percent: 30 })
    await ok(await startRamp(id, { steps: STEPS }, { at: at(0) }))
    const moved = await ok<PutRampResponse>(await startRamp(id, { steps: [5, 25, 50, 100] }, { at: at(5) }))
    expect(moved.ramp).toMatchObject({ step: 1, stepStartedAt: at(0).toISOString() })
    const changed = await ok<PutRampResponse>(await startRamp(id, { steps: [5, 30, 100] }, { at: at(6) }))
    expect(changed.ramp).toMatchObject({ step: 1, stepStartedAt: at(6).toISOString(), stepFrom: 5 })
    expect((await stateOf(id)).rollout_percent).toBe(30)

    await dash('PATCH', `/v1/dash/releases/${id}`, { paused: true })
    await hold(id)
    const refused = await error(await startRamp(id, { steps: STEPS }))
    expect([refused.status, refused.error, refused.message]).toEqual([
      409,
      'conflict',
      'Resume or cancel the held ramp first.',
    ])
  })
})

describe('cancel and resume', () => {
  it('cancels, leaving the release as it is, and resolves the ramp_held item with no quiet time', async () => {
    const app = freshApp()
    const id = await release({ appId: app, percent: 1 })
    await ok(await startRamp(id, { steps: STEPS }))
    await dash('PATCH', `/v1/dash/releases/${id}`, { paused: true })
    await hold(id)
    await heldItem(app, id)
    const { ramp } = await ok<{ ramp: Ramp }>(await cancel(id))
    expect(ramp).toMatchObject({ state: 'ended', endReason: 'cancelled', endedBy: 'admin-token', reason: null })
    // The release keeps its percent and its state, here paused.
    expect(await stateOf(id)).toEqual({ rollout_percent: 5, enabled: 1, paused: 1 })
    expect(await itemState(id)).toEqual({ state: 'resolved', quiet_until: null, acted_by: 'admin-token' })
    const rows = await actionsOf(id)
    expect(rows.map((r) => [r.actor, r.action])).toEqual([
      ['admin-token', 'release.rollout'],
      ['admin-token', 'ramp.started'],
      ['admin-token', 'release.paused'],
      ['admin-token', 'ramp.ended'],
      ['admin-token', 'item.resolved'],
    ])
    expect(rows[3]?.detail).toEqual({ cause: 'cancelled', step: 1, percent: 5 })
    const again = await error(await cancel(id))
    expect([again.status, again.error]).toEqual([409, 'conflict'])
  })

  it('resumes a held ramp: unpauses, places after a raise by hand, restarts the step, resolves the item', async () => {
    const app = freshApp()
    const id = await release({ appId: app, percent: 1 })
    await ok(await startRamp(id, { steps: STEPS }, { at: at(0) }))
    expect((await dash('PATCH', `/v1/dash/releases/${id}`, { paused: true })).status).toBe(200)
    await hold(id)
    await heldItem(app, id)
    expect((await dash('PATCH', `/v1/dash/releases/${id}`, { rolloutPercent: 30 })).status).toBe(200)
    await counts(id, { applied: 4, failed: 1 })

    const { release: after, ramp } = await ok<{ release: { paused: boolean; rolloutPercent: number }; ramp: Ramp }>(
      await resume(id, { at: at(30) }),
    )
    expect(after).toMatchObject({ paused: false, rolloutPercent: 30 })
    expect(ramp).toMatchObject({
      state: 'active',
      reason: 'new',
      step: 1,
      stepFrom: 5,
      stepStartedAt: at(30).toISOString(),
      detail: null,
    })
    expect(await rampOf(id)).toMatchObject({ base_applied: 4, base_failed: 1 })
    expect(await itemState(id)).toEqual({ state: 'resolved', quiet_until: null, acted_by: 'admin-token' })
    const rows = await actionsOf(id)
    expect(labels(rows)).toEqual([
      'release.rollout',
      'ramp.started',
      'release.paused',
      'release.rollout',
      'release.unpaused',
      'ramp.resumed',
      'item.resolved',
    ])
    expect(rows.find((r) => r.action === 'ramp.resumed')?.detail).toEqual({ step: 2, percent: 25 })
  })

  it('refuses to resume an active ramp, a release with none, and a ramp whose release is stopped', async () => {
    const id = await release({ appId: freshApp(), percent: 1 })
    expect((await error(await resume(id))).error).toBe('conflict')
    await ok(await startRamp(id, { steps: STEPS }))
    const answer = await error(await resume(id))
    expect([answer.status, answer.error, answer.message]).toEqual([409, 'conflict', 'The ramp is not held.'])
    expect((await error(await resume('nope'))).error).toBe('not_found')
  })
})

describe('a ramp the next run would end', () => {
  const channel = (app: string) => ({ appId: app, platform: 'ios', channel: 'production' })

  it('is ended as stopped by a PUT after a stop and a re-enable, and a new ramp starts', async () => {
    const id = await release({ appId: freshApp(), percent: 1 })
    await ok(await startRamp(id, { steps: STEPS }))
    await tick()
    expect((await dash('PATCH', `/v1/dash/releases/${id}`, { enabled: false })).status).toBe(200)
    expect((await dash('PATCH', `/v1/dash/releases/${id}`, { enabled: true })).status).toBe(200)
    await tick()
    const { ramp } = await ok<PutRampResponse>(await startRamp(id, { steps: [25, 100] }))
    expect(ramp).toMatchObject({ state: 'active', steps: [25, 100] })
    const rows = await actionsOf(id)
    const ended = rows.find((r) => r.action === 'ramp.ended')
    expect(ended).toMatchObject({
      actor: 'guard',
      detail: { cause: 'stopped', step: 1, percent: 5, by: 'admin-token' },
    })
    expect(labels(rows).filter((a) => a === 'ramp.started')).toHaveLength(2)
  })

  it('is ended as stopped by a rollback that stops the release', async () => {
    const app = freshApp()
    const older = await release({ appId: app, percent: 100 })
    const newer = await release({ appId: app, percent: 1 })
    await ok(await startRamp(newer, { steps: STEPS }))
    await tick()
    expect((await dash('POST', '/v1/dash/rollback', { ...channel(app), to: older })).status).toBe(200)
    expect((await stateOf(newer)).enabled).toBe(0)
    expect((await dash('PATCH', `/v1/dash/releases/${newer}`, { enabled: true })).status).toBe(200)
    await tick()
    await ok(await startRamp(newer, { steps: [25, 100] }))
    const ended = (await actionsOf(newer)).find((r) => r.action === 'ramp.ended')
    expect(ended?.detail).toMatchObject({ cause: 'stopped', by: 'admin-token' })
    expect(await rampOf(newer)).toMatchObject({ state: 'active', step: 0 })
  })

  it('is ended as cancelled, and Resume refused, after an unpause by hand', async () => {
    const id = await release({ appId: freshApp(), percent: 1 })
    await ok(await startRamp(id, { steps: STEPS }))
    await dash('PATCH', `/v1/dash/releases/${id}`, { paused: true })
    await hold(id)
    await dash('PATCH', `/v1/dash/releases/${id}`, { paused: false })
    const answer = await error(await resume(id))
    expect(answer.status).toBe(409)
    expect(answer.message).toBe(`The ramp ended when v${await labelOf(id)} was unpaused by hand.`)
    expect(await rampOf(id)).toMatchObject({ state: 'ended', end_reason: 'cancelled', ended_by: 'admin-token' })
    expect((await stateOf(id)).paused).toBe(0)
  })

  it('is ended as cancelled, and Resume refused, after a re-enable', async () => {
    const id = await release({ appId: freshApp(), percent: 1 })
    await ok(await startRamp(id, { steps: STEPS }))
    await hold(id)
    // Stopped and paused with no stop row, as a rolled-back release that was paused is.
    await env.DB.prepare('UPDATE releases SET enabled = 0, paused = 1 WHERE id = ?').bind(id).run()
    await dash('PATCH', `/v1/dash/releases/${id}`, { enabled: true })
    expect((await error(await resume(id))).message).toContain('unpaused by hand')
    expect(await rampOf(id)).toMatchObject({ state: 'ended', end_reason: 'cancelled' })
  })

  it('is ended as cancelled, and Resume refused, after a rollback to the release', async () => {
    const app = freshApp()
    const id = await release({ appId: app, percent: 1 })
    await ok(await startRamp(id, { steps: STEPS }))
    await dash('PATCH', `/v1/dash/releases/${id}`, { paused: true })
    await hold(id)
    expect((await dash('POST', '/v1/dash/rollback', { ...channel(app), to: id })).status).toBe(200)
    expect((await stateOf(id)).paused).toBe(0)
    expect((await error(await resume(id))).status).toBe(409)
    expect(await rampOf(id)).toMatchObject({ state: 'ended', end_reason: 'cancelled' })
  })

  it("ends another release's stale ramp before a start is refused for it", async () => {
    const app = freshApp()
    const first = await release({ appId: app, percent: 1 })
    const second = await release({ appId: app, percent: 1 })
    await ok(await startRamp(first, { steps: STEPS }))
    await tick()
    await dash('PATCH', `/v1/dash/releases/${first}`, { enabled: false })
    await ok(await startRamp(second, { steps: STEPS }))
    expect(await rampOf(first)).toMatchObject({ state: 'ended', end_reason: 'stopped' })
  })
})

describe('the raise rule', () => {
  const raise = (id: string, percent: number, ramp?: { step: number; of: number }) =>
    env.DB.batch(
      raiseStatements(env.DB, 'user:test', new Date().toISOString(), id, percent, { sql: '1 = 1', binds: [] }, ramp),
    )

  it('refuses a lower percent on the same row as the admin PATCH, and writes the same row for a raise', async () => {
    const app = freshApp()
    const viaStatements = await release({ appId: app, percent: 10 })
    const viaPatch = await release({ appId: app, percent: 10 })
    await raise(viaStatements, 5)
    expect((await dash('PATCH', `/v1/dash/releases/${viaPatch}`, { rolloutPercent: 5 })).status).toBe(409)
    expect((await stateOf(viaStatements)).rollout_percent).toBe(10)
    expect((await stateOf(viaPatch)).rollout_percent).toBe(10)
    expect(await actionsOf(viaStatements)).toEqual([])
    expect(await actionsOf(viaPatch)).toEqual([])

    await raise(viaStatements, 20)
    await dash('PATCH', `/v1/dash/releases/${viaPatch}`, { rolloutPercent: 20 })
    expect((await actionsOf(viaStatements))[0]?.detail).toEqual({ from: 10, to: 20 })
    expect((await actionsOf(viaPatch))[0]?.detail).toEqual({ from: 10, to: 20 })
    await raise(viaStatements, 20)
    expect(await actionsOf(viaStatements)).toHaveLength(1)
  })

  it('refuses a raise of a running experiment arm on the same rows as the admin PATCH', async () => {
    const app = freshApp()
    const ids = await arms(app)
    await started(app, ids, { percent: 10 })
    const [arm] = ids as [string]
    const before = await actionsOf(arm)
    await raise(arm, 50)
    const patched = await error(await dash('PATCH', `/v1/dash/releases/${arm}`, { rolloutPercent: 50 }))
    expect(patched.error).toBe('experiment_arm')
    expect((await stateOf(arm)).rollout_percent).toBe(10)
    expect(await actionsOf(arm)).toEqual(before)
  })

  it('writes the ramp step into the audit detail', async () => {
    const id = await release({ appId: freshApp(), percent: 1 })
    await raise(id, 5, { step: 2, of: 4 })
    expect((await actionsOf(id))[0]?.detail).toEqual({ from: 1, to: 5, ramp: { step: 2, of: 4 } })
  })
})

describe('access and clock', () => {
  it('gives a viewer 403 and a releaser service token 200', async () => {
    const id = await release({ appId: freshApp(), percent: 1 })
    const viewer = await seedMember('viewer')
    const refused = await browserCall(`/v1/dash/releases/${id}/ramp`, {
      method: 'PUT',
      body: { steps: STEPS },
      cookie: viewer.cookie,
    })
    expect(refused.status).toBe(403)
    expect(await rampOf(id)).toBeNull()

    const service = await seedToken('svc', 'releaser')
    const allowed = await startRamp(id, { steps: STEPS }, { headers: service.headers })
    expect(allowed.status).toBe(200)
    expect((await rampOf(id))?.created_by).toBe(`svc:${service.id}`)
    const viewerToken = await seedToken('svc', 'viewer')
    expect((await cancel(id, { headers: viewerToken.headers })).status).toBe(403)
    expect((await resume(id, { headers: viewerToken.headers })).status).toBe(403)
  })

  it('lets a viewer read the ramps', async () => {
    const id = await release({ appId: freshApp(), percent: 1 })
    const viewer = await seedMember('viewer')
    const read = await browserCall(`/v1/dash/releases/${id}`, { method: 'GET', cookie: viewer.cookie })
    expect(read.status).toBe(200)
  })

  it('honours x-torq-now only on a local test server', async () => {
    const local = await release({ appId: freshApp(), percent: 1 })
    await ok(await startRamp(local, { steps: STEPS }, { at: at(-90) }))
    expect((await rampOf(local))?.step_started_at).toBe(at(-90).toISOString())

    const deployed = await release({ appId: freshApp(), percent: 1 })
    const response = await consoleCall(`/v1/dash/releases/${deployed}/ramp`, {
      method: 'PUT',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json',
        'x-torq-now': at(-90).toISOString(),
      },
      body: JSON.stringify({ steps: STEPS }),
    })
    expect(response.status).toBe(200)
    const row = await rampOf(deployed)
    expect(row?.step_started_at).not.toBe(at(-90).toISOString())
    expect(Date.now() - Date.parse(row?.step_started_at as string)).toBeLessThan(60_000)
  })
})

describe('reads', () => {
  it('carries the ramp on the release reads and the ramps route, and not on the PATCH answer', async () => {
    const app = freshApp()
    const ramped = await release({ appId: app, percent: 1 })
    const plain = await release({ appId: app, percent: 1, frameworkId: OTHER_FRAMEWORK })
    await ok(await startRamp(ramped, { steps: STEPS }))
    const query = `appId=${app}&platform=ios&channel=production`

    const list = await ok<ReleasesResponse>(await dash('GET', `/v1/dash/releases?${query}`))
    const byId = new Map(list.releases.map((r) => [r.id, r]))
    expect(byId.get(ramped)?.ramp).toMatchObject({ releaseId: ramped, steps: STEPS, state: 'active', step: 0 })
    expect(byId.get(plain)?.ramp).toBeNull()

    const one = await ok<{ release: { ramp: Ramp | null } }>(await dash('GET', `/v1/dash/releases/${ramped}`))
    expect(one.release.ramp?.releaseId).toBe(ramped)
    const none = await ok<{ release: { ramp: Ramp | null } }>(await dash('GET', `/v1/dash/releases/${plain}`))
    expect(none.release.ramp).toBeNull()

    const ramps = await ok<RampsResponse>(await dash('GET', `/v1/dash/ramps?${query}&releases=${ramped},${plain}`))
    expect(ramps.current.map((r) => r.releaseId)).toEqual([ramped])
    expect(ramps.ramps.map((r) => r.releaseId)).toEqual([ramped])
    const framework = await ok<RampsResponse>(
      await dash('GET', `/v1/dash/ramps?${query}&frameworkId=${OTHER_FRAMEWORK}`),
    )
    expect(framework).toEqual({ current: [], ramps: [] })
    expect((await dash('GET', `/v1/dash/ramps?appId=${app}`)).status).toBe(400)

    await ok(await cancel(ramped))
    const ended = await ok<RampsResponse>(await dash('GET', `/v1/dash/ramps?${query}&releases=${ramped}`))
    expect(ended.current).toEqual([])
    expect(ended.ramps[0]).toMatchObject({ state: 'ended', endReason: 'cancelled' })
    const afterCancel = await ok<{ release: { ramp: Ramp | null } }>(await dash('GET', `/v1/dash/releases/${ramped}`))
    expect(afterCancel.release.ramp?.state).toBe('ended')

    const patched = await ok<{ release: Record<string, unknown> }>(
      await dash('PATCH', `/v1/dash/releases/${ramped}`, { rolloutPercent: 50 }),
    )
    expect('ramp' in patched.release).toBe(false)
  })
})
