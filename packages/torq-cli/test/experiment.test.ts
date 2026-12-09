import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import type { EndExperimentResponse, Experiment } from 'torq-protocol'
import { commandHelp, parseCommand } from '../src/args'
import { realCliDeps, runCli } from '../src/cli'
import { endSentence } from '../src/commands/experiment'
import { makeApp, makeContext } from './helpers'

// A fake 0.4.1 server: health, the experiment routes, the releases list and the insights rows. It records every call.

const TODAY = new Date().toISOString().slice(0, 10)
const ID = '0190a0aa-1111-7222-8333-444455556666'

const arm = (label: number, weight = 50, extra: object = {}) => ({
  releaseId: `r${label}`,
  label,
  weight,
  enabled: true,
  paused: false,
  ...extra,
})

const experiment = (extra: Partial<Experiment> = {}): Experiment => ({
  id: ID,
  appId: 'myapp',
  platform: 'ios',
  channel: 'production',
  frameworkId: 'f',
  name: 'checkout',
  state: 'running',
  percent: 20,
  arms: [arm(21), arm(22)],
  outcome: null,
  winnerReleaseId: null,
  createdBy: 'admin',
  startedAt: new Date().toISOString(),
  endedAt: null,
  endedBy: null,
  ...extra,
})

const release = (label: number, extra: object = {}) => ({
  seq: label,
  id: `r${label}`,
  label,
  appId: 'myapp',
  platform: 'ios',
  channel: 'production',
  frameworkId: 'f',
  manifest: '{}',
  signature: 's',
  bundleSha256: 'h',
  bundleSize: 1,
  rolloutPercent: 20,
  enabled: true,
  paused: false,
  message: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: null,
  ...extra,
})

const row = (releaseId: string, event: string, count: number, reason = '') => ({
  releaseId,
  day: TODAY,
  event,
  reason,
  count,
  label: Number(releaseId.slice(1)),
})

let schema = 12
let experiments: Experiment[] = []
let releases: object[] = []
let rows: object[] = []
let startWarning: string | null = null
let endAnswer: EndExperimentResponse | null = null
let rollbackAnswer: object = { disabled: 1, enabledId: null }
let calls: { method: string; path: string; body: unknown }[] = []
let server: ReturnType<typeof Bun.serve>
let root: string

const started = (): Experiment => experiment({ percent: 20 })

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const text = await request.text()
      const body = text ? (JSON.parse(text) as unknown) : null
      calls.push({ method: request.method, path: url.pathname + url.search, body })
      if (url.pathname === '/v1/health') return Response.json({ ok: true, version: 'x', schema })
      if (request.headers.get('authorization') !== 'Bearer secret') {
        return Response.json({ error: 'unauthorized', message: 'no' }, { status: 401 })
      }
      const p = url.pathname
      if (p === '/v1/admin/experiments' && request.method === 'GET') {
        const { searchParams } = url
        const list = experiments.filter(
          (e) =>
            (searchParams.get('platform') === null || e.platform === searchParams.get('platform')) &&
            (searchParams.get('name') === null || e.name === searchParams.get('name')) &&
            (searchParams.get('running') !== '1' || e.state === 'running'),
        )
        return Response.json({ experiments: list })
      }
      if (p === '/v1/admin/experiments' && request.method === 'POST') {
        const b = body as { name: string; arms: string[]; percent?: number }
        return Response.json({
          experiment: { ...started(), name: b.name, percent: b.percent ?? 100 },
          warning: startWarning,
        })
      }
      const one = /^\/v1\/admin\/experiments\/([^/]+)(\/raise|\/end)?$/.exec(p)
      if (one) {
        const found = experiments.find((e) => e.id === one[1])
        if (!found)
          return Response.json({ error: 'experiment_not_found', message: 'no such experiment' }, { status: 404 })
        if (one[2] === '/raise')
          return Response.json({ experiment: { ...found, percent: (body as { percent: number }).percent } })
        if (one[2] === '/end') return Response.json(endAnswer)
        return Response.json({ experiment: found })
      }
      if (p === '/v1/admin/releases') return Response.json({ releases })
      if (p === '/v1/admin/insights') return Response.json({ rows })
      if (p === '/v1/admin/rollback') return Response.json(rollbackAnswer)
      if (p.startsWith('/v1/admin/releases/')) return Response.json({ release: release(24, { enabled: false }) })
      return Response.json({ error: 'not_found', message: 'no such route' }, { status: 404 })
    },
  })
  root = await makeApp()
  await Bun.write(
    join(root, 'torq.json'),
    JSON.stringify({
      appId: 'myapp',
      channel: 'production',
      server: `http://localhost:${server.port}`,
      workerName: 'torq',
    }),
  )
})
afterAll(() => server.stop(true))

