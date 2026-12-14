import { experimentDraw, inExperiment, inRollout, type Experiment } from 'torq-protocol'
import { describe, expect, it } from 'vitest'
import { evaluate } from '../src/checks/evaluate'
import { LIVE_SQL } from '../src/checks/run'
import { createRelease } from '../src/admin'
import { endExperiment, raiseExperiment, startExperiment } from '../src/experiments'
import { changeRelease, rollBack } from '../src/releases'
import { effectiveSettings, settingsByKind } from '../src/checks/settings'
import { register, registerBody } from './binary-helpers'
import { adminHeaders, consoleCall } from './console-helpers'
import {
  OTHER_FRAMEWORK,
  arms,
  audit,
  call401,
  channel,
  end,
  error,
  manifestFor,
  post,
  raise,
  racing,
  row,
  sha,
  start,
  started,
} from './experiments-helpers'
import { admin, daysAgo, freshApp, launch, patchRelease, postRelease, publish, uuidv4 } from './helpers'
import { env, listKeys } from './target'

// Experiments on the server (experiments.md, PR 3): Start, Raise and End as guarded batches, the launch test of an arm, the
// guards on publish, resume and rollback, and the audit rows of each step. It runs on both targets.

describe('Start', () => {
  it('stores the experiment and gives each arm its range, percent and an enabled state, in seq order', async () => {
    const app = freshApp()
    const [a, b] = await arms(app)
    const { experiment, warning } = await started(app, [a as string, b as string], { percent: 20 })
    expect(warning).toBeNull()
    expect(experiment).toMatchObject({
      appId: app,
      platform: 'ios',
      channel: 'production',
      name: 'checkout',
      state: 'running',
      percent: 20,
      outcome: null,
      winnerReleaseId: null,
      createdBy: 'admin-token',
      endedAt: null,
    })
    expect(experiment.arms.map((arm) => [arm.releaseId, arm.weight, arm.enabled, arm.paused])).toEqual([
      [a, 50, true, false],
      [b, 50, true, false],
    ])
    expect(await row(a as string)).toMatchObject({
      enabled: 1,
      paused: 0,
      rollout_percent: 20,
      experiment_id: experiment.id,
      arm_lo: 0,
      arm_hi: 50,
    })
    expect(await row(b as string)).toMatchObject({ rollout_percent: 20, arm_lo: 50, arm_hi: 100 })
  })

  it('splits three arms evenly with the remainder on the first, and defaults the percent to 100', async () => {
    const app = freshApp()
    const ids = await arms(app, 3)
    const { experiment } = await started(app, ids)
    expect(experiment.percent).toBe(100)
    expect(experiment.arms.map((arm) => arm.weight)).toEqual([34, 33, 33])
    const rows = await Promise.all(ids.map(row))
    expect(rows.map((r) => [r.arm_lo, r.arm_hi])).toEqual([
      [0, 34],
      [34, 67],
      [67, 100],
    ])
  })

  it('pairs --split with the arms in the order given, then orders both by seq; arms are named by id or label', async () => {
    const app = freshApp()
    const [a, b] = await arms(app)
    const second = await row(b as string)
    const first = await row(a as string)
    const { experiment } = await started(app, [`v${second.label}`, String(first.label)], { split: [70, 30] })
    expect(experiment.arms.map((arm) => [arm.releaseId, arm.weight])).toEqual([
      [a, 30],
      [b, 70],
    ])
    expect(await row(a as string)).toMatchObject({ arm_lo: 0, arm_hi: 30 })
    expect(await row(b as string)).toMatchObject({ arm_lo: 30, arm_hi: 100 })
  })

  it('writes release.enabled for each arm with the new percent, and experiment.started', async () => {
    const app = freshApp()
    const [a, b] = await arms(app)
    const { experiment } = await started(app, [a as string, b as string], { percent: 30, split: [60, 40] })
    expect(await audit(a as string)).toEqual([
      'release.created {"percent":1,"stopped":true}',
      'release.enabled {"percent":30}',
    ])
    expect(await audit(b as string)).toEqual([
      'release.created {"percent":1,"stopped":true}',
      'release.enabled {"percent":30}',
    ])
    expect(await audit(experiment.id)).toEqual([
      `experiment.started ${JSON.stringify({ name: 'checkout', arms: [a, b], split: [60, 40], percent: 30 })}`,
    ])
  })

  it('refuses each way the arms are wrong with experiment_arms', async () => {
    const app = freshApp()
    const [a, b, c] = await arms(app, 3)
    const ids = [a as string, b as string, c as string]
    const refused = async (armIds: string[], contains: RegExp) => {
      const answer = await error(await start(app, armIds))
      expect([answer.status, answer.error]).toEqual([400, 'experiment_arms'])
      expect(answer.message).toMatch(contains)
    }
    await refused([ids[0] as string], /two or three/)
    await refused([...ids, (await arms(app, 1))[0] as string], /two or three/)
    await refused([ids[0] as string, ids[0] as string], /twice/)
    // A live release.
    const live = (await publish({ appId: app })).id
    await refused([ids[0] as string, live], /must be stopped/)
    expect((await patchRelease(live, { enabled: false })).status).toBe(200)
    // A release a device has run.
    await env.DB.prepare("INSERT INTO stats (release_id, day, event, reason, count) VALUES (?, ?, 'downloaded', '', 1)")
      .bind(ids[1], daysAgo(0))
      .run()
    await refused([ids[0] as string, ids[1] as string], /already been run/)
    // Another framework id.
    const other = (await publish({ appId: app, stopped: true, frameworkId: OTHER_FRAMEWORK })).id
    await refused([ids[0] as string, other], /different framework ids/)
    // Arms that differ on critical.
    const critical = (await publish({ appId: app, stopped: true, critical: true })).id
    await refused([ids[2] as string, critical], /critical/)
  })

  it('refuses an arm that is already in an experiment, ended or not', async () => {
    const app = freshApp()
    const [a, b] = await arms(app)
    const { experiment } = await started(app, [a as string, b as string])
    expect((await end(experiment.id, { none: true })).status).toBe(200)
    const c = (await arms(app, 1))[0] as string
    const answer = await error(await start(app, [a as string, c], { name: 'again' }))
    expect([answer.status, answer.error]).toEqual([400, 'experiment_arms'])
    expect(answer.message).toMatch(/already belongs to an experiment/)
  })

  it('refuses arms older than an enabled release on the framework id', async () => {
    const app = freshApp()
    const ids = await arms(app)
    const live = (await publish({ appId: app })).id
    const answer = await error(await start(app, ids))
    expect([answer.status, answer.error]).toEqual([400, 'experiment_arms'])
    expect(answer.message).toMatch(/is live and newer/)
    // A release of another framework id does not matter.
    expect((await patchRelease(live, { enabled: false })).status).toBe(200)
    await publish({ appId: app, frameworkId: OTHER_FRAMEWORK })
    expect((await start(app, ids)).status).toBe(200)
  })

  it('refuses weights and percents that do not fit with experiment_split', async () => {
    const app = freshApp()
    const ids = await arms(app, 3)
    const two = ids.slice(0, 2)
    const bad: [string[], Record<string, unknown>][] = [
      [two, { split: [60, 60] }],
      [two, { split: [100, 0] }],
      [two, { split: [50, 25, 25] }],
      [two, { split: [49.5, 50.5] }],
      [ids, { split: [50, 50] }],
      [two, { percent: 0 }],
      [two, { percent: 101 }],
      [two, { percent: 2.5 }],
    ]
    for (const [armIds, body] of bad) {
      const answer = await error(await start(app, armIds, body))
      expect([answer.status, answer.error], JSON.stringify(body)).toEqual([400, 'experiment_split'])
    }
    expect(await audit((await row(ids[0] as string)).id)).not.toContain('release.enabled')
  })

  it('refuses a name outside [a-z0-9-]{1,40} with invalid_request, and an unknown release with not_found', async () => {
    const app = freshApp()
    const ids = await arms(app)
    for (const name of ['', 'Checkout', '-x', 'a'.repeat(41), 'a b']) {
      const answer = await error(await start(app, ids, { name }))
      expect([answer.status, answer.error], name).toEqual([400, 'invalid_request'])
    }
    const missing = await error(await start(app, [ids[0] as string, uuidv4()]))
    expect([missing.status, missing.error]).toEqual([404, 'not_found'])
  })

  it('refuses a second experiment on the framework id, and a name a running one has on another framework id', async () => {
    const app = freshApp()
    const [a, b] = await arms(app)
    const [c, d] = await arms(app)
    const { experiment } = await started(app, [a as string, b as string])
    const same = await error(await start(app, [c as string, d as string], { name: 'other' }))
    expect([same.status, same.error]).toEqual([409, 'experiment_running'])
    expect(same.message).toContain('experiment checkout')

    const [e, f] = await arms(app, 2, { frameworkId: OTHER_FRAMEWORK })
    const name = await error(await start(app, [e as string, f as string]))
    expect([name.status, name.error]).toEqual([409, 'experiment_running'])
    // Another name on the other framework id runs beside the first: the lock is per framework id.
    expect((await start(app, [e as string, f as string], { name: 'beside' })).status).toBe(200)

    // After an end the name is free again.
    expect((await end(experiment.id, { none: true })).status).toBe(200)
    const g = await arms(app, 2)
    expect((await start(app, g)).status).toBe(200)
  })

  it('warns about a store build first seen between the arms, and about no other', async () => {
    const app = freshApp()
    const target = { appId: app }
    const a = (await publish({ ...target, stopped: true })).id
    // First seen after `a` and before `b`: it can get b but not a.
    await launch(target, { binaryVersion: '2.3.0' })
    const b = (await publish({ ...target, stopped: true })).id
    // First seen after both arms: it sees neither, and the experiment is only smaller.
    await launch(target, { binaryVersion: '2.4.0' })
    const { warning } = await started(app, [a, b])
    const labels = [(await row(a)).label, (await row(b)).label]
    expect(warning).toBe(
      `Store build 2.3.0 was first seen after v${labels[0]} was published: its devices can get v${labels[1]} but not v${labels[0]}. The split check will show the skew.`,
    )
  })

  it('says a registered build not launched yet was registered, not first seen, after the arm', async () => {
    const app = freshApp()
    const target = { appId: app }
    const a = (await publish({ ...target, stopped: true })).id
    expect((await register(registerBody(app, { binaryVersion: '2.5.0/9' }))).status).toBe(201)
    const b = (await publish({ ...target, stopped: true })).id
    const { warning } = await started(app, [a, b])
    const labels = [(await row(a)).label, (await row(b)).label]
    expect(warning).toBe(
      `Store build 2.5.0/9 was registered after v${labels[0]} was published: its devices can get v${labels[1]} but not v${labels[0]}. The split check will show the skew.`,
    )
  })

  it('has no warning when every binary was first seen before the arms', async () => {
    const app = freshApp()
    const ids = await arms(app)
    expect((await started(app, ids)).warning).toBeNull()
  })
})

