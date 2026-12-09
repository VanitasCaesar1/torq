import type { Experiment } from 'torq-protocol'
import { describe, expect, it } from 'vitest'
import { adminHeaders, consoleCall, seedMember } from './console-helpers'
import { arms, audit, channel, error, row, started } from './experiments-helpers'
import { admin, daysAgo, freshApp, launch, publish } from './helpers'
import { env } from './target'

// The console's experiment routes and the console's release reads (experiments.md, PR 3). It runs in the console project,
// which has the bindings a browser session needs.

describe('console reads', () => {
  it('shows experimentId, experimentName, armLo and armHi on the admin and console release rows', async () => {
    const app = freshApp()
    const [a, b] = await arms(app)
    const { experiment } = await started(app, [a as string, b as string])
    const q = `appId=${app}&platform=ios&channel=production`
    const { releases } = (await (await admin(`/v1/admin/releases?${q}`)).json()) as {
      releases: Record<string, unknown>[]
    }
    expect(releases.map((r) => [r.experimentId, r.experimentName, r.armLo, r.armHi])).toEqual([
      [experiment.id, 'checkout', 50, 100],
      [experiment.id, 'checkout', 0, 50],
    ])
    const dash = (await (await consoleCall(`/v1/dash/releases?${q}`, { headers: adminHeaders })).json()) as {
      releases: Record<string, unknown>[]
    }
    expect(dash.releases.map((r) => [r.experimentName, r.armLo, r.everRun])).toEqual([
      ['checkout', 50, false],
      ['checkout', 0, false],
    ])
    await env.DB.prepare("INSERT INTO stats (release_id, day, event, reason, count) VALUES (?, ?, 'downloaded', '', 2)")
      .bind(a, daysAgo(0))
      .run()
    const one = (await (await consoleCall(`/v1/dash/releases/${a}`, { headers: adminHeaders })).json()) as {
      release: Record<string, unknown>
    }
    expect(one.release).toMatchObject({
      experimentId: experiment.id,
      experimentName: 'checkout',
      armLo: 0,
      everRun: true,
    })
  })

  it('writes experiment rows to the audit log with the channel of the experiment', async () => {
    const app = freshApp()
    const ids = await arms(app)
    const { experiment } = await started(app, ids)
    const response = await consoleCall(`/v1/dash/audit?target=${experiment.id}`, { headers: adminHeaders })
    const { entries } = (await response.json()) as { entries: { action: string; channel: string | null }[] }
    expect(entries.map((e) => [e.action, e.channel])).toEqual([['experiment.started', 'ios/production']])
  })
})

describe('console routes', () => {
  const dash = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') =>
    consoleCall(path, {
      method,
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })

  it('starts, reads, raises and ends through /v1/dash/experiments', async () => {
    const app = freshApp()
    await publish({ appId: app })
    const [a, b] = (await arms(app)) as [string, string]
    const startResponse = await dash('/v1/dash/experiments', {
      ...channel(app),
      name: 'checkout',
      arms: [a, b],
      percent: 10,
    })
    expect(startResponse.status).toBe(200)
    const { experiment } = (await startResponse.json()) as { experiment: Experiment }
    expect(experiment.createdBy).toBe('admin-token')

    const list = (await (await dash(`/v1/dash/experiments?appId=${app}&platform=ios&channel=production`)).json()) as {
      experiments: Experiment[]
    }
    expect(list.experiments.map((e) => e.id)).toEqual([experiment.id])
    expect((await dash(`/v1/dash/experiments?appId=${app}&platform=ios`)).status).toBe(400)

    await launch({ appId: app }, { events: [] })
    const data = (await (await dash(`/v1/dash/experiments/${experiment.id}`)).json()) as {
      experiment: Experiment
      since: string
      until: string
      outside: { releaseId: string; label: number | null }
      arms: { releaseId: string; counts: Record<string, number> }[]
      days: { day: string }[]
    }
    expect(data.experiment.id).toBe(experiment.id)
    expect(data.arms.map((x) => x.releaseId)).toEqual([a, b])
    expect(data.outside.label).toBe(1)
    expect(data.since).toBe(data.until)
    expect(data.days).toHaveLength(1)
    expect(Object.keys(data.arms[0]?.counts ?? {}).sort()).toEqual(
      ['activeDeviceDays', 'downloads', 'f', 'jsErrors', 'n', 'notMarked'].sort(),
    )

    expect((await dash(`/v1/dash/experiments/${experiment.id}/raise`, { percent: 60 })).status).toBe(200)
    expect((await row(a)).rollout_percent).toBe(60)
    const ended = await dash(`/v1/dash/experiments/${experiment.id}/end`, { winner: `v${(await row(a)).label}` })
    expect(ended.status).toBe(200)
    expect(((await ended.json()) as { experiment: Experiment }).experiment.winnerReleaseId).toBe(a)
    expect((await dash('/v1/dash/experiments/nope')).status).toBe(404)
    // The audit actor is the admin token for Start, Raise and End.
    expect((await audit(experiment.id)).length).toBe(3)
  })

  it('refuses Start and Raise with conflict when the device Worker is older than 0012 or can not be read', async () => {
    const app = freshApp()
    const ids = await arms(app)
    const old = { fetch: async () => Response.json({ ok: true, version: 'x', schema: 11 }) } as unknown as Fetcher
    const broken = { fetch: async () => new Response('no', { status: 500 }) } as unknown as Fetcher
    const call = (device: Fetcher, path: string, body: unknown) =>
      consoleCall(
        path,
        {
          method: 'POST',
          headers: { ...adminHeaders, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
        { DEVICE: device },
      )
    for (const device of [old, broken]) {
      const answer = await error(await call(device, '/v1/dash/experiments', { ...channel(app), name: 'x', arms: ids }))
      expect([answer.status, answer.error]).toEqual([409, 'conflict'])
      expect(answer.message).toBe('The device Worker is older than this console. Run `torq deploy` first.')
    }
    const { experiment } = await started(app, ids, { percent: 10 })
    for (const device of [old, broken]) {
      expect((await call(device, `/v1/dash/experiments/${experiment.id}/raise`, { percent: 50 })).status).toBe(409)
    }
    expect((await row(ids[0] as string)).rollout_percent).toBe(10)
    // End and the reads do not need the device Worker.
    const current = { fetch: async () => Response.json({ ok: true, version: 'x', schema: 12 }) } as unknown as Fetcher
    expect((await call(current, `/v1/dash/experiments/${experiment.id}/raise`, { percent: 50 })).status).toBe(200)
    expect((await call(old, `/v1/dash/experiments/${experiment.id}/end`, { none: true })).status).toBe(200)
  })

  it('lets a releaser write and a viewer only read', async () => {
    const app = freshApp()
    const ids = await arms(app)
    const viewer = await seedMember('viewer')
    const releaser = await seedMember('releaser')
    const as = (member: { cookie: string }, path: string, body?: unknown) =>
      consoleCall(path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          cookie: member.cookie,
          'content-type': 'application/json',
          'x-torq': '1',
          origin: 'https://console.test',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    const body = { ...channel(app), name: 'checkout', arms: ids }
    expect((await as(viewer as never, '/v1/dash/experiments', body)).status).toBe(403)
    expect(
      (await as(viewer as never, `/v1/dash/experiments?appId=${app}&platform=ios&channel=production`)).status,
    ).toBe(200)
    const made = await as(releaser as never, '/v1/dash/experiments', body)
    expect(made.status).toBe(200)
    const { experiment } = (await made.json()) as { experiment: Experiment }
    expect(experiment.createdBy).toMatch(/^user:/)
  })
})
