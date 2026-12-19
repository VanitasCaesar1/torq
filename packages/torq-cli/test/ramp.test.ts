import { beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { generateKeyPair, type PutRampResponse, type Ramp, type RampWarning } from 'torq-protocol'
import { join } from 'node:path'
import type { BuildDeps } from '../src/bundle/build'
import { realCliDeps, runCli } from '../src/cli'
import { HEALTH_WAIT } from '../src/health'
import { dashRelease, detailFixture, rampFixture } from './ramp-fixtures'
import { FRAMEWORK_ID, makeApp, makeContext, sampleAppCode } from './helpers'

HEALTH_WAIT.timeoutMs = 40
HEALTH_WAIT.intervalMs = 5

const SERVER = 'https://server.test'
const CONSOLE = 'https://console.test'
const env = { TORQ_ADMIN_TOKEN: 'secret' }
const V14 = '01JG8Q2M-0000-7000-8000-000000000014'
const V13 = '01JG8Q2M-0000-7000-8000-000000000013'

interface Sent {
  method: string
  host: string
  path: string
  body: unknown
}

/** The fake deployment: a device Worker and a console that answer as 0.5 ones, and what each test changes. */
interface World {
  dir: string
  sent: Sent[]
  schema: number
  /** The label the server numbers the next release with. */
  label: number
  /** `GET /v1/dash/ramps`'s `current`, and `ramps`. */
  current: Ramp[]
  listed: Ramp[]
  /** Replaces the answer to a ramp route: PUT, DELETE, resume or the release read. */
  route?: (sent: Sent) => Response | undefined
  warnings: RampWarning[]
  releaseRamp: Ramp | null
  builds: number
  uploads: number
  /** The `seq` of the server's stored statement for myapp, or null for none. */
  statementSeq: number | null
}

const nitro = { cliDir: '/cli', bundlerDir: '/bundler', hermesDir: '/hermes', cliVersion: '0.5.0' }
const fakeBytecode = new Uint8Array([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f, 96, 0, 0, 0, 1, 2, 3])
let world: World
const deps: BuildDeps = {
  resolve: async () => nitro,
  split: async () => {
    world.builds++
    return { app: sampleAppCode(), fonts: [] }
  },
  compile: async () => ({ bytecode: new Uint8Array(fakeBytecode) }),
}

let keys: Awaited<ReturnType<typeof generateKeyPair>>
beforeAll(async () => {
  keys = await generateKeyPair()
})

async function makeWorld(options: { console?: boolean; minStatementSeq?: number } = {}): Promise<World> {
  const dir = await makeApp({ name: 'MyApp' })
  await Bun.write(
    join(dir, 'torq.json'),
    JSON.stringify({
      appId: 'myapp',
      channel: 'production',
      server: SERVER,
      ...(options.console === false ? {} : { console: CONSOLE }),
      workerName: 'torq',
      ...(options.minStatementSeq === undefined
        ? {}
        : { signedAnswers: true, minStatementSeq: options.minStatementSeq }),
    }),
  )
  await Bun.write(join(dir, '.torq/private-key.pem'), keys.privatePem)
  await Bun.write(join(dir, '.torq/public-key.txt'), `${keys.keyId}:${keys.publicSpkiBase64}\n`)
  return {
    dir,
    sent: [],
    schema: 14,
    label: 14,
    current: [],
    listed: [],
    warnings: [],
    releaseRamp: rampFixture(),
    builds: 0,
    uploads: 0,
    statementSeq: null,
  }
}

const frameworks = {
  frameworks: [
    {
      frameworkId: FRAMEWORK_ID,
      firstSeen: '2026-12-01',
      registeredAt: null,
      source: 'reported',
      signedAnswers: false,
      versions: [],
    },
  ],
}

/** The answer a ramp route gives when the test does not replace it. */
function defaultRoute(sent: Sent): Response {
  const id = decodeURIComponent(sent.path.split('/')[4] ?? V14)
  if (sent.method === 'PUT') {
    const body = sent.body as { steps: number[]; dwellMinutes?: number; minSample?: number; replace?: boolean }
    const ramp = rampFixture({
      releaseId: id,
      steps: body.steps,
      step: 0,
      stepFrom: 0,
      dwellMinutes: body.dwellMinutes ?? 24 * 60,
      minSample: body.minSample ?? 50,
      reason: 'new',
      detail: null,
      checkedAt: null,
    })
    const response: PutRampResponse = {
      release: dashRelease({ id, rolloutPercent: body.steps[0] as number }),
      ramp,
      replaced: body.replace === true ? { releaseId: V13, label: 13 } : null,
      warnings: world.warnings,
    }
    return Response.json(response)
  }
  if (sent.method === 'DELETE') return Response.json({ ramp: rampFixture({ state: 'ended', endReason: 'cancelled' }) })
  if (sent.path.endsWith('/resume')) {
    return Response.json({ release: dashRelease({ id }), ramp: rampFixture({ step: 1, reason: 'new' }) })
  }
  return Response.json({
    release: dashRelease({ id, ramp: world.releaseRamp }),
    openAlert: null,
    bytecodeVersion: null,
  })
}

function fetcher(w: World): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const text = typeof init?.body === 'string' ? init.body : ''
    const sent: Sent = {
      method: init?.method ?? 'GET',
      host: url.origin,
      path: url.pathname + url.search,
      body: text === '' ? null : JSON.parse(text),
    }
    w.sent.push(sent)
    if (url.pathname === '/v1/health') return Response.json({ ok: true, version: 'x', schema: w.schema })
    if (url.pathname === '/v1/dash/binaries') return Response.json(frameworks)
    if (url.pathname === '/v1/admin/binaries') {
      return Response.json({ binaries: [{ frameworkId: FRAMEWORK_ID, firstSeen: '2026-12-01' }] })
    }
    if (url.pathname === '/v1/admin/releases') {
      if (sent.method === 'POST') {
        w.uploads++
        return Response.json({ release: { label: w.label } })
      }
      const release = (id: string, label: number) => ({ id, label })
      return Response.json({ releases: [release(V14, 14), release(V13, 13)] })
    }
    const replaced = w.route?.(sent)
    if (replaced) return replaced
    if (url.pathname === '/v1/admin/server-statements') {
      const statements =
        w.statementSeq === null ? [] : [{ appId: 'myapp', seq: w.statementSeq, keyId: 'k', uploadedAt: 'then' }]
      return Response.json({ statements })
    }
    if (url.pathname === '/v1/dash/ramps') return Response.json({ current: w.current, ramps: w.listed })
    if (url.pathname.startsWith('/v1/dash/releases/')) return defaultRoute(sent)
    return Response.json({ error: 'not_found', message: 'no such route' }, { status: 404 })
  }) as typeof fetch
}