beforeEach(() => {
  schema = 12
  experiments = [experiment()]
  releases = [
    release(22, { experimentId: ID }),
    release(21, { experimentId: ID }),
    release(20, { rolloutPercent: 100 }),
  ]
  rows = []
  startWarning = null
  endAnswer = null
  rollbackAnswer = { disabled: 1, enabledId: null }
  calls = []
})

const env = { TORQ_ADMIN_TOKEN: 'secret' }

async function run(argv: string[]): Promise<{ code: number; lines: string[]; stderr: string }> {
  const { ctx, lines } = makeContext(root, env)
  ctx.fetch = globalThis.fetch
  const errors: string[] = []
  const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')))
  try {
    const code = await runCli(argv, ctx, realCliDeps)
    return { code, lines, stderr: errors.join('\n') }
  } finally {
    spy.mockRestore()
  }
}

const paths = (): string[] => calls.map((c) => `${c.method} ${c.path.split('?')[0]}`)

describe('torq experiment list', () => {
  test('lists both platforms, newest first, with arms and outcome', async () => {
    experiments = [
      experiment(),
      experiment({
        id: 'e2',
        name: 'banner',
        platform: 'android',
        state: 'ended',
        outcome: 'winner',
        winnerReleaseId: 'r22',
      }),
      experiment({ id: 'e3', name: 'old', state: 'ended', outcome: 'none' }),
    ]
    const r = await run(['experiment', 'list'])
    expect(r.code).toBe(0)
    expect(calls.filter((c) => c.path.startsWith('/v1/admin/experiments')).map((c) => c.path)).toEqual([
      '/v1/admin/experiments?appId=myapp&channel=production&platform=ios',
      '/v1/admin/experiments?appId=myapp&channel=production&platform=android',
    ])
    const text = r.lines.join('\n')
    expect(text).toContain('checkout  ios')
    expect(text).toContain('v21 50%, v22 50%')
    expect(text).toContain('winner v22')
    expect(text).toContain('no winner')
  })

  test('--platform asks for one platform; --channel overrides torq.json; --json prints the experiments', async () => {
    const r = await run(['experiment', 'list', '--platform', 'ios', '--channel', 'beta', '--json'])
    expect(calls.map((c) => c.path)).toContain('/v1/admin/experiments?appId=myapp&channel=beta&platform=ios')
    const body = JSON.parse(r.lines.join('\n'))
    expect(body.experiments).toHaveLength(1)
    expect(body.channel).toBe('beta')
  })

  test('says so when there are none', async () => {
    experiments = []
    expect((await run(['experiment', 'list'])).lines).toEqual(['No experiments on channel production.'])
  })
})

describe('torq experiment start', () => {
  test('sends the arms, split and percent, and prints the experiment and the warning', async () => {
    startWarning = 'Store build 2.3.0 was first seen after v21 was published: its devices can get v22 but not v21.'
    const r = await run([
      'experiment',
      'start',
      'checkout',
      '--platform',
      'ios',
      '--arms',
      'v21,v22',
      '--split',
      '50,50',
      '--percent',
      '20',
    ])
    expect(r.code).toBe(0)
    const post = calls.find((c) => c.method === 'POST')
    expect(post?.path).toBe('/v1/admin/experiments')
    expect(post?.body).toEqual({
      appId: 'myapp',
      platform: 'ios',
      channel: 'production',
      name: 'checkout',
      arms: ['v21', 'v22'],
      split: [50, 50],
      percent: 20,
    })
    expect(r.lines).toEqual([
      'Started experiment checkout on ios/production at 20% of devices: v21 50% / v22 50%.',
      `warning: ${startWarning}`,
    ])
  })

  test('without --split and --percent, leaves them to the server', async () => {
    await run(['experiment', 'start', 'checkout', '--platform', 'ios', '--arms', 'v21,v22,v23'])
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      appId: 'myapp',
      platform: 'ios',
      channel: 'production',
      name: 'checkout',
      arms: ['v21', 'v22', 'v23'],
    })
  })

  test.each([
    [['--arms', 'v21']],
    [['--arms', 'v21,v22,v23,v24']],
    [['--arms', 'v21,,v22']],
    [[]],
    [['--arms', 'v21,v22', '--split', '60,40,0']],
    [['--arms', 'v21,v22', '--split', 'a,b']],
    [['--arms', 'v21,v22', '--percent', '0']],
    [['--arms', 'v21,v22', '--percent', '101']],
  ])('usage error %j sends nothing', async (flags) => {
    const r = await run(['experiment', 'start', 'checkout', '--platform', 'ios', ...flags])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('torq:')
    expect(calls).toEqual([])
  })

  test('--platform is required', async () => {
    const r = await run(['experiment', 'start', 'checkout', '--arms', 'v21,v22'])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('--platform ios or --platform android is required')
    expect(calls).toEqual([])
  })
})

