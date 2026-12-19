import { env, runScheduled } from './target'
import { beforeEach, describe, expect, it } from 'vitest'
import { ITEMS_SQL, LIVE_SQL, STATS_SQL, decide, runChecks } from '../src/checks/run'
import { changeStatements } from '../src/checks/lifecycle'
import { ADMIN_TOKEN, browserCall, consoleCall, seedMember } from './console-helpers'
import {
  DAY,
  HOUR,
  auditRows,
  clearChecks,
  counting,
  counts,
  groups,
  itemsOf,
  markPruned,
  release,
  run,
  setting,
} from './checks-helpers'
import { FRAMEWORK, daysAgo, freshApp } from './helpers'
import { newServerKey, withKeys } from './server-key-helpers'

beforeEach(clearChecks)

/** A failing release: 100 first launches, 20 of them failed. The Wilson lower bound (13%) is far above 5%. */
const BAD = { applied: 80, failed: 20 }
/** A healthy one: 100 first launches, 2 failed. */
const GOOD = { applied: 98, failed: 2 }

describe('failure_rate', () => {
  it('raises an alert when the Wilson lower bound passes the threshold, and not below it', async () => {
    const app = freshApp()
    const bad = await release({ appId: app, channel: 'bad' })
    const good = await release({ appId: app, channel: 'good' })
    await counts(bad, BAD)
    await counts(good, GOOD)
    const result = await run()
    expect(result).toMatchObject({ ok: true, opened: 1, resolved: 0, skipped: 0, error: null })
    const items = await itemsOf(app)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      kind: 'failure_rate',
      severity: 'alert',
      state: 'open',
      number: 1,
      release_id: bad,
      fingerprint: `failure_rate:${bad}`,
      acted_by: 'check:failure_rate',
    })
    const detail = JSON.parse(items[0]?.detail as string)
    expect(detail).toMatchObject({ failed: 20, n: 100, rate: 0.2, threshold: 0.05, minSample: 50 })
    expect(detail.lower).toBeGreaterThan(0.05)
  })

  it('never reuses an item number after the item with the highest one is deleted', async () => {
    const app = freshApp()
    const first = await release({ appId: app, channel: 'one' })
    await counts(first, BAD)
    await run()
    expect((await itemsOf(app)).map((item) => item.number)).toEqual([1])
    await env.DB.prepare('DELETE FROM items WHERE app_id = ?').bind(app).run()
    await env.DB.prepare('DELETE FROM releases WHERE id = ?').bind(first).run()
    const second = await release({ appId: app, channel: 'two' })
    await counts(second, BAD)
    await run()
    const items = await itemsOf(app)
    expect(items.map((item) => [item.number, item.release_id])).toEqual([[2, second]])
    // The old number reaches nothing.
    const old = await consoleCall(`/v1/dash/items/${app}/1`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } })
    expect(old.status).toBe(404)
  })

  it('judges by the lower bound: 8 failures in 100 is a rate above 5% and still no alert', async () => {
    const app = freshApp()
    const id = await release({ appId: app })
    await counts(id, { applied: 92, failed: 8 })
    await run()
    expect(await itemsOf(app)).toEqual([])
  })

  it('needs the minimum sample, 50 by default, and an owner can lower it to 20 but the check never sees fewer', async () => {
    const app = freshApp()
    const small = await release({ appId: app, channel: 'small' })
    await counts(small, { applied: 0, failed: 49 })
    await run()
    expect(await itemsOf(app)).toEqual([])
    await counts(small, { failed: 1 })
    await run()
    expect(await itemsOf(app)).toHaveLength(1)

    const other = freshApp()
    const twenty = await release({ appId: other })
    await counts(twenty, { applied: 0, failed: 20 })
    await run()
    expect(await itemsOf(other)).toEqual([])
    await setting('failure_rate', { threshold: 0.05, minSample: 20 })
    await run()
    expect(await itemsOf(other)).toHaveLength(1)
  })

  it('leaves out `incompatible` failures, as the failure rate does', async () => {
    const app = freshApp()
    const id = await release({ appId: app })
    await counts(id, { applied: 100, incompatible: 500 })
    await run()
    expect(await itemsOf(app)).toEqual([])
  })

  it('uses the owner’s threshold, and nothing when the check is off', async () => {
    const app = freshApp()
    const id = await release({ appId: app })
    await counts(id, { applied: 90, failed: 10 })
    await run()
    expect(await itemsOf(app)).toHaveLength(1)

    const quiet = freshApp()
    const high = await release({ appId: quiet })
    await counts(high, { applied: 90, failed: 10 })
    await setting('failure_rate', { threshold: 0.3, minSample: 50 })
    await run()
    expect(await itemsOf(quiet)).toEqual([])

    const off = freshApp()
    const gone = await release({ appId: off })
    await counts(gone, BAD)
    await setting('failure_rate', { enabled: false, threshold: 0.05, minSample: 50 })
    await run()
    expect(await itemsOf(off)).toEqual([])
  })

  it('counts events that arrive late for a day inside the window, and ignores a day outside it', async () => {
    const app = freshApp()
    const id = await release({ appId: app })
    await counts(id, { applied: 30, failed: 5 })
    await run()
    expect(await itemsOf(app)).toEqual([])
    // A device that was offline reports a day from 13 days ago: still inside the 14-day window.
    await counts(id, { applied: 20, failed: 25, ago: 13 })
    await run()
    expect(await itemsOf(app)).toHaveLength(1)

    const stale = freshApp()
    const old = await release({ appId: stale })
    await counts(old, { applied: 30, failed: 5 })
    // 14 days ago is outside the window of today and the 13 days before it.
    await counts(old, { applied: 20, failed: 25, ago: 14 })
    await run()
    expect(await itemsOf(stale)).toEqual([])
  })

  it('checks a paused release too, and a stopped one never', async () => {
    const app = freshApp()
    const paused = await release({ appId: app, paused: true, channel: 'a' })
    const stopped = await release({ appId: app, enabled: false, channel: 'b' })
    await counts(paused, BAD)
    await counts(stopped, BAD)
    await run()
    expect((await itemsOf(app)).map((i) => i.release_id)).toEqual([paused])
  })
})