describe('Raise', () => {
  it('raises the experiment and every arm, paused and stopped arms included, with audit rows', async () => {
    const app = freshApp()
    const [a, b] = await arms(app)
    const { experiment } = await started(app, [a as string, b as string], { percent: 10 })
    expect((await patchRelease(b as string, { paused: true })).status).toBe(200)
    const answer = await raise(experiment.id, 40)
    expect(answer.status).toBe(200)
    expect(((await answer.json()) as { experiment: Experiment }).experiment.percent).toBe(40)
    expect((await row(a as string)).rollout_percent).toBe(40)
    expect((await row(b as string)).rollout_percent).toBe(40)
    expect((await audit(a as string)).slice(-1)).toEqual(['release.rollout {"from":10,"to":40}'])
    expect((await audit(experiment.id)).slice(-1)).toEqual(['experiment.raised {"from":10,"to":40}'])
  })

  it('answers 200 for the same percent and writes nothing, and refuses a lower one with rollout_decrease', async () => {
    const app = freshApp()
    const ids = await arms(app)
    const { experiment } = await started(app, ids, { percent: 30 })
    const before = await audit(experiment.id)
    expect((await raise(experiment.id, 30)).status).toBe(200)
    expect(await audit(experiment.id)).toEqual(before)
    const lower = await error(await raise(experiment.id, 20))
    expect([lower.status, lower.error]).toEqual([409, 'rollout_decrease'])
    const bad = await error(await raise(experiment.id, 101))
    expect([bad.status, bad.error]).toEqual([400, 'experiment_split'])
  })

  it('answers experiment_not_found for an unknown id and conflict for an ended experiment', async () => {
    const app = freshApp()
    const ids = await arms(app)
    const { experiment } = await started(app, ids, { percent: 30 })
    const missing = await error(await raise('nope', 50))
    expect([missing.status, missing.error]).toEqual([404, 'experiment_not_found'])
    expect((await end(experiment.id, { none: true })).status).toBe(200)
    const ended = await error(await raise(experiment.id, 50))
    expect([ended.status, ended.error]).toEqual([409, 'conflict'])
  })

  it('loses a race with another Raise: 409 conflict, nothing changed', async () => {
    const app = freshApp()
    const ids = await arms(app)
    const { experiment } = await started(app, ids, { percent: 10 })
    const db = racing(async () => void (await raise(experiment.id, 25)))
    await expect(raiseExperiment(db, 'admin-token', new Date(), experiment.id, 50)).rejects.toMatchObject({
      code: 'conflict',
    })
    const after = (await env.DB.prepare('SELECT percent FROM experiments WHERE id = ?')
      .bind(experiment.id)
      .first()) as {
      percent: number
    }
    expect(after.percent).toBe(25)
    expect((await row(ids[0] as string)).rollout_percent).toBe(25)
    expect((await audit(experiment.id)).filter((a) => a.startsWith('experiment.raised'))).toHaveLength(1)
  })
})