describe('old servers', () => {
  test.each([
    [['experiment', 'list']],
    [['experiment', 'status', 'checkout', '--platform', 'ios']],
    [['experiment', 'start', 'checkout', '--platform', 'ios', '--arms', 'v21,v22']],
    [['experiment', 'raise', 'checkout', '--platform', 'ios', '--percent', '50']],
    [['experiment', 'end', 'checkout', '--platform', 'ios', '--none']],
  ])('%j stops with the upgrade message and asks only for health', async (argv) => {
    schema = 11
    const r = await run(argv)
    expect(r.code).toBe(1)
    expect(r.stderr).toContain(
      'torq: This server is too old for experiments. Run `torq deploy` to upgrade it, then try again.',
    )
    expect(paths()).toEqual(['GET /v1/health'])
  })

  test('a health answer with no schema counts as an old server', async () => {
    schema = undefined as never
    const r = await run(['experiment', 'list'])
    expect(r.code).toBe(1)
    expect(paths()).toEqual(['GET /v1/health'])
  })
})

describe('torq experiment raise', () => {
  test('finds the experiment by name and raises it', async () => {
    const r = await run(['experiment', 'raise', 'checkout', '--platform', 'ios', '--percent', '50'])
    expect(r.code).toBe(0)
    expect(calls.map((c) => c.path)).toContain(
      '/v1/admin/experiments?appId=myapp&channel=production&platform=ios&name=checkout',
    )
    const post = calls.find((c) => c.method === 'POST')
    expect(post?.path).toBe(`/v1/admin/experiments/${ID}/raise`)
    expect(post?.body).toEqual({ percent: 50 })
    expect(r.lines).toEqual(['Experiment checkout is now at 50% of devices.'])
  })

  test('takes an id, and prefers a running experiment to an ended one of the same name', async () => {
    experiments = [experiment({ id: 'old', state: 'ended', outcome: 'none' }), experiment()]
    await run(['experiment', 'raise', 'checkout', '--platform', 'ios', '--percent', '50'])
    expect(calls.find((c) => c.method === 'POST')?.path).toBe(`/v1/admin/experiments/${ID}/raise`)
    calls = []
    await run(['experiment', 'raise', ID, '--platform', 'ios', '--percent', '60'])
    expect(calls.find((c) => c.method === 'POST')?.path).toBe(`/v1/admin/experiments/${ID}/raise`)
  })

  test('an unknown name is an error', async () => {
    const r = await run(['experiment', 'raise', 'nope', '--platform', 'ios', '--percent', '50'])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('no experiment nope on ios/production')
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })

  test('--percent is required and within 1 to 100', async () => {
    for (const flags of [[], ['--percent', '0'], ['--percent', '101']]) {
      calls = []
      const r = await run(['experiment', 'raise', 'checkout', '--platform', 'ios', ...flags])
      expect(r.code).toBe(1)
      expect(calls).toEqual([])
    }
  })
})