describe('regression', () => {
  /** The previous release is healthy (2% of 200); the new one is not (15% of 200). */
  async function pair(app: string, options: { previous?: Partial<Parameters<typeof release>[0]> } = {}) {
    const previous = await release({ appId: app, ...options.previous })
    const current = await release({ appId: app })
    await counts(previous, { applied: 196, failed: 4 })
    await counts(current, { applied: 170, failed: 30 })
    return { previous, current }
  }

  it('raises an alert when the lower bound is above the baseline’s upper bound', async () => {
    const app = freshApp()
    const { previous, current } = await pair(app)
    await setting('failure_rate', { enabled: false, threshold: 0.05, minSample: 50 })
    await run()
    const [item] = await itemsOf(app)
    expect(item).toMatchObject({ kind: 'regression', severity: 'alert', release_id: current })
    expect(JSON.parse(item?.detail as string)).toMatchObject({ previousId: previous, n: 200, failed: 30 })
  })

  it('stays quiet when the two intervals overlap, or either sample is under the minimum', async () => {
    const app = freshApp()
    const previous = await release({ appId: app })
    const current = await release({ appId: app })
    // 2% and 6%: the new release's lower bound (3.4%) is under the baseline's upper bound (5.0%).
    await counts(previous, { applied: 196, failed: 4 })
    await counts(current, { applied: 188, failed: 12 })
    await run()
    expect(await itemsOf(app)).toEqual([])

    const small = freshApp()
    const base = await release({ appId: small })
    const next = await release({ appId: small })
    await counts(base, { applied: 40, failed: 0 })
    await counts(next, { applied: 40, failed: 40 })
    await setting('failure_rate', { enabled: false, threshold: 0.05, minSample: 50 })
    await run()
    expect(await itemsOf(small)).toEqual([])
  })

  it('skips a stopped release as the baseline and uses a paused one', async () => {
    const app = freshApp()
    const good = await release({ appId: app })
    const stopped = await release({ appId: app, enabled: false })
    const current = await release({ appId: app })
    await counts(good, { applied: 196, failed: 4 })
    // The stopped release was bad: as a baseline it would flatter the new release.
    await counts(stopped, { applied: 100, failed: 100 })
    await counts(current, { applied: 170, failed: 30 })
    await setting('failure_rate', { enabled: false, threshold: 0.05, minSample: 50 })
    await run()
    const [item] = await itemsOf(app)
    expect(JSON.parse(item?.detail as string).previousId).toBe(good)

    const other = freshApp()
    const pausedBase = await release({ appId: other, paused: true })
    const next = await release({ appId: other })
    await counts(pausedBase, { applied: 196, failed: 4 })
    await counts(next, { applied: 170, failed: 30 })
    await run()
    const [second] = await itemsOf(other)
    expect(JSON.parse(second?.detail as string).previousId).toBe(pausedBase)
  })

  it('uses a baseline older than 30 days, because the live set does not care about age', async () => {
    const app = freshApp()
    await pair(app, { previous: { createdAt: new Date(Date.now() - 45 * DAY) } })
    await setting('failure_rate', { enabled: false, threshold: 0.05, minSample: 50 })
    await run()
    expect((await itemsOf(app)).map((i) => i.kind)).toEqual(['regression'])
  })

  it('compares only releases on the same framework id', async () => {
    const app = freshApp()
    const other = await release({ appId: app, frameworkId: 'b'.repeat(64) })
    const current = await release({ appId: app })
    await counts(other, { applied: 196, failed: 4 })
    await counts(current, { applied: 170, failed: 30 })
    await setting('failure_rate', { enabled: false, threshold: 0.05, minSample: 50 })
    await run()
    expect(await itemsOf(app)).toEqual([])
  })

  it('picks the same baseline as the release page’s `previous`, with the same numbers', async () => {
    const app = freshApp()
    const oldest = await release({ appId: app })
    const stopped = await release({ appId: app, enabled: false })
    const previous = await release({ appId: app, paused: true })
    const current = await release({ appId: app })
    await counts(oldest, { applied: 100, failed: 100 })
    await counts(stopped, { applied: 100, failed: 100 })
    await counts(previous, { applied: 196, failed: 4 })
    await counts(current, { applied: 170, failed: 30 })
    await setting('failure_rate', { enabled: false, threshold: 0.05, minSample: 50 })
    await run()
    const [item] = await itemsOf(app)
    const detail = JSON.parse(item?.detail as string)

    const owner = await seedMember('viewer')
    const page = await consoleCall(`/v1/dash/releases/${current}`, { headers: { cookie: owner.cookie } })
    const body = (await page.json()) as { previous: { id: string; summary: { failureRate: number } } }
    expect(detail.previousId).toBe(previous)
    expect(body.previous.id).toBe(detail.previousId)
    expect(body.previous.summary.failureRate).toBeCloseTo(detail.previous.rate, 12)
  })

  it('does not check a release whose previous release is outside the live set, and counts it and a cut-off release once each in `skipped`', async () => {
    const app = freshApp()
    const ids = [await release({ appId: app }), await release({ appId: app }), await release({ appId: app })]
    await counts(ids[0] as string, { applied: 196, failed: 4 })
    await counts(ids[1] as string, { applied: 100, failed: 100 })
    await counts(ids[2] as string, { applied: 196, failed: 4 })
    await setting('failure_rate', { enabled: false, threshold: 0.05, minSample: 50 })
    // A cap of 2 keeps the newest two. The oldest is not checked (1), and the middle one's baseline is gone (1): it
    // raises no regression even though it is far worse than the oldest. The newest compares with the middle one.
    const result = await run(new Date(), { releaseCap: 2 })
    expect(result.skipped).toBe(2)
    expect(await itemsOf(app)).toEqual([])
    // No cap in the way: nothing is skipped, and the middle release's regression is found.
    const full = await run()
    expect(full.skipped).toBe(0)
    expect((await itemsOf(app)).map((i) => i.release_id)).toEqual([ids[1]])
  })

  it('leaves the open items of a release past the release cap as they are', async () => {
    const app = freshApp()
    const old = await release({ appId: app, channel: 'a' })
    await counts(old, BAD)
    const t0 = new Date()
    await run(t0)
    expect((await itemsOf(app)).map((i) => [i.release_id, i.state])).toEqual([[old, 'open']])
    // Two newer enabled releases push it past a cap of 2. It is not judged, so no run counts it clean.
    await release({ appId: app, channel: 'b' })
    await release({ appId: app, channel: 'c' })
    for (const hours of [1, 2, 3]) {
      const result = await run(new Date(t0.getTime() + hours * HOUR), { releaseCap: 2 })
      expect(result).toMatchObject({ resolved: 0 })
    }
    const [item] = await itemsOf(app)
    expect(item).toMatchObject({ release_id: old, state: 'open', clean_runs: 0 })
    expect(await auditRows('item.resolved')).toEqual([])
    // With the cap lifted, the release is judged again and the alert resolves after its clean runs as usual.
    await counts(old, { applied: 200, failed: 0 })
    await run(new Date(t0.getTime() + 4 * HOUR))
    await run(new Date(t0.getTime() + 5 * HOUR))
    expect((await itemsOf(app))[0]?.state).toBe('resolved')
  })

  it('leaves the regression item of a release whose previous release is past the release cap', async () => {
    const app = freshApp()
    const base = await release({ appId: app })
    const worse = await release({ appId: app })
    await counts(base, { applied: 196, failed: 4 })
    await counts(worse, { applied: 100, failed: 100 })
    await setting('failure_rate', { enabled: false, threshold: 0.05, minSample: 50 })
    const t0 = new Date()
    await run(t0)
    expect((await itemsOf(app)).map((i) => [i.release_id, i.kind, i.state])).toEqual([[worse, 'regression', 'open']])
    // A newer release on another channel pushes the baseline past a cap of 2: the middle release is judged, with no
    // previous release in the live set, and its regression item is left alone.
    await release({ appId: app, channel: 'other' })
    await run(new Date(t0.getTime() + HOUR), { releaseCap: 2 })
    await run(new Date(t0.getTime() + 2 * HOUR), { releaseCap: 2 })
    expect((await itemsOf(app)).map((i) => [i.release_id, i.state, i.clean_runs])).toEqual([[worse, 'open', 0]])
  })

  it('still resolves the items of a release that was stopped, when the live set is cut by the cap', async () => {
    const app = freshApp()
    const bad = await release({ appId: app, channel: 'a' })
    await counts(bad, BAD)
    const t0 = new Date()
    await run(t0)
    expect((await itemsOf(app)).map((i) => i.state)).toEqual(['open'])
    // Stopped, so it is no longer in the live set. Two newer releases make the live read truncated as well.
    await env.DB.prepare('UPDATE releases SET enabled = 0 WHERE id = ?').bind(bad).run()
    await release({ appId: app, channel: 'b' })
    await release({ appId: app, channel: 'c' })
    await release({ appId: app, channel: 'd' })
    await run(new Date(t0.getTime() + HOUR), { releaseCap: 2 })
    const second = await run(new Date(t0.getTime() + 2 * HOUR), { releaseCap: 2 })
    expect(second.resolved).toBe(1)
    expect((await itemsOf(app)).map((i) => i.state)).toEqual(['resolved'])
  })

  it('does not count a first release as skipped when the live set holds everything', async () => {
    const app = freshApp()
    await release({ appId: app })
    expect((await run()).skipped).toBe(0)
  })
})