describe('one arm, and a percent on an arm', () => {
  it('lets one arm be paused, unpaused, stopped and resumed, and keeps its range', async () => {
    const app = freshApp()
    const [a, b] = await arms(app)
    await started(app, [a as string, b as string], { percent: 20 })
    for (const body of [{ paused: true }, { paused: false }, { enabled: false }, { enabled: true }]) {
      const response = await patchRelease(a as string, body)
      expect(response.status, JSON.stringify(body)).toBe(200)
    }
    expect(await row(a as string)).toMatchObject({ enabled: 1, paused: 0, arm_lo: 0, arm_hi: 50, rollout_percent: 20 })
  })

  it('refuses --percent on a running arm with experiment_arm, and allows it once the experiment ended', async () => {
    const app = freshApp()
    const [a, b] = await arms(app)
    const { experiment } = await started(app, [a as string, b as string], { percent: 20 })
    const label = (await row(a as string)).label
    for (const percent of [10, 20, 50]) {
      const answer = await error(await patchRelease(a as string, { rolloutPercent: percent }))
      expect([answer.status, answer.error]).toEqual([409, 'experiment_arm'])
      expect(answer.message).toBe(`v${label} is an arm of experiment checkout. Raise the experiment instead.`)
    }
    expect((await row(a as string)).rollout_percent).toBe(20)
    expect((await end(experiment.id, { winner: a })).status).toBe(200)
    expect((await patchRelease(a as string, { rolloutPercent: 60 })).status).toBe(200)
    expect((await row(a as string)).rollout_percent).toBe(60)
  })

  it('refuses the percent change when a Start commits between the read and the write', async () => {
    const app = freshApp()
    const [a, b] = await arms(app)
    // `a` is a free stopped release when the route reads it; the Start lands before the write.
    const db = racing(async () => void (await start(app, [a as string, b as string])))
    await expect(
      changeRelease(db, 'admin-token', new Date(), a as string, { rolloutPercent: 50 }),
    ).rejects.toMatchObject({
      code: 'experiment_arm',
    })
    expect((await row(a as string)).rollout_percent).toBe(100)
  })
})