describe('torq experiment end', () => {
  const winnerAnswer = (): EndExperimentResponse => ({
    experiment: experiment({ state: 'ended', outcome: 'winner', winnerReleaseId: 'r22' }),
    stopped: [{ id: 'r21', label: 21 }],
    next: { id: 'r22', label: 22 },
  })

  test('--winner sends the ref and says what happens next', async () => {
    endAnswer = winnerAnswer()
    const r = await run(['experiment', 'end', 'checkout', '--platform', 'ios', '--winner', 'v22'])
    expect(r.code).toBe(0)
    const post = calls.find((c) => c.method === 'POST')
    expect(post?.path).toBe(`/v1/admin/experiments/${ID}/end`)
    expect(post?.body).toEqual({ winner: 'v22' })
    expect(r.lines).toEqual([
      "v22 takes over v21's devices and stays at 20%. Raise it with torq rollout v22 --percent <n>.",
    ])
  })

  test('--none stops the arms and names where their devices go', async () => {
    endAnswer = {
      experiment: experiment({ state: 'ended', outcome: 'none' }),
      stopped: [
        { id: 'r21', label: 21 },
        { id: 'r22', label: 22 },
      ],
      next: { id: 'r20', label: 20 },
    }
    const r = await run(['experiment', 'end', 'checkout', '--platform', 'ios', '--none'])
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ none: true })
    expect(r.lines).toEqual(['Stops v21 and v22 and ends experiment checkout. Their devices go back to v20.'])
  })

  test('with no release outside, the devices go back to the embedded bundle', () => {
    expect(
      endSentence({
        experiment: experiment({ state: 'ended', outcome: 'none' }),
        stopped: [
          { id: 'r21', label: 21 },
          { id: 'r22', label: 22 },
        ],
        next: 'embedded',
      }),
    ).toBe('Stops v21 and v22 and ends experiment checkout. Their devices go back to the embedded bundle.')
  })

  test('a winner over two losers, and arms with no label, are named', () => {
    const three = experiment({
      state: 'ended',
      outcome: 'winner',
      winnerReleaseId: 'r22',
      arms: [arm(21), arm(22), arm(23)],
    })
    expect(endSentence({ experiment: three, stopped: [], next: { id: 'r22', label: 22 } })).toBe(
      'v22 takes over the devices of v21 and v23 and stays at 20%. Raise it with torq rollout v22 --percent <n>.',
    )
    expect(
      endSentence({
        experiment: experiment({ state: 'ended', outcome: 'none' }),
        stopped: [{ id: 'abc', label: null }],
        next: 'embedded',
      }),
    ).toBe('Stops abc and ends experiment checkout. Their devices go back to the embedded bundle.')
  })

  test.each([[[]], [['--winner', 'v22', '--none']]])(
    'flags %j are a usage error, and nothing is sent',
    async (flags) => {
      const r = await run(['experiment', 'end', 'checkout', '--platform', 'ios', ...flags])
      expect(r.code).toBe(1)
      expect(r.stderr).toContain('give exactly one of --winner <vN|id> or --none')
      expect(calls).toEqual([])
    },
  )

  test('a refusal from the server is printed with its code', async () => {
    endAnswer = null
    const bad = Bun.serve({
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === '/v1/health') return Response.json({ ok: true, version: 'x', schema: 12 })
        if (request.method === 'GET') return Response.json({ experiments: [experiment()] })
        return Response.json({ error: 'experiment_winner', message: 'v22 is paused' }, { status: 409 })
      },
    })
    const dir = await makeApp()
    await Bun.write(
      join(dir, 'torq.json'),
      JSON.stringify({
        appId: 'myapp',
        channel: 'production',
        server: `http://localhost:${bad.port}`,
        workerName: 'torq',
      }),
    )
    const { ctx } = makeContext(dir, env)
    const errors: string[] = []
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')))
    try {
      const code = await runCli(
        ['experiment', 'end', 'checkout', '--platform', 'ios', '--winner', 'v22'],
        ctx,
        realCliDeps,
      )
      expect(code).toBe(1)
      expect(errors.join('\n')).toContain('experiment_winner: v22 is paused')
    } finally {
      spy.mockRestore()
      void bad.stop(true)
    }
  })
})