describe('no_healthy_launches', () => {
  it('raises an alert for a live release with 20 downloads and no applied launch after 6 hours', async () => {
    const app = freshApp()
    const id = await release({ appId: app, createdAt: new Date(Date.now() - 7 * HOUR) })
    await counts(id, { downloaded: 20 })
    await run()
    const [item] = await itemsOf(app)
    expect(item).toMatchObject({ kind: 'no_healthy_launches', severity: 'alert', release_id: id })
    expect(JSON.parse(item?.detail as string)).toMatchObject({ downloaded: 20, applied: 0, thresholdHours: 6 })
  })

  it('stays quiet under 6 hours, under 20 downloads, with one applied launch, or when paused', async () => {
    const app = freshApp()
    const young = await release({ appId: app, channel: 'young', createdAt: new Date(Date.now() - 5 * HOUR) })
    const few = await release({ appId: app, channel: 'few' })
    const working = await release({ appId: app, channel: 'working' })
    const paused = await release({ appId: app, channel: 'paused', paused: true })
    await counts(young, { downloaded: 50 })
    await counts(few, { downloaded: 19 })
    await counts(working, { downloaded: 50, applied: 1 })
    await counts(paused, { downloaded: 50 })
    await run()
    expect(await itemsOf(app)).toEqual([])
  })

  it('counts the hours from `updated_at` when it is set', async () => {
    const app = freshApp()
    const id = await release({
      appId: app,
      createdAt: new Date(Date.now() - 10 * DAY),
      updatedAt: new Date(Date.now() - 2 * HOUR),
    })
    await counts(id, { downloaded: 30 })
    await run()
    expect(await itemsOf(app)).toEqual([])
    await run(new Date(Date.now() + 5 * HOUR))
    expect(await itemsOf(app)).toHaveLength(1)
  })
})

describe('rollout_waiting', () => {
  const waiting = (app: string, overrides: Partial<Parameters<typeof release>[0]> = {}) =>
    release({
      appId: app,
      percent: 50,
      createdAt: new Date(Date.now() - 10 * DAY),
      updatedAt: new Date(Date.now() - 25 * HOUR),
      ...overrides,
    })

  it('reminds about a healthy rollout that has not changed for over 24 hours, and writes no audit row', async () => {
    const app = freshApp()
    const id = await waiting(app)
    await counts(id, GOOD)
    await run()
    const [item] = await itemsOf(app)
    expect(item).toMatchObject({ kind: 'rollout_waiting', severity: 'reminder', release_id: id, state: 'open' })
    expect(JSON.parse(item?.detail as string)).toMatchObject({ rolloutPercent: 50, thresholdHours: 24, n: 100 })
    expect(await auditRows('item.opened', 'item.resolved')).toEqual([])
  })

  it('stays quiet at 100%, inside 24 hours, with a sample under 50, when paused, or when the release is failing', async () => {
    const app = freshApp()
    const cases = {
      done: await waiting(app, { percent: 100, channel: 'a' }),
      fresh: await waiting(app, { updatedAt: new Date(Date.now() - 23 * HOUR), channel: 'b' }),
      small: await waiting(app, { channel: 'c' }),
      paused: await waiting(app, { paused: true, channel: 'd' }),
      failing: await waiting(app, { channel: 'e' }),
    }
    await counts(cases.done, GOOD)
    await counts(cases.fresh, GOOD)
    await counts(cases.small, { applied: 40, failed: 0 })
    await counts(cases.paused, GOOD)
    await counts(cases.failing, { applied: 90, failed: 10 })
    await run()
    expect((await itemsOf(app)).map((i) => i.kind)).toEqual(['failure_rate'])
  })

  it('writes no audit row when the check opens or resolves a reminder', async () => {
    const app = freshApp()
    const id = await waiting(app)
    await counts(id, GOOD)
    await run()
    // Healthy until two clean runs: the condition goes false once the rollout reaches 100%.
    await env.DB.prepare('UPDATE releases SET rollout_percent = 100 WHERE id = ?').bind(id).run()
    await run(new Date(Date.now() + 15 * 60_000))
    await run(new Date(Date.now() + 30 * 60_000))
    expect((await itemsOf(app))[0]?.state).toBe('resolved')
    expect(await auditRows('item.opened', 'item.resolved', 'item.updated')).toEqual([])
  })
})

describe('new_error_group', () => {
  const MANY = { applied: 98, failed: 2 }

  it('raises a report at the threshold, with the largest groups in its detail', async () => {
    const app = freshApp()
    const id = await release({ appId: app })
    await counts(id, MANY)
    await groups(id, [
      ['3217.3301.40', 38, 12],
      ['10.11.12', 20],
      ['5.6.7', 19],
      ['1.2.3', 25, 1],
      ['8.9.10', 30],
    ])
    const result = await run()
    expect(result).toMatchObject({ ok: true, opened: 1, error: null })
    const [item] = await itemsOf(app)
    expect(item).toMatchObject({
      kind: 'new_error_group',
      severity: 'report',
      state: 'open',
      release_id: id,
      fingerprint: `new_error_group:${id}`,
      title: 'New error group with 38 reports',
      acted_by: 'check:new_error_group',
    })
    expect(JSON.parse(item?.detail as string)).toEqual({
      groups: [
        { key: [3217, 3301, 40], top: 3217, reports: 38, failed: 12 },
        { key: [8, 9, 10], top: 8, reports: 30, failed: 0 },
        { key: [1, 2, 3], top: 1, reports: 25, failed: 1 },
      ],
      applied: 98,
      threshold: 20,
      minSample: 50,
    })
    expect(await auditRows('item.opened')).toEqual([])
  })

  it('counts reports less err, and stays quiet below the threshold', async () => {
    const app = freshApp()
    const id = await release({ appId: app })
    await counts(id, MANY)
    await groups(id, [
      ['1.2.3', 19],
      ['4.5.6', 40, 0, 21],
    ])
    await run()
    expect(await itemsOf(app)).toEqual([])
    await setting('new_error_group', { threshold: 19, minSample: 50 })
    await run()
    expect(await itemsOf(app)).toHaveLength(1)
  })

  it('needs the minimum sample of applied events, and ignores groups first seen before yesterday', async () => {
    const app = freshApp()
    const small = await release({ appId: app, channel: 'small' })
    const old = await release({ appId: app, channel: 'old' })
    await counts(small, { applied: 49 })
    await counts(old, { applied: 100 })
    await groups(small, [['1.2.3', 500]])
    await groups(old, [['1.2.3', 500]], 2)
    await run()
    expect(await itemsOf(app)).toEqual([])
    await counts(small, { applied: 1 })
    await run()
    expect((await itemsOf(app)).map((item) => item.release_id)).toEqual([small])
  })

  it('never pauses a release, even with auto-pause on and a failing release', async () => {
    const app = freshApp()
    const id = await release({ appId: app })
    await counts(id, BAD)
    await groups(id, [['1.2.3', 90, 40]])
    await setting('failure_rate', { threshold: 0.05, minSample: 50, autoPause: true })
    await run()
    const kinds = (await itemsOf(app)).map((item) => [item.kind, item.auto_paused_at === null])
    expect(kinds).toEqual([
      ['failure_rate', false],
      ['new_error_group', true],
    ])
    const paused = await env.DB.prepare('SELECT COUNT(*) AS n FROM audit WHERE action = ? AND detail LIKE ?')
      .bind('release.paused', '%new_error_group%')
      .first<{ n: number }>()
    expect(paused?.n).toBe(0)
  })

  it('resolves after two clean runs, and is off when switched off', async () => {
    const app = freshApp()
    const id = await release({ appId: app })
    await counts(id, MANY)
    await groups(id, [['1.2.3', 30]])
    await run()
    await env.DB.prepare('DELETE FROM error_groups').run()
    await run(new Date(Date.now() + 15 * 60_000))
    expect((await itemsOf(app))[0]?.state).toBe('open')
    await run(new Date(Date.now() + 30 * 60_000))
    expect((await itemsOf(app))[0]?.state).toBe('resolved')

    const other = freshApp()
    const off = await release({ appId: other })
    await counts(off, MANY)
    await groups(off, [['1.2.3', 30]])
    await setting('new_error_group', { enabled: false, threshold: 20, minSample: 50 })
    await run()
    expect(await itemsOf(other)).toEqual([])
  })

  it('leaves its open items as they are when the read fails', async () => {
    const app = freshApp()
    const id = await release({ appId: app })
    await counts(id, MANY)
    await groups(id, [['1.2.3', 30]])
    await run()
    await env.DB.prepare('DELETE FROM error_groups').run()
    const failing = new Proxy(env.DB, {
      get(target, property) {
        if (property === 'prepare') {
          return (sql: string) => {
            if (sql.includes('FROM error_groups')) throw new Error('read failed')
            return target.prepare(sql)
          }
        }
        const value = Reflect.get(target, property) as unknown
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value
      },
    })
    for (const minutes of [15, 30, 45]) {
      const result = await run(new Date(Date.now() + minutes * 60_000), {}, { DB: failing })
      expect(result).toMatchObject({ ok: true, error: expect.stringContaining('error_groups: read failed') })
    }
    expect(await itemsOf(app)).toMatchObject([{ state: 'open', clean_runs: 0 }])
  })
})