async function run(argv: string[], w: World = world) {
  const made = makeContext(w.dir, env)
  made.ctx.fetch = fetcher(w)
  const errors: string[] = []
  const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')))
  try {
    const code = await runCli(argv, made.ctx, { ...realCliDeps, build: deps })
    return { code, out: made.lines.join('\n'), lines: made.lines, err: errors.join('\n') }
  } finally {
    spy.mockRestore()
  }
}

const ramps = (w: World = world) => w.sent.filter((s) => s.host === CONSOLE && s.path.includes('/ramp'))
const puts = (w: World = world) => ramps(w).filter((s) => s.method === 'PUT')
const route = (w: World = world) => w.sent.map((s) => `${s.method} ${s.path}`)

beforeEach(async () => {
  world = await makeWorld()
})

describe('torq publish --ramp', () => {
  test('creates the release at the first step, sets the ramp, and prints the caps and the forecast', async () => {
    world.warnings = [
      {
        step: 1,
        percent: 1,
        expectedLaunches: 40,
        minSample: 50,
        withinMinutes: 360,
        addsNoDevices: false,
        capTooLate: false,
      },
    ]
    const result = await run(['publish', '--platform', 'ios', '--ramp', '1,5,25,100', '--dwell', '2h'])
    expect(result.code).toBe(0)
    // The fake split makes no map, so publish says so; that line is not what this test is about.
    expect(result.lines.filter((l) => !l.startsWith('Building') && !l.includes('Source map:'))).toEqual([
      expect.stringMatching(/^Published ios release v14 \([0-9a-f-]{36}\) on channel production, rollout 1%$/),
      '  ramp 1% → 5% → 25% → 100%, at least 2h a step; the checks move it on while it is healthy',
      '  failure caps at the end of each dwell: 5, 8, 40 (from about 16,000 active devices on this build)',
      '  warning: step 1% may wait: about 40 launches expected within 6h, it needs 50',
    ])
    // The ramp request follows the upload, and carries only what was typed.
    const put = puts()[0] as Sent
    expect(put).toMatchObject({ method: 'PUT', body: { steps: [1, 5, 25, 100], dwellMinutes: 120 } })
    expect(put.path).toBe(`/v1/dash/releases/${put.path.split('/')[4]}/ramp`)
    const order = route()
    expect(order.indexOf('POST /v1/admin/releases')).toBeLessThan(order.findIndex((r) => r.startsWith('PUT ')))
  })

  test('sends --min-launches and --replace-ramp, and says which ramp the new one ended', async () => {
    world.current = [rampFixture({ releaseId: V13, step: 2 })]
    const result = await run([
      'publish',
      '--platform',
      'ios',
      '--ramp',
      '5,100',
      '--min-launches',
      '30',
      '--replace-ramp',
    ])
    expect(result.code).toBe(0)
    expect(puts()[0]?.body).toEqual({ steps: [5, 100], minSample: 30, replace: true })
    expect(result.out).toContain('  ended the ramp of v13')
    expect(result.out).toContain('rollout 5%')
  })

  test('warns about a step that expects too few launches for the cap to act, for every such step', async () => {
    world.warnings = [1, 10].map((percent, i) => ({
      step: i + 1,
      percent,
      expectedLaunches: i === 0 ? 1 : 7,
      minSample: 50,
      withinMinutes: 360,
      addsNoDevices: false,
      capTooLate: true,
    }))
    const result = await run(['publish', '--platform', 'android', '--ramp', '1,10,100', '--dwell', '2h'])
    expect(result.lines.filter((l) => l.startsWith('  warning'))).toEqual([
      '  warning: step 1% may wait: about 1 launch expected within 6h, it needs 50',
      '  warning: step 10% may wait: about 7 launches expected within 6h, it needs 50',
      "  warning: steps 1% and 10% expect fewer than 5 launches within their dwell, so the failure cap can't act before they may move on",
    ])
  })

  test('a running ramp for this framework id stops the publish before anything is uploaded', async () => {
    world.current = [rampFixture({ releaseId: V14, step: 2, steps: [5, 10, 25, 100] })]
    const result = await run(['publish', '--platform', 'ios', '--ramp', '5,100', '--dwell', '1h'])
    expect(result.code).toBe(1)
    expect(result.err).toBe(
      'torq: v14 is on a ramp for this framework id on ios/production (step 3 of 4, 25%). Add --replace-ramp to end it and start this one.',
    )
    expect(world.uploads).toBe(0)
    expect(ramps().filter((s) => s.method !== 'GET')).toEqual([])
    // The question names the bundle's framework id.
    const asked = world.sent.find((s) => s.path.startsWith('/v1/dash/ramps')) as Sent
    expect(new URL(`${CONSOLE}${asked.path}`).searchParams.get('frameworkId')).toBe(FRAMEWORK_ID)
  })

  test('a plain publish asks nothing about ramps', async () => {
    world.current = [rampFixture()]
    const result = await run(['publish', '--platform', 'ios'])
    expect(result.code).toBe(0)
    expect(world.sent.some((s) => s.path.includes('ramp'))).toBe(false)
  })

  test('a current ramp on another framework id does not stop the publish', async () => {
    world.current = [rampFixture({ frameworkId: 'b'.repeat(64) })]
    const result = await run(['publish', '--platform', 'ios', '--ramp', '5,100'])
    expect(result.code).toBe(0)
    expect(world.uploads).toBe(1)
    expect(ramps().map((s) => s.method)).toEqual(['GET', 'PUT'])
  })

  test('a server on schema 13 is refused before anything is built or uploaded', async () => {
    world.schema = 13
    const result = await run(['publish', '--platform', 'ios', '--ramp', '5,100'])
    expect(result.code).toBe(1)
    expect(result.err).toBe('torq: This server is too old for ramps. Run `torq deploy` to upgrade it, then try again.')
    expect(world.builds).toBe(0)
    expect(world.uploads).toBe(0)
    expect(world.sent.every((s) => s.path === '/v1/health')).toBe(true)
  })

  test('a ramp route that answers 404 is refused before anything is uploaded', async () => {
    world.route = (sent) =>
      sent.path.startsWith('/v1/dash/ramps')
        ? Response.json({ error: 'not_found', message: 'no such route' }, { status: 404 })
        : undefined
    const result = await run(['publish', '--platform', 'ios', '--ramp', '5,100'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('This server is too old for ramps.')
    expect(world.builds).toBe(1)
    expect(world.uploads).toBe(0)
  })

  test('without a console it stops before building', async () => {
    const bare = await makeWorld({ console: false })
    const result = await run(['publish', '--platform', 'ios', '--ramp', '5,100'], bare)
    expect(result.code).toBe(1)
    expect(result.err).toBe('torq: Ramps need the console. Run `torq deploy` first.')
    expect(bare.builds).toBe(0)
    expect(bare.uploads).toBe(0)
  })

  test('a ramp that could not be set after the publish prints the command that sets it, and exits 1', async () => {
    world.route = (sent) =>
      sent.method === 'PUT'
        ? Response.json({ error: 'conflict', message: 'the release changed; try again' }, { status: 409 })
        : undefined
    const result = await run(['publish', '--platform', 'ios', '--ramp', '1,5,25,100', '--dwell', '2h'])
    expect(result.code).toBe(1)
    expect(result.out).toMatch(/^Published ios release v14 \(/m)
    expect(result.err).toBe(
      'torq: Published ios release v14 at 1%, but its ramp was not set (the release changed; try again). Set it with: torq rollout v14 --platform ios --ramp 1,5,25,100 --dwell 2h',
    )
    expect(world.uploads).toBe(1)
  })

  test('the command printed for an unset ramp keeps --replace-ramp, which the server needs to replace a ramp', async () => {
    world.route = (sent) =>
      sent.method === 'PUT'
        ? Response.json({ error: 'conflict', message: 'the release changed; try again' }, { status: 409 })
        : undefined
    const result = await run(['publish', '--platform', 'ios', '--ramp', '5,100', '--replace-ramp'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('Set it with: torq rollout v14 --platform ios --ramp 5,100 --replace-ramp')
  })

  describe('--dry-run', () => {
    test('with a console, prints the plan and what a running ramp would mean, and writes nothing', async () => {
      world.current = [rampFixture({ releaseId: V14, step: 2 })]
      const result = await run(['publish', '--platform', 'ios', '--dry-run', '--ramp', '1,5,25,100', '--dwell', '2h'])
      expect(result.code).toBe(0)
      expect(result.lines).toContain('ramp: 1% → 5% → 25% → 100%, at least 2h a step')
      expect(result.lines).toContain('  caps and forecast: shown when the ramp starts')
      expect(result.lines).toContain(
        'ios: ramp: v14 is on a ramp for this framework id on ios/production (step 3 of 4, 25%); publishing would be refused without --replace-ramp',
      )
      expect(world.uploads).toBe(0)
      expect(world.sent.filter((s) => s.method !== 'GET')).toEqual([])
      // A dry run reads the schema only to print whether the server takes assets, and does not refuse on it.
      expect(result.lines.some((line) => line.includes('server: '))).toBe(true)
    })

    test('with --replace-ramp it says the ramp would end, and with none running it says so', async () => {
      world.current = [rampFixture({ releaseId: V14, step: 2 })]
      const replace = await run(['publish', '--platform', 'ios', '--dry-run', '--ramp', '5,100', '--replace-ramp'])
      expect(replace.out).toContain('--replace-ramp would end it')
      world.current = []
      const none = await run(['publish', '--platform', 'ios', '--dry-run', '--ramp', '5,100'])
      expect(none.out).toContain('ios: ramp: none is running for this framework id')
      expect(none.out).toContain('at least 24h a step')
    })

    test('without a console it prints the plan, says it did not check, and sends nothing to a console', async () => {
      const bare = await makeWorld({ console: false })
      const result = await run(['publish', '--platform', 'ios', '--dry-run', '--ramp', '1,5,25,100'], bare)
      expect(result.code).toBe(0)
      expect(result.lines).toContain('ramp: 1% → 5% → 25% → 100%, at least 24h a step')
      expect(result.lines).toContain('ramp: not checked (no console in torq.json)')
      expect(bare.sent.some((s) => s.host === CONSOLE)).toBe(false)
      expect(bare.uploads).toBe(0)
    })
  })
})

describe('torq rollout --ramp, --cancel-ramp, --resume-ramp and --status', () => {
  test('an edit sends only the flags given, so the others keep the ramp values', async () => {
    const result = await run(['rollout', 'v14', '--platform', 'ios', '--ramp', '10,100'])
    expect(result.code).toBe(0)
    expect(ramps()[0]).toMatchObject({
      method: 'PUT',
      path: `/v1/dash/releases/${V14}/ramp`,
      body: { steps: [10, 100] },
    })
    const withDwell = await run(['rollout', V14, '--ramp', '10,100', '--dwell', '6h', '--min-launches', '20'])
    expect(withDwell.code).toBe(0)
    expect(ramps().at(-1)?.body).toEqual({ steps: [10, 100], dwellMinutes: 360, minSample: 20 })
    expect(result.lines[0]).toBe(`Ramp set on ios v14 (${V14}): rollout 10%, live`)
    expect(result.lines[1]).toContain('ramp 10% → 100%')
  })

  test('--replace-ramp is sent as replace', async () => {
    await run(['rollout', V14, '--ramp', '10,100', '--replace-ramp'])
    expect(ramps().at(-1)?.body).toEqual({ steps: [10, 100], replace: true })
  })

  test("an edit of a held ramp is refused with the server's words", async () => {
    world.route = (sent) =>
      sent.method === 'PUT'
        ? Response.json({ error: 'conflict', message: 'Resume or cancel the held ramp first.' }, { status: 409 })
        : undefined
    const result = await run(['rollout', V14, '--ramp', '10,100'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('Resume or cancel the held ramp first.')
  })

  test('--cancel-ramp ends the ramp and says the release keeps its percent', async () => {
    const result = await run(['rollout', 'v14', '--platform', 'ios', '--cancel-ramp'])
    expect(result.code).toBe(0)
    expect(ramps().at(-1)).toMatchObject({ method: 'DELETE', path: `/v1/dash/releases/${V14}/ramp` })
    expect(result.out).toBe('v14: Ramp cancelled at 5%. The release keeps its percent and state.')
  })

  test('--resume-ramp unpauses, starts the step again and says so', async () => {
    const result = await run(['rollout', V14, '--resume-ramp'])
    expect(result.code).toBe(0)
    expect(ramps().at(-1)).toMatchObject({ method: 'POST', path: `/v1/dash/releases/${V14}/ramp/resume` })
    expect(result.out).toBe(`Ramp resumed on ios v14 (${V14}): rollout 5%, live, step 2 of 4. The step starts again.`)
  })

  test("--resume-ramp on a ramp that is not held shows the server's words", async () => {
    world.route = (sent) =>
      sent.path.endsWith('/resume')
        ? Response.json({ error: 'conflict', message: 'The ramp is not held.' }, { status: 409 })
        : undefined
    const result = await run(['rollout', V14, '--resume-ramp'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('The ramp is not held.')
  })

  test('--status prints the ramp', async () => {
    const result = await run(['rollout', 'v14', '--platform', 'ios', '--status'])
    expect(result.code).toBe(0)
    expect(result.out).toBe(
      [
        'ios v14 (01JG8Q2M…): rollout 5%, live, ramp step 2 of 4',
        '  steps      1% → [5%] → 25% → 100%',
        '  dwell      2h, 1h 20m so far (14:30 UTC at the earliest)',
        '  this step  34 launches, 0 failed: rate 0.0% (0.0 to 10.2%), threshold 5%',
        "  failures   0, cap now 6 (8 at the dwell's end)",
        '  compared   v13: too few launches on this step to compare',
        '  waiting    for launches: 34 of 50 on this step',
        '  checked    14:15 UTC',
      ].join('\n'),
    )
  })

  test('--status for a held ramp, a finished one and a release with none', async () => {
    world.releaseRamp = rampFixture({
      state: 'held',
      reason: 'failure_rate',
      detail: detailFixture({ n: 50, applied: 44, failed: 6, rate: 0.12, lower: 0.056, upper: 0.24 }),
    })
    const held = await run(['rollout', V14, '--status'])
    expect(held.lines[0]).toBe('ios v14 (01JG8Q2M…): rollout 5%, live, ramp held, step 2 of 4')
    expect(held.out).toContain(
      '  held       Held at 5%: the failure rate on this step is at least 5.6%, above 5%. The release is paused.',
    )
    expect(held.out).toContain('  this step  50 launches, 6 failed: rate 12.0% (5.6 to 24.0%), threshold 5%')

    world.releaseRamp = rampFixture({ state: 'done', step: 3, endReason: 'done', reason: null })
    const done = await run(['rollout', V14, '--status'])
    expect(done.lines[0]).toContain('ramp finished')
    expect(done.out).toContain('  ended      Finished at 100%.')
    expect(done.out).toContain('1% → 5% → 25% → 100%')

    world.releaseRamp = null
    const none = await run(['rollout', V14, '--status'])
    expect(none.out).toBe('ios v14 (01JG8Q2M…): rollout 5%, live, no ramp')
  })

  test("--status --json prints the release and the API's ramp, and exits 0 for a held ramp", async () => {
    world.releaseRamp = rampFixture({ state: 'held', reason: 'failure_cap' })
    const result = await run(['rollout', V14, '--status', '--json'])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.out)).toEqual({
      release: {
        id: V14,
        label: 14,
        platform: 'ios',
        channel: 'production',
        rolloutPercent: 5,
        state: 'live',
      },
      ramp: JSON.parse(JSON.stringify(world.releaseRamp)),
    })
    world.releaseRamp = null
    expect(JSON.parse((await run(['rollout', V14, '--status', '--json'])).out).ramp).toBeNull()
  })

  test('a server on schema 13, a ramp route that answers 404, and no console are refused before the request', async () => {
    world.schema = 13
    const old = await run(['rollout', V14, '--ramp', '10,100'])
    expect(old.err).toContain('This server is too old for ramps.')
    expect(ramps()).toEqual([])

    world.schema = 14
    world.route = () => Response.json({ error: 'not_found', message: 'no such route' }, { status: 404 })
    const missing = await run(['rollout', V14, '--status'])
    expect(missing.err).toContain('This server is too old for ramps.')

    const bare = await makeWorld({ console: false })
    const none = await run(['rollout', V14, '--cancel-ramp'], bare)
    expect(none.err).toBe('torq: Ramps need the console. Run `torq deploy` first.')
    expect(bare.sent).toEqual([])
  })

  test("a missing release is the release's 404, not an old server", async () => {
    world.route = () => Response.json({ error: 'not_found', message: 'no such release' }, { status: 404 })
    const result = await run(['rollout', V14, '--status'])
    expect(result.err).toContain('no such release')
    expect(result.err).not.toContain('too old')
  })

  test('no ramp action sends a token anywhere but in the header', async () => {
    const result = await run(['rollout', V14, '--status'])
    expect(result.out + result.err).not.toContain('secret')
  })
})

describe('torq rollout, with a statement older than torq.json', () => {
  const behind = /The server's statement for myapp \(seq 5\) is older than the one this checkout last signed \(seq 9\)/
  const statementRequests = (w: World) => w.sent.filter((s) => s.path === '/v1/admin/server-statements')

  test('a ramp action warns once on stderr and still writes', async () => {
    const w = await makeWorld({ minStatementSeq: 9 })
    w.statementSeq = 5
    const result = await run(['rollout', V14, '--ramp', '10,100'], w)
    expect(result.code).toBe(0)
    expect(result.err).toMatch(behind)
    expect(result.err).toContain('Run `torq keys certify`')
    expect(result.out).not.toContain('older than')
    expect(puts(w)).toHaveLength(1)
    expect(statementRequests(w)).toHaveLength(1)
  })

  test('--cancel-ramp and --resume-ramp warn and still write', async () => {
    const w = await makeWorld({ minStatementSeq: 9 })
    w.statementSeq = 5
    for (const flag of ['--cancel-ramp', '--resume-ramp']) {
      const result = await run(['rollout', V14, flag], w)
      expect(result.code).toBe(0)
      expect(result.err).toMatch(behind)
    }
    expect(ramps(w).map((s) => s.method)).toEqual(['DELETE', 'POST'])
  })

  test('--status makes no statements request and prints no warning', async () => {
    const w = await makeWorld({ minStatementSeq: 9 })
    w.statementSeq = 5
    const result = await run(['rollout', V14, '--status'], w)
    expect(result.code).toBe(0)
    expect(result.err).toBe('')
    expect(statementRequests(w)).toEqual([])
  })

  test('an equal or higher seq prints nothing', async () => {
    for (const seq of [9, 10]) {
      const w = await makeWorld({ minStatementSeq: 9 })
      w.statementSeq = seq
      const result = await run(['rollout', V14, '--ramp', '10,100'], w)
      expect(result.err).toBe('')
      expect(puts(w)).toHaveLength(1)
    }
  })

  test('no row for the app prints nothing', async () => {
    const w = await makeWorld({ minStatementSeq: 9 })
    const result = await run(['rollout', V14, '--ramp', '10,100'], w)
    expect(result.err).toBe('')
    expect(puts(w)).toHaveLength(1)
  })

  test('without minStatementSeq or signed answers the check makes no request', async () => {
    const plain = await makeWorld()
    plain.statementSeq = 5
    expect((await run(['rollout', V14, '--ramp', '10,100'], plain)).err).toBe('')
    expect(statementRequests(plain)).toEqual([])

    const noMin = await makeWorld({ minStatementSeq: 9 })
    noMin.statementSeq = 5
    await Bun.write(
      join(noMin.dir, 'torq.json'),
      JSON.stringify({
        appId: 'myapp',
        channel: 'production',
        server: SERVER,
        console: CONSOLE,
        workerName: 'torq',
        signedAnswers: true,
      }),
    )
    expect((await run(['rollout', V14, '--ramp', '10,100'], noMin)).err).toBe('')
    expect(statementRequests(noMin)).toEqual([])

    const unsigned = await makeWorld({ minStatementSeq: 9 })
    unsigned.statementSeq = 5
    await Bun.write(
      join(unsigned.dir, 'torq.json'),
      JSON.stringify({
        appId: 'myapp',
        channel: 'production',
        server: SERVER,
        console: CONSOLE,
        workerName: 'torq',
        signedAnswers: false,
        minStatementSeq: 9,
      }),
    )
    expect((await run(['rollout', V14, '--ramp', '10,100'], unsigned)).err).toBe('')
    expect(statementRequests(unsigned)).toEqual([])
  })

  test('a failing statements request is silent and the write goes on', async () => {
    const w = await makeWorld({ minStatementSeq: 9 })
    w.route = (sent) =>
      sent.path === '/v1/admin/server-statements'
        ? Response.json({ error: 'x', message: 'x' }, { status: 500 })
        : undefined
    const result = await run(['rollout', V14, '--ramp', '10,100'], w)
    expect(result.code).toBe(0)
    expect(result.err).toBe('')
  })
})