describe('torq experiment status', () => {
  const standard = (): void => {
    rows = [
      row('r21', 'downloaded', 404),
      row('r21', 'applied', 400),
      row('r21', 'failed', 4, 'js_error'),
      row('r21', 'active', 1000),
      row('r21', 'js_error', 10),
      row('r22', 'downloaded', 360),
      row('r22', 'applied', 300),
      row('r22', 'failed', 60, 'js_error'),
      row('r22', 'active', 500),
      row('r22', 'js_error', 5),
      row('r22', 'failed', 2, 'not_marked'),
    ]
  }

  test('prints a table per arm, the outside release, the split check and the verdict', async () => {
    standard()
    const r = await run(['experiment', 'status', 'checkout', '--platform', 'ios'])
    expect(r.code).toBe(0)
    const text = r.lines.join('\n')
    expect(text).toContain('Experiment checkout on ios/production: running, 20%')
    expect(text).toMatch(/v21\s+50%\s+live\s+404\s+1\.0% \(0\.4–2\.5%\)\s+10\.0\s+0/)
    expect(text).toMatch(/v22\s+50%\s+live\s+362\s+/)
    expect(text).toContain('Devices outside the experiment run v20.')
    expect(text).toContain('Split check: downloads match the weights.')
    expect(text).toContain('v22 fails more often than v21:')
    // One day into the experiment: one day of insights.
    expect(calls.find((c) => c.path.startsWith('/v1/admin/insights'))?.path).toContain('days=1')
  })

  test('asks for the days from the start to today, at most 90', async () => {
    experiments = [experiment({ startedAt: new Date(Date.now() - 4 * 86_400_000).toISOString() })]
    await run(['experiment', 'status', 'checkout', '--platform', 'ios'])
    expect(calls.find((c) => c.path.startsWith('/v1/admin/insights'))?.path).toContain('days=5')
    calls = []
    experiments = [experiment({ startedAt: new Date(Date.now() - 200 * 86_400_000).toISOString() })]
    const r = await run(['experiment', 'status', 'checkout', '--platform', 'ios'])
    expect(calls.find((c) => c.path.startsWith('/v1/admin/insights'))?.path).toContain('days=90')
    expect(r.lines.at(-1)).toBe('The experiment ran more than 90 days; these numbers cover the last 90.')
  })

  test('too few launches, and no active device-days, show as such', async () => {
    rows = [
      row('r21', 'applied', 12),
      row('r21', 'downloaded', 6),
      row('r22', 'applied', 30),
      row('r22', 'downloaded', 6),
    ]
    const r = await run(['experiment', 'status', 'checkout', '--platform', 'ios'])
    const text = r.lines.join('\n')
    expect(text).toContain('Split check not run: too few downloads yet.')
    expect(text).toContain('Too few launches on v21 to compare (12 of 20).')
    expect(text).toMatch(/v21\s+50%\s+live\s+12\s+0\.0% \(0\.0–24\.3%\)\s+—\s+0/)
  })

  test('a paused arm says why the split check did not run', async () => {
    standard()
    experiments = [experiment({ arms: [arm(21), arm(22, 50, { paused: true })] })]
    const text = (await run(['experiment', 'status', 'checkout', '--platform', 'ios'])).lines.join('\n')
    expect(text).toContain('Split check not run: v22 is paused.')
    expect(text).toContain('v22 fails more often than v21')
    expect(text).toMatch(/v22\s+50%\s+paused/)
  })

  test('an uneven split names the arm furthest from its weight and states no verdict', async () => {
    rows = [
      row('r21', 'downloaded', 610),
      row('r21', 'applied', 600),
      row('r22', 'downloaded', 390),
      row('r22', 'applied', 380),
    ]
    const text = (await run(['experiment', 'status', 'checkout', '--platform', 'ios'])).lines.join('\n')
    expect(text).toContain(
      'The split looks uneven: v21 has 61% of downloads for a 50% weight. A store build first seen during the experiment can cause this.',
    )
    expect(text).not.toContain('No clear difference')
    expect(text).not.toContain('fails')
  })

  test('with no release outside, devices run the embedded bundle', async () => {
    releases = [release(22, { experimentId: ID }), release(21, { experimentId: ID })]
    standard()
    expect((await run(['experiment', 'status', 'checkout', '--platform', 'ios'])).lines.join('\n')).toContain(
      'Devices outside the experiment run the embedded bundle.',
    )
  })

  test('an ended experiment prints its outcome and no outside line or split check', async () => {
    standard()
    experiments = [
      experiment({
        state: 'ended',
        outcome: 'winner',
        winnerReleaseId: 'r22',
        endedAt: new Date().toISOString(),
      }),
    ]
    const text = (await run(['experiment', 'status', 'checkout', '--platform', 'ios'])).lines.join('\n')
    expect(text).toContain(`Ended ${TODAY}: winner v22.`)
    expect(text).not.toContain('Devices outside')
    expect(text).not.toContain('Split check')
  })

  test('--json prints the ExperimentView', async () => {
    standard()
    const r = await run(['experiment', 'status', ID, '--platform', 'ios', '--json'])
    const view = JSON.parse(r.lines.join('\n'))
    expect(Object.keys(view).sort()).toEqual([
      'arms',
      'days',
      'experiment',
      'outside',
      'since',
      'split',
      'until',
      'verdicts',
    ])
    expect(view.outside).toEqual({ releaseId: 'r20', label: 20 })
    expect(view.arms[1].counts).toMatchObject({
      f: 62,
      n: 362,
      downloads: 360,
      jsErrors: 5,
      activeDeviceDays: 500,
      notMarked: 2,
    })
    expect(view.verdicts[0]).toMatchObject({ a: 'r22', b: 'r21', result: { verdict: 'higher' } })
    expect(view.split).toMatchObject({ ran: true, even: true })
  })

  test('an unknown experiment is an error', async () => {
    experiments = []
    const r = await run(['experiment', 'status', 'nope', '--platform', 'ios'])
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('no experiment nope on ios/production')
  })

  test('--platform is required', async () => {
    expect((await run(['experiment', 'status', 'checkout'])).code).toBe(1)
    expect(calls).toEqual([])
  })
})