describe('server_outdated', () => {
  it('raises nothing when the device Worker is as new as the console', async () => {
    await run()
    expect(await itemsOf('*')).toEqual([])
  })

  it('raises one alert for the deployment when the device Worker has no schema (a v4.1 Worker)', async () => {
    const result = await run(new Date(), {}, { DEVICE: env.DEVICE_OLD })
    expect(result).toMatchObject({ ok: true, opened: 1, error: null })
    const [item] = await itemsOf('*')
    expect(item).toMatchObject({
      kind: 'server_outdated',
      severity: 'alert',
      fingerprint: 'server_outdated:*',
      app_id: '*',
      number: 1,
      release_id: null,
      state: 'open',
    })
    expect(JSON.parse(item?.detail as string)).toEqual({ deviceSchema: null, consoleSchema: __TORQ_SCHEMA__ })
    // The alert has no release, so its audit row has no target.
    expect(await auditRows('item.opened')).toEqual([
      {
        actor: 'check:server_outdated',
        action: 'item.opened',
        target: null,
        detail: { appId: '*', number: 1, kind: 'server_outdated' },
      },
    ])
    // Again: still one item, still open.
    await run(new Date(Date.now() + 15 * 60_000), {}, { DEVICE: env.DEVICE_OLD })
    expect(await itemsOf('*')).toHaveLength(1)
  })

  it('raises one when the device Worker’s schema is below the console’s, and resolves after two clean runs', async () => {
    const older = {
      fetch: () => Response.json({ ok: true, version: 'x', schema: __TORQ_SCHEMA__ - 1 }),
    } as unknown as Fetcher
    await run(new Date(), {}, { DEVICE: older })
    expect((await itemsOf('*'))[0]?.state).toBe('open')
    await run(new Date(Date.now() + 15 * 60_000))
    expect((await itemsOf('*'))[0]).toMatchObject({ state: 'open', clean_runs: 1 })
    await run(new Date(Date.now() + 30 * 60_000))
    expect((await itemsOf('*'))[0]?.state).toBe('resolved')
    expect(await auditRows('item.resolved')).toEqual([
      {
        actor: 'check:server_outdated',
        action: 'item.resolved',
        target: null,
        detail: { appId: '*', number: 1, kind: 'server_outdated' },
      },
    ])
  })

  it('records a failed health fetch in check_runs.error and raises nothing, and leaves an open item alone', async () => {
    await run(new Date(), {}, { DEVICE: env.DEVICE_OLD })
    const broken = { fetch: () => Promise.reject(new Error('no route')) } as unknown as Fetcher
    const result = await run(new Date(Date.now() + 15 * 60_000), {}, { DEVICE: broken })
    expect(result.ok).toBe(true)
    expect(result.error).toMatch(/device_health: no route/)
    expect(await env.DB.prepare('SELECT ok, error FROM check_runs ORDER BY id DESC LIMIT 1').first()).toEqual({
      ok: 1,
      error: 'device_health: no route',
    })
    // The failed fetch decided nothing: the item is neither cleaner nor resolved.
    expect((await itemsOf('*'))[0]).toMatchObject({ state: 'open', clean_runs: 0 })
  })

  it('is skipped without a DEVICE binding, as on Docker', async () => {
    const result = await run(new Date(), {}, { DEVICE: undefined })
    expect(result).toMatchObject({ ok: true, error: null })
    expect(await itemsOf('*')).toEqual([])
  })
})

describe('server_keys', () => {
  /** A device Worker whose health reports these keys, as the Fetcher that `DEVICE` is on Cloudflare. */
  const healthOf = (current: string | null, previous: string | null = null) =>
    ({
      fetch: () =>
        Response.json({
          ok: true,
          version: 'x',
          schema: __TORQ_SCHEMA__,
          protocol: 2,
          serverKey: current === null ? null : `${current}:AAAA`,
          serverKeySlot: current === null ? null : 'A',
          previousServerKeyId: previous,
          previousServerKeySlot: previous === null ? null : 'B',
        }),
    }) as unknown as Fetcher
  /** A binary row, and by default a release for the app: the check looks only at apps that have one. */
  const signedBinary = async (app: string, signed = 1, released = true) => {
    await env.DB.prepare(
      `INSERT INTO binaries (app_id, platform, framework_id, binary_version, first_seen, min_seq, signed_answers)
       VALUES (?, 'ios', ?, '1.0.0', '2026-12-01T00:00:00.000Z', 0, ?)`,
    )
      .bind(app, FRAMEWORK, signed)
      .run()
    if (released) await release({ appId: app })
  }
  const statement = (app: string, keyId: string) =>
    env.DB.prepare(
      "INSERT INTO server_statements (app_id, seq, key_id, statement, signature, uploaded_at) VALUES (?, 1, ?, 's', 'g', 'now')",
    )
      .bind(app, keyId)
      .run()
  const at = (minutes: number) => new Date(Date.now() + minutes * 60_000)

  it('raises nothing for an app whose binaries do not use signed answers, with or without a statement', async () => {
    const app = freshApp()
    await signedBinary(app, 0)
    const result = await run(new Date(), {}, { DEVICE: healthOf(null) })
    expect(result).toMatchObject({ ok: true, opened: 0 })
    expect(await itemsOf(app)).toEqual([])
  })

  it('raises nothing for an app with signed binaries and no release, so a forged launch opens no alert', async () => {
    const forged = freshApp()
    await signedBinary(forged, 1, false)
    const result = await run(new Date(), {}, { DEVICE: healthOf('aaaaaaaa') })
    expect(result).toMatchObject({ ok: true, opened: 0 })
    expect(await itemsOf(forged)).toEqual([])
    // The same app alerts once it has a release.
    await release({ appId: forged })
    await run(at(15), {}, { DEVICE: healthOf('aaaaaaaa') })
    expect((await itemsOf(forged)).map((i) => i.kind)).toEqual(['server_keys'])
  })

  it('raises an alert for an app with signed binaries and no statement, naming the app and the fix', async () => {
    const app = freshApp()
    await signedBinary(app)
    const result = await run(new Date(), {}, { DEVICE: healthOf('aaaaaaaa') })
    expect(result).toMatchObject({ ok: true, opened: 1, error: null })
    const [item] = await itemsOf(app)
    expect(item).toMatchObject({
      kind: 'server_keys',
      severity: 'alert',
      fingerprint: `server_keys:${app}`,
      app_id: app,
      number: 1,
      release_id: null,
      state: 'open',
    })
    expect(JSON.parse(item?.detail as string)).toEqual({ reason: 'no_statement' })
    expect(await auditRows('item.opened')).toEqual([
      {
        actor: 'check:server_keys',
        action: 'item.opened',
        target: null,
        detail: { appId: app, number: 1, kind: 'server_keys' },
      },
    ])
    const sent = await env.DB.prepare('SELECT platform, channel FROM items WHERE app_id = ?').bind(app).first()
    expect(sent).toEqual({ platform: null, channel: null })
  })

  it('raises one when the statement names a key the server does not hold, and the current or previous key clears it', async () => {
    const app = freshApp()
    await signedBinary(app)
    await statement(app, 'bbbbbbbb')
    await run(new Date(), {}, { DEVICE: healthOf('aaaaaaaa') })
    const [item] = await itemsOf(app)
    expect(item).toMatchObject({ kind: 'server_keys', state: 'open' })
    expect(JSON.parse(item?.detail as string)).toEqual({ reason: 'key_missing' })
    // The previous slot holds it: the server can sign, so the finding is gone, and two clean runs resolve the item.
    await run(at(15), {}, { DEVICE: healthOf('aaaaaaaa', 'bbbbbbbb') })
    expect((await itemsOf(app))[0]).toMatchObject({ state: 'open', clean_runs: 1 })
    await run(at(30), {}, { DEVICE: healthOf('bbbbbbbb') })
    expect((await itemsOf(app))[0]?.state).toBe('resolved')
  })

  it('treats a server older than v2 as holding no key', async () => {
    const app = freshApp()
    await signedBinary(app)
    await statement(app, 'bbbbbbbb')
    await run(new Date(), {}, { DEVICE: env.DEVICE_OLD })
    expect((await itemsOf(app)).map((i) => i.kind)).toEqual(['server_keys'])
  })

  it('raises one item per app, and clears each when its statement is fixed', async () => {
    const [x, y] = [freshApp(), freshApp()]
    await Promise.all([signedBinary(x), signedBinary(y)])
    await statement(y, 'aaaaaaaa')
    await run(new Date(), {}, { DEVICE: healthOf('aaaaaaaa') })
    expect((await itemsOf(x)).map((i) => i.state)).toEqual(['open'])
    expect(await itemsOf(y)).toEqual([])
    await statement(x, 'aaaaaaaa')
    await run(at(15), {}, { DEVICE: healthOf('aaaaaaaa') })
    await run(at(30), {}, { DEVICE: healthOf('aaaaaaaa') })
    expect((await itemsOf(x)).map((i) => i.state)).toEqual(['resolved'])
  })

  it('is undecided when health fails: an open item stays as it is, and the note names the cause', async () => {
    const app = freshApp()
    await signedBinary(app)
    await run(new Date(), {}, { DEVICE: healthOf(null) })
    const broken = { fetch: () => Promise.reject(new Error('no route')) } as unknown as Fetcher
    const result = await run(at(15), {}, { DEVICE: broken })
    expect(result.error).toMatch(/device_health: no route/)
    expect((await itemsOf(app))[0]).toMatchObject({ state: 'open', clean_runs: 0 })
  })

  it('raises nothing when the kind is off', async () => {
    const app = freshApp()
    await signedBinary(app)
    await setting('server_keys', { enabled: false })
    const result = await run(new Date(), {}, { DEVICE: healthOf(null) })
    expect(result.opened).toBe(0)
    expect(await itemsOf(app)).toEqual([])
  })

  it('asks its own health function on Docker, where there is no DEVICE binding', async () => {
    const app = freshApp()
    const key = await newServerKey()
    await signedBinary(app)
    await statement(app, key.keyId)
    const docker = { DEVICE: undefined }
    // No key in the process: the statement names one it does not hold.
    await withKeys({}, async () => {
      await run(new Date(), {}, docker)
    })
    expect((await itemsOf(app))[0]).toMatchObject({ kind: 'server_keys', state: 'open' })
    // The key is in a slot: the finding clears.
    const keys = { TORQ_SERVER_KEY_A: key.secret, TORQ_SERVER_KEY_CURRENT: 'A' }
    await withKeys(keys, async () => {
      await run(at(15), {}, { ...docker, ...keys })
      await run(at(30), {}, { ...docker, ...keys })
    })
    expect((await itemsOf(app))[0]?.state).toBe('resolved')
  })

  it('does not count a key in a slot that does not parse as held', async () => {
    const app = freshApp()
    const key = await newServerKey()
    await signedBinary(app)
    await statement(app, key.keyId)
    // The secret is the right key with a byte cut off: the slot does not parse, so health lists no key.
    const keys = { TORQ_SERVER_KEY_A: key.secret.slice(0, -8), TORQ_SERVER_KEY_CURRENT: 'A' }
    await withKeys(keys, async () => {
      await run(new Date(), {}, { DEVICE: undefined, ...keys })
    })
    expect(JSON.parse((await itemsOf(app))[0]?.detail as string)).toEqual({ reason: 'key_missing' })
  })
})