describe('End', () => {
  it('with a winner: the winner keeps its percent and gets the full range, the losers stop and lose theirs', async () => {
    const app = freshApp()
    const outside = (await publish({ appId: app })).id
    const ids = await arms(app, 3)
    const { experiment } = await started(app, ids, { percent: 20 })
    const [a, b, c] = ids as [string, string, string]
    const answer = await end(experiment.id, { winner: `v${(await row(b)).label}` })
    expect(answer.status).toBe(200)
    const body = (await answer.json()) as {
      experiment: Experiment
      stopped: { id: string; label: number }[]
      next: { id: string; label: number }
    }
    expect(body.experiment).toMatchObject({
      state: 'ended',
      outcome: 'winner',
      winnerReleaseId: b,
      endedBy: 'admin-token',
    })
    expect(body.stopped.map((s) => s.id)).toEqual([a, c])
    expect(body.next).toEqual({ id: b, label: (await row(b)).label })
    expect(await row(b)).toMatchObject({ enabled: 1, rollout_percent: 20, arm_lo: 0, arm_hi: 100 })
    for (const loser of [a, c]) {
      expect(await row(loser)).toMatchObject({ enabled: 0, arm_lo: null, arm_hi: null, experiment_id: experiment.id })
    }
    expect(await audit(a)).toContain('release.stopped -')
    expect(await audit(c)).toContain('release.stopped -')
    expect(await audit(b)).not.toContain('release.stopped -')
    expect((await audit(experiment.id)).slice(-1)).toEqual([
      `experiment.ended ${JSON.stringify({ name: 'checkout', outcome: 'winner', winner: b })}`,
    ])
    expect(await row(outside)).toMatchObject({ enabled: 1 })
  })

  it('with no winner: every arm stops whatever its state, and next is the outside release', async () => {
    const app = freshApp()
    const outside = (await publish({ appId: app })).id
    const [a, b] = await arms(app)
    const { experiment } = await started(app, [a as string, b as string])
    expect((await patchRelease(b as string, { enabled: false })).status).toBe(200)
    const answer = await end(experiment.id, { none: true })
    const body = (await answer.json()) as { experiment: Experiment; stopped: { id: string }[]; next: { id: string } }
    expect(body.experiment).toMatchObject({ state: 'ended', outcome: 'none', winnerReleaseId: null })
    // `b` was stopped already: only `a` was live.
    expect(body.stopped.map((s) => s.id)).toEqual([a])
    expect(body.next).toEqual({ id: outside, label: (await row(outside)).label })
    for (const id of [a, b]) expect(await row(id as string)).toMatchObject({ enabled: 0, arm_lo: null, arm_hi: null })
    expect((await audit(experiment.id)).slice(-1)).toEqual([
      `experiment.ended ${JSON.stringify({ name: 'checkout', outcome: 'none', winner: null, cause: 'ended' })}`,
    ])
  })

  it('with no winner and no outside release: next is embedded; rollback: true records the cause', async () => {
    const app = freshApp()
    const ids = await arms(app)
    const { experiment } = await started(app, ids)
    const answer = await end(experiment.id, { none: true, rollback: true })
    expect(((await answer.json()) as { next: unknown }).next).toBe('embedded')
    expect((await audit(experiment.id)).slice(-1)[0]).toContain('"cause":"rolled_back"')
  })

  it('refuses a winner that is not an arm, paused or stopped with experiment_winner', async () => {
    const app = freshApp()
    const [a, b] = await arms(app)
    const stranger = (await publish({ appId: app, frameworkId: OTHER_FRAMEWORK })).id
    const { experiment } = await started(app, [a as string, b as string])
    const refused = async (winner: string) => error(await end(experiment.id, { winner }))
    expect(await refused(stranger)).toMatchObject({ status: 409, error: 'experiment_winner' })
    expect((await patchRelease(a as string, { paused: true })).status).toBe(200)
    expect(await refused(a as string)).toMatchObject({ status: 409, error: 'experiment_winner' })
    expect((await patchRelease(a as string, { paused: false })).status).toBe(200)
    expect((await patchRelease(a as string, { enabled: false })).status).toBe(200)
    expect(await refused(a as string)).toMatchObject({ status: 409, error: 'experiment_winner' })
    // Nothing changed: the experiment still runs.
    expect((await row(b as string)).arm_hi).toBe(100)
    expect(await env.DB.prepare('SELECT state FROM experiments WHERE id = ?').bind(experiment.id).first('state')).toBe(
      'running',
    )
  })

  it('takes exactly one of winner and none, and answers 404 and 409 for an unknown or ended experiment', async () => {
    const app = freshApp()
    const ids = await arms(app)
    const { experiment } = await started(app, ids)
    for (const body of [{}, { winner: ids[0], none: true }, { none: false }, { winner: ids[0], rollback: true }]) {
      expect((await error(await end(experiment.id, body))).error, JSON.stringify(body)).toBe('invalid_request')
    }
    expect((await error(await end('nope', { none: true }))).error).toBe('experiment_not_found')
    expect((await end(experiment.id, { none: true })).status).toBe(200)
    expect((await error(await end(experiment.id, { none: true }))).error).toBe('conflict')
  })

  it('loses a race with a Raise, or with a pause of the winner: 409 conflict and nothing changed', async () => {
    const app = freshApp()
    const [a, b] = await arms(app)
    const { experiment } = await started(app, [a as string, b as string], { percent: 10 })
    const asRaced = racing(async () => void (await raise(experiment.id, 30)))
    await expect(
      endExperiment(asRaced, 'admin-token', new Date(), experiment.id, { none: true }),
    ).rejects.toMatchObject({
      code: 'conflict',
    })
    const paused = racing(async () => void (await patchRelease(b as string, { paused: true })))
    await expect(
      endExperiment(paused, 'admin-token', new Date(), experiment.id, { winner: b as string }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(await row(a as string)).toMatchObject({ enabled: 1, arm_lo: 0, arm_hi: 50 })
    expect(await row(b as string)).toMatchObject({ enabled: 1, paused: 1, arm_lo: 50, arm_hi: 100 })
    expect((await audit(experiment.id)).filter((x) => x.startsWith('experiment.ended'))).toEqual([])
    expect((await audit(a as string)).filter((x) => x.startsWith('release.stopped'))).toEqual([])
  })
})

describe('Start races', () => {
  it('loses to another Start on the same framework id: 409 conflict, no second experiment and no audit rows', async () => {
    const app = freshApp()
    const [a, b] = await arms(app)
    const [c, d] = await arms(app)
    const db = racing(async () => {
      expect((await start(app, [c as string, d as string], { name: 'first' })).status).toBe(200)
    })
    await expect(
      startExperiment(db, 'admin-token', new Date(), {
        ...channel(app),
        platform: 'ios',
        name: 'second',
        arms: [a as string, b as string],
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(await row(a as string)).toMatchObject({ enabled: 0, experiment_id: null, arm_lo: null })
    expect(await audit(a as string)).toEqual(['release.created {"percent":1,"stopped":true}'])
    const { results } = await env.DB.prepare('SELECT name FROM experiments WHERE app_id = ?').bind(app).all()
    expect(results).toEqual([{ name: 'first' }])
  })

  it('loses to a release that went live above the arms between the read and the write', async () => {
    const app = freshApp()
    const [a, b] = await arms(app)
    const live = (await publish({ appId: app, stopped: true })).id
    const db = racing(
      async () => void (await env.DB.prepare('UPDATE releases SET enabled = 1 WHERE id = ?').bind(live).run()),
    )
    await expect(
      startExperiment(db, 'admin-token', new Date(), {
        ...channel(app),
        platform: 'ios',
        name: 'x',
        arms: [a as string, b as string],
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(await row(a as string)).toMatchObject({ enabled: 0, experiment_id: null })
  })

  it('loses when an arm went live between the read and the write', async () => {
    const app = freshApp()
    const [a, b] = await arms(app)
    const db = racing(async () => void (await patchRelease(a as string, { enabled: true })))
    await expect(
      startExperiment(db, 'admin-token', new Date(), {
        ...channel(app),
        platform: 'ios',
        name: 'x',
        arms: [a as string, b as string],
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(await row(b as string)).toMatchObject({ enabled: 0, experiment_id: null, arm_lo: null })
  })
})

describe('publishing and resuming in front of a running experiment', () => {
  it('refuses a live publish with experiment_running, naming the experiment, and stores nothing', async () => {
    const app = freshApp()
    const ids = await arms(app)
    await started(app, ids)
    const bytes = new TextEncoder().encode(`bundle-${crypto.randomUUID()}`)
    const before = (await env.DB.prepare('SELECT COUNT(*) AS n FROM releases WHERE app_id = ?')
      .bind(app)
      .first('n')) as number
    await expect(publish({ appId: app, bytes })).rejects.toThrow(/experiment_running/)
    const labels = (await Promise.all(ids.map(row))).map((r) => `v${r.label}`).join(', ')
    const refusal = await error(await postRelease(...(await manifestFor(app, bytes))))
    expect([refusal.status, refusal.error]).toEqual([409, 'experiment_running'])
    expect(refusal.message).toContain(`experiment checkout (${labels})`)
    expect(
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM releases WHERE app_id = ?').bind(app).first('n')) as number,
    ).toBe(before)
    expect(await listKeys(await sha(bytes))).toEqual([])
    // Another framework id, another platform and a stopped release are fine.
    await publish({ appId: app, frameworkId: OTHER_FRAMEWORK })
    await publish({ appId: app, platform: 'android' })
    await publish({ appId: app, stopped: true })
  })

  it('stores a stopped release with rollout_percent 1 and records it; refuses --stopped with a percent', async () => {
    const app = freshApp()
    const { id } = await publish({ appId: app, stopped: true })
    expect(await row(id)).toMatchObject({ enabled: 0, rollout_percent: 1 })
    expect(await audit(id)).toEqual(['release.created {"percent":1,"stopped":true}'])
    await expect(publish({ appId: app, stopped: true, rolloutPercent: 10 })).rejects.toThrow(/400/)
  })

  it('keeps the bundle it stored when a Start commits between the read and the insert, for a publish of the same bytes that skipped its put', async () => {
    const app = freshApp()
    const [a, b] = await arms(app)
    const bytes = new TextEncoder().encode(`raced-${crypto.randomUUID()}`)
    const [manifest, signature, file] = await manifestFor(app, bytes)
    const form = new FormData()
    form.set('manifest', manifest)
    form.set('signature', signature)
    form.set('bundle', new File([file], 'main.hbc'))
    const db = racing(async () => void (await start(app, [a as string, b as string])))
    const refused = createRelease(
      { ...env, DB: db } as never,
      new Request('https://torq.test/v1/admin/releases', { method: 'POST', body: form }),
      'admin-token',
    )
    await expect(refused).rejects.toMatchObject({ code: 'experiment_running' })
    expect(await listKeys(await sha(bytes))).toHaveLength(1)
    const { results } = await env.DB.prepare(
      'SELECT id FROM releases WHERE app_id = ? AND enabled = 1 AND experiment_id IS NULL',
    )
      .bind(app)
      .all()
    expect(results).toEqual([])
  })

  it('keeps a bundle another release uses when its own insert is refused', async () => {
    const app = freshApp()
    const [a, b] = await arms(app)
    const bytes = new TextEncoder().encode(`shared-${crypto.randomUUID()}`)
    await publish({ appId: freshApp(), bytes })
    const [manifest, signature, file] = await manifestFor(app, bytes)
    const form = new FormData()
    form.set('manifest', manifest)
    form.set('signature', signature)
    form.set('bundle', new File([file], 'main.hbc'))
    const db = racing(async () => void (await start(app, [a as string, b as string])))
    await expect(
      createRelease(
        { ...env, DB: db } as never,
        new Request('https://torq.test/v1/admin/releases', { method: 'POST', body: form }),
        'admin-token',
      ),
    ).rejects.toMatchObject({ code: 'experiment_running' })
    expect(await listKeys(await sha(bytes))).toHaveLength(1)
  })

  it('refuses to resume a release newer than an arm, and allows older releases, the arms and other framework ids', async () => {
    const app = freshApp()
    const older = (await publish({ appId: app, stopped: true })).id
    const otherFramework = (await publish({ appId: app, stopped: true, frameworkId: OTHER_FRAMEWORK })).id
    const ids = await arms(app)
    const { experiment } = await started(app, ids)
    const newer = (await publish({ appId: app, stopped: true })).id

    const refused = await error(await patchRelease(newer, { enabled: true }))
    expect([refused.status, refused.error]).toEqual([409, 'experiment_running'])
    expect(refused.message).toContain('experiment checkout')
    expect((await row(newer)).enabled).toBe(0)
    expect(await audit(newer)).not.toContain('release.enabled {"percent":1}')

    expect((await patchRelease(older, { enabled: true })).status).toBe(200)
    expect((await patchRelease(otherFramework, { enabled: true })).status).toBe(200)
    expect((await patchRelease(ids[0] as string, { enabled: false })).status).toBe(200)
    expect((await patchRelease(ids[0] as string, { enabled: true })).status).toBe(200)
    // After the end the same resume is allowed.
    expect((await end(experiment.id, { none: true })).status).toBe(200)
    expect((await patchRelease(newer, { enabled: true })).status).toBe(200)
  })

  it('loses a resume to a Start that committed after the route read', async () => {
    const app = freshApp()
    const ids = await arms(app)
    const newer = (await publish({ appId: app, stopped: true })).id
    // `newer` is stopped and free when read; the Start comes first. Seq order: arms, then `newer`.
    const db = racing(async () => void (await start(app, ids)))
    await expect(changeRelease(db, 'admin-token', new Date(), newer, { enabled: true })).rejects.toMatchObject({
      code: 'experiment_running',
    })
    expect((await row(newer)).enabled).toBe(0)
  })
})

describe('rollback and experiments', () => {
  it('refuses --to a running arm with experiment_arm and changes nothing', async () => {
    const app = freshApp()
    const ids = await arms(app)
    const { experiment } = await started(app, ids)
    const label = (await row(ids[0] as string)).label
    const answer = await error(await post('/v1/admin/rollback', { ...channel(app), to: ids[0] }))
    expect([answer.status, answer.error]).toEqual([409, 'experiment_arm'])
    expect(answer.message).toBe(
      `v${label} is an arm of experiment checkout. To keep it, end the experiment with v${label} as the winner.`,
    )
    expect((await row(ids[1] as string)).enabled).toBe(1)
    expect((await audit(experiment.id)).filter((a) => a.startsWith('experiment.ended'))).toEqual([])
  })

  it('--to an older release ends the experiment, stops its arms, clears ranges and names it in the answer', async () => {
    const app = freshApp()
    const base = (await publish({ appId: app })).id
    const ids = await arms(app)
    const { experiment } = await started(app, ids)
    const answer = await post('/v1/admin/rollback', { ...channel(app), to: base })
    expect(await answer.json()).toEqual({
      disabled: 2,
      enabledId: base,
      endedExperiments: [{ id: experiment.id, name: 'checkout' }],
    })
    for (const id of ids) expect(await row(id)).toMatchObject({ enabled: 0, arm_lo: null, arm_hi: null })
    expect(await audit(ids[0] as string)).toContain(`release.rollback {"to":"${base}","effect":"stopped"}`)
    expect((await audit(experiment.id)).slice(-1)).toEqual([
      `experiment.ended ${JSON.stringify({ name: 'checkout', outcome: 'none', winner: null, cause: 'rolled_back' })}`,
    ])
    expect(
      await env.DB.prepare('SELECT state, outcome FROM experiments WHERE id = ?').bind(experiment.id).first(),
    ).toEqual({
      state: 'ended',
      outcome: 'none',
    })
  })

  it('--to a release of the same framework id above the arms ends the experiment too', async () => {
    const app = freshApp()
    const ids = await arms(app)
    const { experiment } = await started(app, ids)
    const target = (await publish({ appId: app, stopped: true })).id
    const answer = (await (await post('/v1/admin/rollback', { ...channel(app), to: target })).json()) as {
      disabled: number
      endedExperiments: unknown[]
    }
    expect(answer.endedExperiments).toEqual([{ id: experiment.id, name: 'checkout' }])
    // The target went live, and both arms are stopped; the rollback counts them.
    expect(answer.disabled).toBe(2)
    expect((await row(target)).enabled).toBe(1)
    for (const id of ids) expect((await row(id)).enabled).toBe(0)
    expect((await audit(ids[0] as string)).filter((a) => a.startsWith('release.stopped'))).toEqual([
      'release.stopped -',
    ])
  })

  it('--to a release of another framework id that no arm is newer than leaves the experiment running', async () => {
    const app = freshApp()
    const ids = await arms(app)
    const { experiment } = await started(app, ids)
    const other = (await publish({ appId: app, stopped: true, frameworkId: OTHER_FRAMEWORK })).id
    const answer = (await (await post('/v1/admin/rollback', { ...channel(app), to: other })).json()) as {
      endedExperiments: unknown[]
    }
    expect(answer.endedExperiments).toEqual([])
    expect((await row(ids[0] as string)).enabled).toBe(1)
    expect(await env.DB.prepare('SELECT state FROM experiments WHERE id = ?').bind(experiment.id).first('state')).toBe(
      'running',
    )
  })

  it('--embedded ends every running experiment on the channel, and none on another platform', async () => {
    const app = freshApp()
    const ids = await arms(app)
    const { experiment: one } = await started(app, ids)
    const more = await arms(app, 2, { frameworkId: OTHER_FRAMEWORK })
    const { experiment: two } = await started(app, more, { name: 'beside' })
    const android = (await publish({ appId: app, platform: 'android', stopped: true })).id
    const android2 = (await publish({ appId: app, platform: 'android', stopped: true })).id
    const { experiment: three } = await (async () => {
      const response = await post('/v1/admin/experiments', {
        appId: app,
        platform: 'android',
        channel: 'production',
        name: 'checkout',
        arms: [android, android2],
      })
      return (await response.json()) as { experiment: Experiment }
    })()
    const answer = (await (await post('/v1/admin/rollback', channel(app))).json()) as {
      disabled: number
      endedExperiments: { id: string }[]
    }
    expect(answer.endedExperiments.map((e) => e.id).sort()).toEqual([one.id, two.id].sort())
    expect(answer.disabled).toBe(4)
    for (const id of [...ids, ...more]) expect(await row(id)).toMatchObject({ enabled: 0, arm_lo: null })
    expect((await row(android)).enabled).toBe(1)
    expect(await env.DB.prepare('SELECT state FROM experiments WHERE id = ?').bind(three.id).first('state')).toBe(
      'running',
    )
  })

  it("also ends an experiment that a Start committed between the rollback's reads and its batch", async () => {
    const app = freshApp()
    const base = (await publish({ appId: app })).id
    const ids = await arms(app)
    const db = racing(async () => void (await start(app, ids)))
    const result = await rollBack(db, 'admin-token', new Date(), { ...channel(app), platform: 'ios' }, { to: base })
    expect(result.endedExperiments).toHaveLength(1)
    for (const id of ids) expect(await row(id)).toMatchObject({ enabled: 0, arm_lo: null })
  })

  it('newest keeps its meaning and ends nothing', async () => {
    const app = freshApp()
    const ids = await arms(app)
    await started(app, ids)
    const response = await consoleCall('/v1/dash/rollback', {
      method: 'POST',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ ...channel(app), newest: true }),
    })
    expect(await response.json()).toEqual({ disabled: 1, enabledId: null, endedExperiments: [] })
  })
})

describe('launch', () => {
  /** What a device gets: a release id, 'none' or 'embedded'. */
  async function get(app: string, installId: string, extra: Record<string, unknown> = {}): Promise<string> {
    const { body } = await launch({ appId: app }, { installId, ...extra })
    if (body.action === 'update') return (JSON.parse(body.manifest as string) as { id: string }).id
    return body.action === 'rollBackToEmbedded' ? 'embedded' : 'none'
  }
  const installs = Array.from({ length: 60 }, () => uuidv4())

  async function expected(
    experimentId: string,
    percent: number,
    ranges: [string, number, number][],
    outside: string,
    install: string,
  ) {
    const draw = await experimentDraw(install, experimentId)
    return ranges.find(([, lo, hi]) => inExperiment(draw, percent, lo, hi))?.[0] ?? outside
  }

  it('assigns devices on a React Native fingerprint to its arms, and gives a device on another one no arm', async () => {
    const app = freshApp()
    const frameworkId = 'd'.repeat(64)
    const native = { frameworkId, framework: 'react-native' as const }
    const [a, b] = (await arms(app, 2, native)) as [string, string]
    await started(app, [a, b])
    const seen = new Set<string>()
    for (const install of installs) {
      seen.add(await get(app, install, { frameworkId, framework: 'react-native' }))
    }
    expect([...seen].sort()).toEqual([a, b].sort())
    // Another fingerprint has no release, so the experiment never reaches it.
    const other = 'e'.repeat(64)
    for (const install of installs.slice(0, 10)) {
      await get(app, install, { frameworkId: other, framework: 'react-native' })
      expect(await get(app, install, { frameworkId: other, framework: 'react-native' })).toBe('none')
    }
  })

  it('gives each device the arm its draw says, or the outside release', async () => {
    const app = freshApp()
    const outside = (await publish({ appId: app })).id
    const [a, b] = (await arms(app)) as [string, string]
    const { experiment } = await started(app, [a, b], { percent: 50 })
    const seen = new Set<string>()
    for (const install of installs) {
      const want = await expected(
        experiment.id,
        50,
        [
          [a, 0, 50],
          [b, 50, 100],
        ],
        outside,
        install,
      )
      expect(await get(app, install), install).toBe(want)
      seen.add(want)
    }
    expect([...seen].sort()).toEqual([a, b, outside].sort())
  })

  it('keeps a device in its arm after a Raise, and moves none between arms', async () => {
    const app = freshApp()
    const outside = (await publish({ appId: app })).id
    const [a, b] = (await arms(app)) as [string, string]
    const { experiment } = await started(app, [a, b], { percent: 20 })
    const before = new Map<string, string>()
    for (const install of installs) before.set(install, await get(app, install))
    expect((await raise(experiment.id, 70)).status).toBe(200)
    for (const install of installs) {
      const was = before.get(install) as string
      const now = await get(app, install)
      if (was !== outside) expect(now, install).toBe(was)
      else expect([outside, a, b]).toContain(now)
    }
  })

  it('sends a device that failed its arm to the outside release, never to the other arm', async () => {
    const app = freshApp()
    const outside = (await publish({ appId: app })).id
    const [a, b] = (await arms(app)) as [string, string]
    const { experiment } = await started(app, [a, b])
    let tried = 0
    for (const install of installs) {
      const arm = await expected(
        experiment.id,
        100,
        [
          [a, 0, 50],
          [b, 50, 100],
        ],
        outside,
        install,
      )
      expect(arm).not.toBe(outside)
      expect(await get(app, install, { failedUpdateIds: [arm] }), install).toBe(outside)
      tried += 1
    }
    expect(tried).toBe(installs.length)
  })

  it('gives devices of a paused arm that have not downloaded it the outside release, and keeps the current one', async () => {
    const app = freshApp()
    const outside = (await publish({ appId: app })).id
    const [a, b] = (await arms(app)) as [string, string]
    const { experiment } = await started(app, [a, b])
    expect((await patchRelease(a, { paused: true })).status).toBe(200)
    let kept = 0
    for (const install of installs) {
      const arm = await expected(
        experiment.id,
        100,
        [
          [a, 0, 50],
          [b, 50, 100],
        ],
        outside,
        install,
      )
      if (arm === a) {
        expect(await get(app, install), 'unassigned').toBe(outside)
        expect(await get(app, install, { currentUpdateId: a }), 'current kept').toBe('none')
        kept += 1
      } else {
        expect(await get(app, install)).toBe(b)
      }
    }
    expect(kept).toBeGreaterThan(0)
  })

  it("moves the losing arm's devices to the winner, which keeps the experiment's percent and full range", async () => {
    const app = freshApp()
    const outside = (await publish({ appId: app })).id
    const [a, b] = (await arms(app)) as [string, string]
    const { experiment } = await started(app, [a, b], { percent: 50 })
    const onA = new Set<string>()
    for (const install of installs) {
      if ((await get(app, install)) === a) onA.add(install)
    }
    expect((await end(experiment.id, { winner: b })).status).toBe(200)
    for (const install of installs) {
      const draw = await experimentDraw(install, experiment.id)
      const want = draw.gate < 50 ? b : outside
      expect(await get(app, install), install).toBe(want)
      if (onA.has(install)) expect(want).toBe(b)
    }
    // Devices already on the winner keep it.
    for (const install of installs) {
      const draw = await experimentDraw(install, experiment.id)
      if (draw.gate < 50) expect(await get(app, install, { currentUpdateId: b })).toBe('none')
    }
  })

  it('tests a loser resumed after End with inRollout at its own percent, not its old slice', async () => {
    const app = freshApp()
    const outside = (await publish({ appId: app })).id
    const [a, b] = (await arms(app)) as [string, string]
    const { experiment } = await started(app, [a, b], { percent: 50 })
    expect((await end(experiment.id, { none: true })).status).toBe(200)
    expect((await patchRelease(b, { enabled: true })).status).toBe(200)
    expect(await row(b)).toMatchObject({ arm_lo: null, arm_hi: null, rollout_percent: 50 })
    let on = 0
    for (const install of installs) {
      const want = (await inRollout(install, b, 50)) ? b : outside
      expect(await get(app, install), install).toBe(want)
      if (want === b) on += 1
    }
    expect(on).toBeGreaterThan(0)
  })

  it("gives devices an ended-with-no-winner experiment's outside release, or the store build with none", async () => {
    const app = freshApp()
    const ids = await arms(app)
    const { experiment } = await started(app, ids)
    expect(await get(app, installs[0] as string)).not.toBe('none')
    expect((await end(experiment.id, { none: true })).status).toBe(200)
    expect(await get(app, installs[0] as string)).toBe('none')
    expect(await get(app, installs[1] as string, { currentUpdateId: ids[0] })).toBe('embedded')
  })
})

describe('checks', () => {
  it("selects experiment_id and whether the arm's experiment is running", async () => {
    const app = freshApp()
    const ids = await arms(app)
    const { experiment } = await started(app, ids)
    const live = async () =>
      (
        await env.DB.prepare(LIVE_SQL)
          .bind(500)
          .all<{ id: string; experiment_id: string | null; arm_running: number }>()
      ).results.filter((r) => ids.includes(r.id))
    expect((await live()).map((r) => [r.experiment_id, r.arm_running])).toEqual([
      [experiment.id, 1],
      [experiment.id, 1],
    ])
    expect((await end(experiment.id, { winner: ids[1] })).status).toBe(200)
    expect((await live()).map((r) => [r.experiment_id, r.arm_running])).toEqual([[experiment.id, 0]])
  })

  const settings = settingsByKind(effectiveSettings([]))
  const release = (id: string, seq: number, extra: Record<string, unknown> = {}) => ({
    id,
    seq,
    app_id: 'a',
    platform: 'ios' as const,
    channel: 'production',
    framework_id: 'f',
    enabled: 1,
    paused: 0,
    rollout_percent: 20,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: null,
    ...extra,
  })
  const counts = (n: number, failed: number) => ({ downloaded: n, applied: n - failed, failed, n })
  const now = new Date('2026-12-09T00:00:00.000Z')

  it('compares an arm with the release before the experiment, never with its sibling, and sends no rollout_waiting for it', () => {
    const live = [
      release('arm2', 3, { experiment_id: 'x', arm_running: 1 }),
      release('arm1', 2, { experiment_id: 'x', arm_running: 1 }),
      release('base', 1, { rollout_percent: 100 }),
    ]
    const found = evaluate({
      live,
      counts: new Map([
        ['arm2', counts(1000, 200)],
        ['arm1', counts(1000, 10)],
        ['base', counts(1000, 10)],
      ]),
      settings,
      now,
      truncated: false,
    }).findings.filter((f) => f.kind === 'regression' || f.kind === 'rollout_waiting')
    // arm2 is worse than arm1 and base: against base it still alerts, and the alert names base, not arm1.
    expect(found.map((f) => [f.kind, f.releaseId, (f.detail as { previousId?: string }).previousId])).toEqual([
      ['regression', 'arm2', 'base'],
    ])
  })

  it('still sends rollout_waiting for a winner, which is an ordinary release again', () => {
    const found = evaluate({
      live: [release('w', 2, { experiment_id: 'x', arm_running: 0 })],
      counts: new Map([['w', counts(1000, 1)]]),
      settings,
      now,
      truncated: false,
    }).findings.filter((f) => f.kind === 'rollout_waiting')
    expect(found.map((f) => f.releaseId)).toEqual(['w'])
  })
})

describe('reads', () => {
  it('lists experiments newest first with the name and running filters, and reads one by id', async () => {
    const app = freshApp()
    const ids = await arms(app)
    const { experiment: first } = await started(app, ids)
    expect((await end(first.id, { none: true })).status).toBe(200)
    const more = await arms(app)
    const { experiment: second } = await started(app, more)
    const q = `appId=${app}&channel=production`
    const all = (await (await admin(`/v1/admin/experiments?${q}`)).json()) as { experiments: Experiment[] }
    expect(all.experiments.map((e) => e.id)).toEqual([second.id, first.id])
    const named = (await (await admin(`/v1/admin/experiments?${q}&name=checkout`)).json()) as {
      experiments: Experiment[]
    }
    expect(named.experiments).toHaveLength(2)
    const running = (await (await admin(`/v1/admin/experiments?${q}&running=1&platform=ios`)).json()) as {
      experiments: Experiment[]
    }
    expect(running.experiments.map((e) => e.id)).toEqual([second.id])
    expect(
      ((await (await admin(`/v1/admin/experiments/${first.id}`)).json()) as { experiment: Experiment }).experiment
        .state,
    ).toBe('ended')
    const missing = await error(await admin('/v1/admin/experiments/nope'))
    expect([missing.status, missing.error]).toEqual([404, 'experiment_not_found'])
    expect((await error(await admin(`/v1/admin/experiments`))).error).toBe('invalid_request')
    expect((await call401('/v1/admin/experiments?' + q)).status).toBe(401)
  })
})