describe('torq rollback and experiments', () => {
  test('when the newest release is an arm of a running experiment, ends it with no winner', async () => {
    endAnswer = {
      experiment: experiment({ state: 'ended', outcome: 'none' }),
      stopped: [
        { id: 'r21', label: 21 },
        { id: 'r22', label: 22 },
      ],
      next: { id: 'r20', label: 20 },
    }
    const r = await run(['rollback', '--platform', 'ios'])
    expect(r.code).toBe(0)
    expect(paths()).toEqual([
      'GET /v1/admin/releases',
      `GET /v1/admin/experiments/${ID}`,
      `POST /v1/admin/experiments/${ID}/end`,
    ])
    expect(calls[2]?.body).toEqual({ none: true, rollback: true })
    expect(r.lines).toEqual(['Stops v21 and v22 and ends experiment checkout. Their devices go back to v20.'])
  })

  test('an arm of an ended experiment is stopped with a PATCH, as before', async () => {
    experiments = [experiment({ state: 'ended', outcome: 'winner', winnerReleaseId: 'r22' })]
    const r = await run(['rollback', '--platform', 'ios'])
    expect(paths()).toEqual([
      'GET /v1/admin/releases',
      `GET /v1/admin/experiments/${ID}`,
      'PATCH /v1/admin/releases/r22',
    ])
    expect(r.lines[0]).toStartWith('Disabled release r22.')
  })

  test('a newest release with no experiment never asks for one (and a 0.4.0 server sends no experimentId)', async () => {
    releases = [release(24), release(23)].map(({ ...r }) => r)
    await run(['rollback', '--platform', 'ios'])
    expect(paths()).toEqual(['GET /v1/admin/releases', 'PATCH /v1/admin/releases/r24'])
  })

  test('--to prints each experiment the rollback ended', async () => {
    rollbackAnswer = { disabled: 2, enabledId: 'r20', endedExperiments: [{ id: ID, name: 'checkout' }] }
    const r = await run(['rollback', '--platform', 'ios', '--to', 'r20'])
    expect(r.lines).toEqual([
      'Release r20 is now the newest enabled release; disabled 2 newer release(s).',
      'Ended experiment checkout.',
    ])
  })

  test('--embedded prints them too, and a 0.4.0 answer prints no extra line', async () => {
    rollbackAnswer = { disabled: 3, enabledId: null, endedExperiments: [{ id: ID, name: 'checkout' }] }
    expect((await run(['rollback', '--platform', 'ios', '--embedded'])).lines).toEqual([
      'Disabled 3 release(s). Devices go to the embedded bundle.',
      'Ended experiment checkout.',
    ])
    rollbackAnswer = { disabled: 3, enabledId: null }
    expect((await run(['rollback', '--platform', 'ios', '--embedded'])).lines).toHaveLength(1)
  })
})

describe('help', () => {
  test('every experiment command and flag is described', () => {
    const top = commandHelp('experiment')
    for (const word of ['list', 'status', 'start', 'raise', 'end']) expect(top).toContain(word)
    expect(commandHelp('experiment', 'start')).toContain('--arms')
    expect(commandHelp('experiment', 'start')).toContain('--split')
    expect(commandHelp('experiment', 'start')).toContain('--percent')
    expect(commandHelp('experiment', 'end')).toContain('--winner')
    expect(commandHelp('experiment', 'end')).toContain('--none')
    expect(commandHelp('experiment', 'status')).toContain('--json')
    expect(commandHelp('experiment', 'raise')).toContain('--percent')
    expect(commandHelp('publish')).toContain('--stopped')
    expect(top).toContain('torq rollback')
  })

  test('`torq experiment start --help` prints help and sends nothing', async () => {
    const r = await run(['experiment', 'start', '--help'])
    expect(r.code).toBe(0)
    expect(calls).toEqual([])
    expect(parseCommand(['experiment', 'end', 'x', '--none'])).toMatchObject({ subcommand: 'end' })
  })
})