describe('auto-pause', () => {
  async function failing(app: string) {
    const id = await release({ appId: app, percent: 40 })
    await counts(id, BAD)
    return id
  }
  const paused = async (id: string) =>
    (await env.DB.prepare('SELECT paused, updated_at FROM releases WHERE id = ?').bind(id).first()) as {
      paused: number
      updated_at: string | null
    }

  it('pauses a live release when the failure-rate alert opens, with the check as the actor', async () => {
    const app = freshApp()
    const id = await failing(app)
    await setting('failure_rate', { threshold: 0.05, minSample: 50, autoPause: true })
    const now = new Date()
    await run(now)
    expect(await paused(id)).toEqual({ paused: 1, updated_at: now.toISOString() })
    expect((await itemsOf(app))[0]?.auto_paused_at).toBe(now.toISOString())
    expect(await auditRows('release.paused')).toEqual([
      { actor: 'check:failure_rate', action: 'release.paused', target: id, detail: { percent: 40 } },
    ])
  })

  it('never pauses by default', async () => {
    const id = await failing(freshApp())
    await run()
    expect((await paused(id)).paused).toBe(0)
    expect(await auditRows('release.paused')).toEqual([])
  })

  it('pauses once per item, and not again after a member unpauses it', async () => {
    const app = freshApp()
    const id = await failing(app)
    await setting('failure_rate', { threshold: 0.05, minSample: 50, autoPause: true })
    await run()
    expect((await paused(id)).paused).toBe(1)

    await env.DB.prepare('UPDATE releases SET paused = 0 WHERE id = ?').bind(id).run()
    await run(new Date(Date.now() + 15 * 60_000))
    await run(new Date(Date.now() + 30 * 60_000))
    expect((await paused(id)).paused).toBe(0)
    expect(await auditRows('release.paused')).toHaveLength(1)

    // Not even once the item has resolved and reopened: `auto_paused_at` stays for good.
    await env.DB.prepare('UPDATE items SET state = ?, quiet_until = NULL WHERE app_id = ?').bind('resolved', app).run()
    await run(new Date(Date.now() + 45 * 60_000))
    expect((await itemsOf(app))[0]?.state).toBe('open')
    expect((await paused(id)).paused).toBe(0)
    expect(await auditRows('release.paused')).toHaveLength(1)
  })

  it('does not pause a release that is already paused or stopped, or write a second row for it', async () => {
    const app = freshApp()
    const alreadyPaused = await release({ appId: app, paused: true, channel: 'a' })
    await counts(alreadyPaused, BAD)
    await setting('failure_rate', { threshold: 0.05, minSample: 50, autoPause: true })
    await run()
    expect(await auditRows('release.paused')).toEqual([])
    expect((await itemsOf(app))[0]?.auto_paused_at).toBeNull()
  })

  it('does not pause for a regression alert, which is no failure-rate alert', async () => {
    const app = freshApp()
    const previous = await release({ appId: app })
    const current = await release({ appId: app })
    await counts(previous, { applied: 196, failed: 4 })
    await counts(current, { applied: 170, failed: 30 })
    await setting('failure_rate', { enabled: false, threshold: 0.05, minSample: 50, autoPause: true })
    await run()
    expect((await paused(current)).paused).toBe(0)
  })

  it('does not pause while a member has acknowledged the item', async () => {
    const app = freshApp()
    const id = await failing(app)
    await run()
    const member = await seedMember('releaser')
    const ack = await browserCall(`/v1/dash/items/${app}/1`, { body: { state: 'acknowledged' }, cookie: member.cookie })
    expect(ack.status).toBe(200)
    await setting('failure_rate', { threshold: 0.05, minSample: 50, autoPause: true })
    await run(new Date(Date.now() + 15 * 60_000))
    expect((await paused(id)).paused).toBe(0)
  })
})

describe('the lease', () => {
  it('stops a second run at once while one holds the lease, and writes nothing', async () => {
    const app = freshApp()
    const id = await release({ appId: app })
    await counts(id, BAD)
    const now = new Date()
    await env.DB.prepare("INSERT INTO lease (name, holder, expires_at) VALUES ('checks', 'other-run', ?)")
      .bind(new Date(now.getTime() + 5 * 60_000).toISOString())
      .run()
    expect(
      await runChecks({ DB: env.DB, BUNDLES: env.BUNDLES, DEVICE: env.DEVICE }, new Date(now.getTime() + 60_000)),
    ).toEqual({
      ran: false,
    })
    expect(await itemsOf(app)).toEqual([])
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM check_runs').first('n')).toBe(0)
    // The holder is untouched.
    expect(await env.DB.prepare("SELECT holder FROM lease WHERE name = 'checks'").first('holder')).toBe('other-run')
  })

  it('takes over a lease that has run out, and gives its own back when the run ends', async () => {
    const id = await release({ appId: freshApp() })
    await counts(id, GOOD)
    const now = new Date()
    await env.DB.prepare("INSERT INTO lease (name, holder, expires_at) VALUES ('checks', 'dead-run', ?)")
      .bind(new Date(now.getTime() - 1000).toISOString())
      .run()
    expect((await run(now)).ok).toBe(true)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM lease').first('n')).toBe(0)
    // So the next run, a moment later, is not held up.
    expect((await run(new Date(now.getTime() + 1000))).ok).toBe(true)
  })

  it('lets only one of two runs started together go on', async () => {
    const id = await release({ appId: freshApp() })
    await counts(id, GOOD)
    const results = await Promise.all([
      runChecks({ DB: env.DB, BUNDLES: env.BUNDLES, DEVICE: env.DEVICE }, new Date()),
      runChecks({ DB: env.DB, BUNDLES: env.BUNDLES, DEVICE: env.DEVICE }, new Date()),
    ])
    expect(results.filter((r) => r.ran)).toHaveLength(1)
  })
})

describe('item lifecycle', () => {
  const later = (minutes: number) => new Date(Date.now() + minutes * 60_000)
  async function failingApp() {
    const app = freshApp()
    const id = await release({ appId: app })
    await counts(id, BAD)
    return { app, id }
  }

  it('none → open: a new alert writes `item.opened`, numbered from 1 per app', async () => {
    const { app, id } = await failingApp()
    const second = await release({ appId: app, channel: 'beta' })
    await counts(second, BAD)
    const result = await run()
    expect(result.opened).toBe(2)
    expect((await itemsOf(app)).map((i) => i.number)).toEqual([1, 2])
    const rows = await auditRows('item.opened')
    expect(rows).toHaveLength(2)
    expect(rows).toContainEqual({
      actor: 'check:failure_rate',
      action: 'item.opened',
      target: id,
      detail: { appId: app, number: 1, kind: 'failure_rate' },
    })
    expect(rows.every((r) => r.detail !== null && !('reopened' in r.detail))).toBe(true)
  })

  it('a true condition updates the same row and writes no audit row, and resets the clean runs', async () => {
    const { app } = await failingApp()
    await run(later(0))
    const opened = (await itemsOf(app))[0] as { id: number; first_at: string }
    await env.DB.prepare('UPDATE items SET clean_runs = 1').run()
    const second = later(15)
    await run(second)
    const [item] = await itemsOf(app)
    expect(item).toMatchObject({ id: opened.id, number: 1, first_at: opened.first_at, clean_runs: 0, state: 'open' })
    expect(item?.last_at).toBe(second.toISOString())
    expect(await auditRows('item.opened')).toHaveLength(1)
    expect(await itemsOf(app)).toHaveLength(1)
  })

  it('open → resolved after two clean runs in a row, with `item.resolved`; one clean run resolves nothing', async () => {
    const { app, id } = await failingApp()
    await run()
    await env.DB.prepare('DELETE FROM stats').run()
    await run(later(15))
    expect((await itemsOf(app))[0]).toMatchObject({ state: 'open', clean_runs: 1 })
    expect(await auditRows('item.resolved')).toEqual([])
    await run(later(30))
    expect((await itemsOf(app))[0]).toMatchObject({ state: 'resolved', acted_by: 'check:failure_rate' })
    expect(await auditRows('item.resolved')).toEqual([
      {
        actor: 'check:failure_rate',
        action: 'item.resolved',
        target: id,
        detail: { appId: app, number: 1, kind: 'failure_rate' },
      },
    ])
  })

  it('a true run between two clean runs starts the count again', async () => {
    const { app, id } = await failingApp()
    await run()
    await env.DB.prepare('DELETE FROM stats').run()
    await run(later(15))
    await counts(id, BAD)
    await run(later(30))
    await env.DB.prepare('DELETE FROM stats').run()
    await run(later(45))
    expect((await itemsOf(app))[0]).toMatchObject({ state: 'open', clean_runs: 1 })
  })

  it('resolved → open by a check reopens the same row: `item.opened` with `reopened: true`, first_at now, notification cleared', async () => {
    const { app, id } = await failingApp()
    await run()
    await env.DB.prepare('DELETE FROM stats').run()
    await run(later(15))
    await run(later(30))
    await env.DB.prepare("UPDATE items SET last_notified_at = '2026-12-01T00:00:00.000Z'").run()
    await counts(id, BAD)
    const at = later(45)
    await run(at)
    const items = await itemsOf(app)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      number: 1,
      state: 'open',
      first_at: at.toISOString(),
      // Cleared by the reopen, then set by the same run's notify step: the stale 2026-12-01 value is gone.
      last_notified_at: at.toISOString(),
      clean_runs: 0,
    })
    const rows = await auditRows('item.opened')
    expect(rows).toHaveLength(2)
    expect(rows[1]).toEqual({
      actor: 'check:failure_rate',
      action: 'item.opened',
      target: id,
      detail: { appId: app, number: 1, kind: 'failure_rate', reopened: true },
    })
  })

  it('open → acknowledged by a member writes `item.updated`; the check leaves it acknowledged inside quiet_until', async () => {
    const { app, id } = await failingApp()
    await run()
    const member = await seedMember('releaser')
    const now = Date.now()
    const ack = await browserCall(`/v1/dash/items/${app}/1`, { body: { state: 'acknowledged' }, cookie: member.cookie })
    expect(ack.status).toBe(200)
    expect(await auditRows('item.updated')).toEqual([
      {
        actor: `user:${member.userId}`,
        action: 'item.updated',
        target: id,
        detail: { appId: app, number: 1, kind: 'failure_rate', state: 'acknowledged' },
      },
    ])
    const [acked] = await itemsOf(app)
    expect(acked?.state).toBe('acknowledged')
    expect(Date.parse(acked?.quiet_until as string)).toBeGreaterThan(now + 23 * HOUR)

    await run(later(60))
    expect((await itemsOf(app))[0]).toMatchObject({ state: 'acknowledged', clean_runs: 0 })
    expect(await auditRows('item.opened')).toHaveLength(1)
  })

  it('acknowledged → open after quiet_until, when the condition is still true: first_at now, and no audit row', async () => {
    const { app } = await failingApp()
    await run()
    const member = await seedMember('releaser')
    await browserCall(`/v1/dash/items/${app}/1`, { body: { state: 'acknowledged' }, cookie: member.cookie })
    await env.DB.prepare("UPDATE items SET last_notified_at = '2026-12-01T00:00:00.000Z'").run()
    const before = (await auditRows()).length
    const at = new Date(Date.now() + 25 * HOUR)
    await run(at)
    expect((await itemsOf(app))[0]).toMatchObject({
      state: 'open',
      first_at: at.toISOString(),
      quiet_until: null,
      // The check cleared it, and the same run's notify step marked the reopened alert as sent.
      last_notified_at: at.toISOString(),
    })
    expect(await auditRows()).toHaveLength(before)
  })

  it('an acknowledged item whose condition clears resolves after two clean runs, with `item.resolved`', async () => {
    const { app } = await failingApp()
    await run()
    const member = await seedMember('releaser')
    await browserCall(`/v1/dash/items/${app}/1`, { body: { state: 'acknowledged' }, cookie: member.cookie })
    await env.DB.prepare('DELETE FROM stats').run()
    await run(later(15))
    await run(later(30))
    expect((await itemsOf(app))[0]?.state).toBe('resolved')
    expect(await auditRows('item.resolved')).toHaveLength(1)
  })

  it('a manually resolved item stays resolved until quiet_until passes, then a true condition reopens it', async () => {
    const { app } = await failingApp()
    await run()
    const member = await seedMember('releaser')
    const resolved = await browserCall(`/v1/dash/items/${app}/1`, {
      body: { state: 'resolved' },
      cookie: member.cookie,
    })
    expect(resolved.status).toBe(200)
    await run(later(60))
    expect((await itemsOf(app))[0]?.state).toBe('resolved')
    const at = new Date(Date.now() + 25 * HOUR)
    await run(at)
    expect((await itemsOf(app))[0]).toMatchObject({ state: 'open', first_at: at.toISOString() })
    const rows = await auditRows('item.opened')
    expect(rows[1]?.detail).toMatchObject({ reopened: true })
  })

  it('two writers racing on one item leave one audit row: a member who resolves first beats a check that read the old state', async () => {
    const { app } = await failingApp()
    await run()
    await env.DB.prepare('DELETE FROM stats').run()
    await run(later(15))
    // The second clean run has read the item as open and is about to resolve it…
    const now = later(30)
    const plan = await decide({ DB: env.DB, BUNDLES: env.BUNDLES, DEVICE: env.DEVICE }, now)
    expect(plan.changes.map((c) => c.type)).toEqual(['resolve'])
    // …but a member resolves it first.
    const member = await seedMember('releaser')
    const resolved = await browserCall(`/v1/dash/items/${app}/1`, {
      body: { state: 'resolved' },
      cookie: member.cookie,
    })
    expect(resolved.status).toBe(200)
    await env.DB.batch(changeStatements(env.DB, plan.changes, now))
    const rows = await auditRows('item.resolved')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.actor).toBe(`user:${member.userId}`)
    expect((await itemsOf(app))[0]).toMatchObject({ state: 'resolved', acted_by: `user:${member.userId}` })
  })

  it('a check that read an open item does not undo a member’s acknowledge', async () => {
    const { app } = await failingApp()
    await run()
    const now = later(15)
    const plan = await decide({ DB: env.DB, BUNDLES: env.BUNDLES, DEVICE: env.DEVICE }, now)
    expect(plan.changes.map((c) => c.type)).toEqual(['touch'])
    const member = await seedMember('releaser')
    await browserCall(`/v1/dash/items/${app}/1`, { body: { state: 'acknowledged' }, cookie: member.cookie })
    await env.DB.batch(changeStatements(env.DB, plan.changes, now))
    expect((await itemsOf(app))[0]?.state).toBe('acknowledged')
  })

  it('a disabled check raises nothing, and its open items resolve after two runs', async () => {
    const { app } = await failingApp()
    await run()
    await setting('failure_rate', { enabled: false, threshold: 0.05, minSample: 50 })
    await run(later(15))
    await run(later(30))
    expect((await itemsOf(app))[0]?.state).toBe('resolved')
  })
})

describe('what a run costs', () => {
  it('adds one query for new_error_group, and none when no release passes the minimum sample', async () => {
    const app = freshApp()
    const id = await release({ appId: app })
    await counts(id, GOOD)
    await groups(id, [['1.2.3', 30]])
    const t0 = new Date()
    await markPruned(t0)
    const metered = counting(env.DB)
    await run(t0, {}, { DB: metered.db })
    const withGroups = metered.queries()
    await setting('new_error_group', { enabled: false, threshold: 20, minSample: 50 })
    const off = counting(env.DB)
    const t1 = new Date(t0.getTime() + 15 * 60_000)
    await markPruned(t1)
    await run(t1, {}, { DB: off.db })
    expect(withGroups - off.queries()).toBe(1)
  })

  it('stays within 13 queries and makes one service call, with findings to write', async () => {
    const app = freshApp()
    for (let i = 0; i < 5; i += 1) {
      const id = await release({ appId: app, channel: `c${i}` })
      await counts(id, i % 2 === 0 ? BAD : GOOD)
    }
    const metered = counting(env.DB)
    let calls = 0
    const device = {
      fetch: (...args: Parameters<Fetcher['fetch']>) => {
        calls += 1
        return env.DEVICE_OLD.fetch(...args)
      },
    } as unknown as Fetcher
    const t0 = new Date()
    await markPruned(t0)
    const result = await run(t0, {}, { DB: metered.db, DEVICE: device })
    expect(result.opened).toBe(4)
    expect(metered.queries()).toBeLessThanOrEqual(13)
    expect(calls).toBe(1)
    // And a second run, which only updates: the same bound.
    const again = counting(env.DB)
    const t1 = new Date(t0.getTime() + 15 * 60_000)
    await markPruned(t1)
    await run(t1, {}, { DB: again.db, DEVICE: device })
    expect(again.queries()).toBeLessThanOrEqual(13)
  })

  it('reads the live set through releases_enabled and the items through items_state_kind and the fingerprint index', async () => {
    const plan = async (sql: string, ...binds: unknown[]) =>
      (
        await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .bind(...binds)
          .all<{ detail: string }>()
      ).results
        .map((row) => row.detail)
        .join(' | ')
    expect(await plan(LIVE_SQL, 101)).toMatch(/INDEX releases_enabled/)
    expect(await plan(ITEMS_SQL, '[]')).toMatch(/INDEX items_state_kind \(state=\? AND kind<\?\)/)
    expect(await plan(ITEMS_SQL, '[]')).toMatch(/INDEX items_state_kind \(state=\? AND kind>\?\)/)
    expect(await plan(ITEMS_SQL, '[]')).toMatch(/INDEX items_state_kind \(state=\? AND kind>\? AND kind<\?\)/)
    expect(await plan(ITEMS_SQL, '[]')).toMatch(/SEARCH i USING INDEX sqlite_autoindex_items_\d \(fingerprint=\?\)/)
    expect(await plan(STATS_SQL, 100, daysAgo(13), daysAgo(0), 3000)).toMatch(/releases_enabled/)
  })

  it('is not stopped by forged future-dated rows with many distinct reasons', async () => {
    const app = freshApp()
    const id = await release({ appId: app })
    await counts(id, BAD)
    // What anonymous launch events can store: any valid day, any free-text reason.
    const insert = env.DB.prepare('INSERT INTO stats (release_id, day, event, reason, count) VALUES (?, ?, ?, ?, 1)')
    const forged = []
    for (let i = 0; i < 3100; i++) forged.push(insert.bind(id, '9999-12-31', 'downloaded', `x${i}`))
    for (let i = 0; i < 100; i++) forged.push(insert.bind(id, daysAgo(2), 'failed', `y${i}`))
    for (let i = 0; i < forged.length; i += 500) await env.DB.batch(forged.slice(i, i + 500))
    const result = await run()
    expect(result).toMatchObject({ ok: true, error: null, skipped: 0 })
    expect((await itemsOf(app)).map((item) => item.kind)).toContain('failure_rate')
  })

  it('does not read a feedback report or a push credential alert, so a run can neither count them clean nor resolve them', async () => {
    const app = freshApp()
    const at = new Date().toISOString()
    for (const [kind, severity] of [
      ['failure_rate', 'alert'],
      ['feedback', 'report'],
      ['push_credential', 'alert'],
      ['rollout_waiting', 'reminder'],
    ] as const) {
      await env.DB.prepare(
        `INSERT INTO items (app_id, number, kind, severity, fingerprint, state, title, first_at, last_at)
         VALUES (?1, (SELECT COALESCE(MAX(number), 0) + 1 FROM items WHERE app_id = ?1), ?2, ?3, ?4, 'open', 't', ?5, ?5)`,
      )
        .bind(app, kind, severity, `${kind}:${app}`, at)
        .run()
    }
    const read = await env.DB.prepare(ITEMS_SQL).bind('[]').all<{ kind: string; app_id: string }>()
    expect(
      read.results
        .filter((item) => item.app_id === app)
        .map((item) => item.kind)
        .sort(),
    ).toEqual(['failure_rate', 'rollout_waiting'])
  })

  it('fails the run, and says why, when the newest release alone fills the stats read', async () => {
    const app = freshApp()
    const id = await release({ appId: app })
    await counts(id, BAD)
    const result = await run(new Date(), { statRowCap: 1 })
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^stats_truncated: one release has 1 or more/),
    })
    expect(await itemsOf(app)).toEqual([])
    expect(await env.DB.prepare('SELECT ok, error FROM check_runs').first()).toEqual({
      ok: 0,
      error: result.error,
    })
  })

  describe('a stats read cut short at its row cap', () => {
    /** Five releases on five channels, oldest first. Each release with `BAD` or `GOOD` stats has 2 grouped rows. */
    async function five() {
      const app = freshApp()
      const ids: string[] = []
      for (const channel of ['c1', 'c2', 'c3', 'c4', 'c5']) ids.push(await release({ appId: app, channel }))
      return { app, ids: ids as [string, string, string, string, string] }
    }

    it('judges the releases it read in full, skips the partial one and the older ones, and leaves their items alone', async () => {
      const { app, ids } = await five()
      const [r1, r2, r3, r4, r5] = ids
      // Three items open from an earlier run that read everything: r1 and r2 are about to turn healthy.
      for (const id of [r1, r2, r3]) await counts(id, BAD)
      await run()
      expect((await itemsOf(app)).map((item) => item.release_id)).toEqual([r1, r2, r3])
      await env.DB.prepare('DELETE FROM stats WHERE release_id IN (?, ?)').bind(r1, r2).run()
      await counts(r1, GOOD)
      await counts(r2, GOOD)
      await counts(r4, BAD)
      await counts(r5, BAD)

      // Newest first: r5 (2 rows), r4 (2), then one row of r3. So r3 is partial, and r2 and r1 were not read.
      const result = await run(new Date(Date.now() + 15 * 60_000), { statRowCap: 5 })
      expect(result).toMatchObject({
        ok: true,
        opened: 2,
        resolved: 0,
        error: 'Skipped 3 releases: too many stats rows to read at once',
      })
      // The 3 skipped releases, and the 2 judged ones that have no previous release among those read.
      expect(result.skipped).toBe(5)
      const items = await itemsOf(app)
      expect(items.map((item) => item.release_id)).toEqual([r1, r2, r3, r4, r5])
      expect(items.slice(3).map((item) => item.state)).toEqual(['open', 'open'])
      // A release judged on half its rows is not judged: its item neither counts a clean run nor changes.
      for (const item of items.slice(0, 3)) expect(item).toMatchObject({ state: 'open', clean_runs: 0 })
      expect(
        await env.DB.prepare('SELECT ok, error, skipped FROM check_runs ORDER BY id DESC LIMIT 1').first(),
      ).toEqual({
        ok: 1,
        error: 'Skipped 3 releases: too many stats rows to read at once',
        skipped: 5,
      })

      // The next run, with room to read everything, judges them: r1 and r2 are healthy, so they start to clean.
      await run(new Date(Date.now() + 30 * 60_000))
      expect((await itemsOf(app)).map((item) => item.clean_runs)).toEqual([1, 1, 0, 0, 0])
    })

    it('treats a release with no rows among the newer ones as silent, not as skipped', async () => {
      const { app, ids } = await five()
      const [, , r3, r4, r5] = ids
      await counts(r3, BAD)
      await counts(r4, BAD)
      // r5 is the newest and has no stats at all. r4 is read in full; r3 is cut.
      const result = await run(new Date(), { statRowCap: 3 })
      expect(result).toMatchObject({
        ok: true,
        opened: 1,
        error: 'Skipped 3 releases: too many stats rows to read at once',
      })
      expect((await itemsOf(app)).map((item) => item.release_id)).toEqual([r4])
      expect(r5).toBeDefined()
    })

    it('leaves a regression item alone when the release it compares with was skipped', async () => {
      const app = freshApp()
      const older = await release({ appId: app })
      const newer = await release({ appId: app })
      await counts(older, GOOD)
      await counts(newer, BAD)
      await run()
      const before = await itemsOf(app)
      expect(before.map((item) => item.kind).sort()).toEqual(['failure_rate', 'regression'])

      // The newer release is read in full (2 rows); the older one is cut, so the baseline is gone for this run.
      const result = await run(new Date(Date.now() + 15 * 60_000), { statRowCap: 3 })
      expect(result).toMatchObject({ ok: true, error: 'Skipped 1 release: too many stats rows to read at once' })
      const after = await itemsOf(app)
      expect(after.find((item) => item.kind === 'regression')).toMatchObject({ state: 'open', clean_runs: 0 })
      expect(after.find((item) => item.kind === 'failure_rate')).toMatchObject({ state: 'open', clean_runs: 0 })
    })

    it('reports the skip in a dry run, with the device Worker’s own error after it', async () => {
      const { ids } = await five()
      for (const id of ids) await counts(id, BAD)
      const broken = { fetch: () => Promise.reject(new Error('no route')) } as unknown as Fetcher
      const plan = await decide({ DB: env.DB, BUNDLES: env.BUNDLES, DEVICE: broken }, new Date(), { statRowCap: 5 })
      expect(plan.failed).toBe(false)
      expect(plan.error).toBe('Skipped 3 releases: too many stats rows to read at once; device_health: no route')
      expect(plan.skipped).toBeGreaterThanOrEqual(3)
    })
  })

  it('writes one check_runs row per run, closed with its counts, and keeps about 1,000', async () => {
    const id = await release({ appId: freshApp() })
    await counts(id, BAD)
    await run()
    const row = await env.DB.prepare('SELECT * FROM check_runs').first<Record<string, unknown>>()
    expect(row).toMatchObject({ ok: 1, error: null, opened: 1, resolved: 0, skipped: 0 })
    expect(row?.finished_at).toEqual(expect.any(String))
    await env.DB.prepare('INSERT INTO check_runs (id, started_at) VALUES (5000, ?)')
      .bind(new Date().toISOString())
      .run()
    await env.DB.prepare('INSERT INTO check_runs (id, started_at) VALUES (1, ?)').bind(new Date().toISOString()).run()
    await run()
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM check_runs WHERE id = 1').first('n')).toBe(0)
  })
})

describe('the dry run', () => {
  it('reports what a run would open, update, resolve and pause, and writes nothing', async () => {
    const app = freshApp()
    const bad = await release({ appId: app, channel: 'bad', percent: 30 })
    await counts(bad, BAD)
    await setting('failure_rate', { threshold: 0.05, minSample: 50, autoPause: true })
    const result = await runChecks({ DB: env.DB, BUNDLES: env.BUNDLES, DEVICE: env.DEVICE }, new Date(), {
      dryRun: true,
    })
    expect(result.ran && result.dryRun).toBe(true)
    if (!result.ran || !result.dryRun) return
    expect(result.plan.changes.map((c) => c.type)).toEqual(['open'])
    for (const table of ['items', 'check_runs', 'lease', 'audit']) {
      expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first('n')).toBe(0)
    }
    expect(await env.DB.prepare('SELECT paused FROM releases WHERE id = ?').bind(bad).first('paused')).toBe(0)
  })

  it('goes ahead while another run holds the lease, because it takes none', async () => {
    const id = await release({ appId: freshApp() })
    await counts(id, BAD)
    await env.DB.prepare(
      "INSERT INTO lease (name, holder, expires_at) VALUES ('checks', 'other', '9999-01-01T00:00:00.000Z')",
    ).run()
    const result = await runChecks({ DB: env.DB, BUNDLES: env.BUNDLES, DEVICE: env.DEVICE }, new Date(), {
      dryRun: true,
    })
    expect(result.ran).toBe(true)
  })
})

describe('scheduled()', () => {
  it('runs the checks at the trigger time, and health and /me report the finished run', async () => {
    const app = freshApp()
    const id = await release({ appId: app })
    await counts(id, BAD)
    const at = new Date()
    await runScheduled(at)
    expect((await itemsOf(app))[0]).toMatchObject({ kind: 'failure_rate', first_at: at.toISOString() })
    const run = await env.DB.prepare('SELECT * FROM check_runs').first<{
      started_at: string
      finished_at: string
      ok: number
    }>()
    expect(run).toMatchObject({ started_at: at.toISOString(), ok: 1 })

    const health = await consoleCall('/v1/health')
    expect(((await health.json()) as { checks: unknown }).checks).toEqual({ lastOk: run?.finished_at, skipped: 0 })
    const me = await consoleCall('/v1/dash/me', { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } })
    expect(((await me.json()) as { checks: unknown }).checks).toEqual({ lastOk: run?.finished_at, skipped: 0 })
  })

  it('reports `skipped` from the newest run that finished ok', async () => {
    const app = freshApp()
    const ids = [await release({ appId: app }), await release({ appId: app }), await release({ appId: app })]
    expect(ids).toHaveLength(3)
    await run(new Date(), { releaseCap: 2 })
    const me = await consoleCall('/v1/dash/me', { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } })
    expect(((await me.json()) as { checks: { skipped: number } }).checks.skipped).toBe(2)
  })
})
