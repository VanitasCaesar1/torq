import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { commandHelp, parseCommand, type ParsedCommand } from '../src/args'
import { runInsights } from '../src/commands/insights'
import { runReleases } from '../src/commands/releases'
import { runRollback } from '../src/commands/rollback'
import { runRollout } from '../src/commands/rollout'
import { makeApp, makeContext } from './helpers'
import { rampFixture } from './ramp-fixtures'

interface Call {
  method: string
  path: string
  body: unknown
}
const calls: Call[] = []
let server: ReturnType<typeof Bun.serve>
let root: string
/** An app whose torq.json also names a console, which is the same fake server. */
let consoleRoot: string
/** An app with signed answers whose torq.json last signed statement 9. */
let signedRoot: string
/** The `seq` of the stored statement for myapp that `GET /v1/admin/server-statements` answers, or null for none. */
let statementSeq: number | null = null
/** What `GET /v1/dash/ramps` answers. */
let rampsAnswer: () => Response = () => Response.json({ current: [], ramps: [] })

interface ReleaseFixture {
  paused?: boolean
  critical?: boolean
  /** Replaces the manifest text, for a manifest the strict parser would refuse. */
  manifest?: string
}

const release = (id: string, enabled: boolean, seq: number, options: ReleaseFixture | boolean = false) => {
  const {
    paused = false,
    critical = false,
    manifest,
  }: ReleaseFixture = typeof options === 'boolean' ? { paused: options } : options
  return {
    seq,
    id,
    label: seq,
    appId: 'myapp',
    platform: 'ios',
    channel: 'production',
    frameworkId: 'f',
    manifest: manifest ?? (critical ? '{"critical":true}' : '{}'),
    signature: 's',
    bundleSha256: 'h',
    bundleSize: 1,
    rolloutPercent: 100,
    enabled,
    paused,
    message: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: null,
  }
}

/** What `GET /v1/admin/releases` answers; a test replaces it and puts it back. */
let listed = [release('r3', false, 3, true), release('r2', true, 2), release('r1', true, 1, true)]
const defaultListed = listed

/** What a 0.3 server answers: the same releases with no `label`. */
const unlabelled = (list: ReturnType<typeof release>[]) => list.map(({ label: _label, ...rest }) => rest)

/** What `GET /v1/admin/insights` answers. The default has no labels, like a 0.3 server's. */
const defaultRows = [
  { releaseId: 'r2', day: '2026-12-01', event: 'downloaded', reason: '', count: 5 },
  { releaseId: 'r2', day: '2026-12-01', event: 'failed', reason: 'load_error', count: 2 },
  { releaseId: 'embedded:myapp:ios:production', day: '2026-12-01', event: 'active', reason: '', count: 9 },
]
let insightRows: object[] = defaultRows

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const text = await request.text()
      calls.push({ method: request.method, path: url.pathname + url.search, body: text ? JSON.parse(text) : null })
      if (request.headers.get('authorization') !== 'Bearer secret')
        return Response.json({ error: 'unauthorized', message: 'no' }, { status: 401 })
      if (request.method === 'GET' && url.pathname === '/v1/admin/releases') {
        return Response.json({ releases: listed })
      }
      if (request.method === 'PATCH') return Response.json({ release: release('r2', false, 2) })
      if (url.pathname === '/v1/admin/rollback') return Response.json({ disabled: 2, enabledId: null })
      if (url.pathname === '/v1/admin/insights') {
        return Response.json({ rows: insightRows })
      }
      if (url.pathname === '/v1/dash/ramps') return rampsAnswer()
      if (url.pathname === '/v1/admin/server-statements') {
        const statements =
          statementSeq === null ? [] : [{ appId: 'myapp', seq: statementSeq, keyId: 'k', uploadedAt: 'then' }]
        return Response.json({ statements })
      }
      return Response.json({ error: 'not_found', message: 'x' }, { status: 404 })
    },
  })
  consoleRoot = await makeApp()
  await Bun.write(
    join(consoleRoot, 'torq.json'),
    JSON.stringify({
      appId: 'myapp',
      channel: 'production',
      server: `http://localhost:${server.port}`,
      console: `http://localhost:${server.port}`,
      workerName: 'torq',
    }),
  )
  signedRoot = await makeApp()
  await Bun.write(
    join(signedRoot, 'torq.json'),
    JSON.stringify({
      appId: 'myapp',
      channel: 'production',
      server: `http://localhost:${server.port}`,
      workerName: 'torq',
      signedAnswers: true,
      minStatementSeq: 9,
    }),
  )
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

const parse = (argv: string[]): ParsedCommand => parseCommand(argv) as ParsedCommand
const env = { TORQ_ADMIN_TOKEN: 'secret' }

describe('rollback', () => {
  test('no flag disables the newest enabled release with PATCH', async () => {
    calls.length = 0
    const { ctx, lines } = makeContext(root, env)
    await runRollback(ctx, parse(['rollback', '--platform', 'ios']))
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/admin/releases?appId=myapp&platform=ios&channel=production&limit=100&enabled=1',
      'PATCH /v1/admin/releases/r2',
    ])
    expect(calls[1]?.body).toEqual({ enabled: false })
    expect(lines.join('\n')).toContain('r2')
  })

  test('--to calls the admin rollback with `to`', async () => {
    calls.length = 0
    const { ctx } = makeContext(root, env)
    await runRollback(ctx, parse(['rollback', '--platform', 'android', '--channel', 'beta', '--to', 'r1']))
    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/v1/admin/rollback',
        body: { appId: 'myapp', platform: 'android', channel: 'beta', to: 'r1' },
      },
    ])
  })

  test('--to v1 looks the label up and sends the release id', async () => {
    calls.length = 0
    const { ctx, lines } = makeContext(root, env)
    await runRollback(ctx, parse(['rollback', '--platform', 'ios', '--to', 'v1']))
    expect(calls).toEqual([
      { method: 'GET', path: '/v1/admin/releases?appId=myapp&platform=ios&channel=production&limit=100', body: null },
      {
        method: 'POST',
        path: '/v1/admin/rollback',
        body: { appId: 'myapp', platform: 'ios', channel: 'production', to: 'r1' },
      },
    ])
    expect(lines.join('\n')).toContain('v1')
  })

  test('--to with a label that no release has, or on a server without labels, rolls nothing back', async () => {
    const { ctx } = makeContext(root, env)
    calls.length = 0
    await expect(runRollback(ctx, parse(['rollback', '--platform', 'ios', '--to', 'v9']))).rejects.toThrow(
      'no release v9 on ios/production',
    )
    listed = unlabelled(defaultListed) as typeof listed
    try {
      await expect(runRollback(ctx, parse(['rollback', '--platform', 'ios', '--to', 'v1']))).rejects.toThrow(
        'this server is too old for labels; run `torq deploy`',
      )
    } finally {
      listed = defaultListed
    }
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
  })

  test('--embedded calls the admin rollback without `to`', async () => {
    calls.length = 0
    const { ctx } = makeContext(root, env)
    await runRollback(ctx, parse(['rollback', '--platform', 'ios', '--embedded']))
    expect(calls).toEqual([
      { method: 'POST', path: '/v1/admin/rollback', body: { appId: 'myapp', platform: 'ios', channel: 'production' } },
    ])
  })

  test('needs a platform and rejects --to with --embedded', async () => {
    const { ctx } = makeContext(root, env)
    await expect(runRollback(ctx, parse(['rollback']))).rejects.toThrow(/--platform/)
    await expect(runRollback(ctx, parse(['rollback', '--platform', 'ios', '--to', 'x', '--embedded']))).rejects.toThrow(
      /not both/,
    )
  })
})

describe('rollout', () => {
  test('percent, pause, unpause, stop and resume', async () => {
    const { ctx } = makeContext(root, env)
    calls.length = 0
    await runRollout(ctx, parse(['rollout', 'r2', '--percent', '50']))
    await runRollout(ctx, parse(['rollout', 'r2', '--pause']))
    await runRollout(ctx, parse(['rollout', 'r2', '--unpause']))
    await runRollout(ctx, parse(['rollout', 'r2', '--stop']))
    await runRollout(ctx, parse(['rollout', 'r2', '--resume']))
    expect(calls.map((c) => c.body)).toEqual([
      { rolloutPercent: 50 },
      { paused: true },
      { paused: false },
      { enabled: false },
      { enabled: true },
    ])
    await expect(runRollout(ctx, parse(['rollout', 'r2']))).rejects.toThrow(/exactly one/)
    await expect(runRollout(ctx, parse(['rollout', 'r2', '--pause', '--stop']))).rejects.toThrow(/exactly one/)
    await expect(runRollout(ctx, parse(['rollout', 'r2', '--pause', '--unpause']))).rejects.toThrow(/exactly one/)
  })

  test('a label with --platform is looked up in that platform and channel', async () => {
    const { ctx } = makeContext(root, env)
    calls.length = 0
    await runRollout(ctx, parse(['rollout', 'v2', '--platform', 'ios', '--pause']))
    await runRollout(ctx, parse(['rollout', 'v3', '--platform', 'android', '--channel', 'beta', '--percent', '20']))
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/admin/releases?appId=myapp&platform=ios&channel=production&limit=100',
      'PATCH /v1/admin/releases/r2',
      'GET /v1/admin/releases?appId=myapp&platform=android&channel=beta&limit=100',
      'PATCH /v1/admin/releases/r3',
    ])
    expect(calls[3]?.body).toEqual({ rolloutPercent: 20 })
  })

  test('a label with no platform, or with `all`, is a usage error that names the flag, and sends nothing', async () => {
    const { ctx } = makeContext(root, env)
    calls.length = 0
    await expect(runRollout(ctx, parse(['rollout', 'v2', '--pause']))).rejects.toThrow(/--platform/)
    await expect(runRollout(ctx, parse(['rollout', 'v2', '--platform', 'all', '--pause']))).rejects.toThrow(
      /--platform/,
    )
    expect(calls).toEqual([])
  })

  test('an id needs no platform and is not looked up', async () => {
    const { ctx } = makeContext(root, env)
    calls.length = 0
    await runRollout(ctx, parse(['rollout', 'r2', '--platform', 'ios', '--pause']))
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['PATCH /v1/admin/releases/r2'])
  })

  test('prints the state the server answered with', async () => {
    const { ctx, lines } = makeContext(root, env)
    await runRollout(ctx, parse(['rollout', 'r2', '--stop']))
    expect(lines).toEqual(['Release r2: rollout 100%, stopped.'])
  })

  test('help names pause, unpause and what --resume does', () => {
    const help = commandHelp('rollout')
    expect(help).toContain('--pause')
    expect(help).toContain('--unpause')
    expect(help).toMatch(/--resume\s+re-enable a stopped release/)
  })
})

describe('releases and insights', () => {
  test('releases prints a table', async () => {
    const { ctx, lines } = makeContext(root, env)
    await runReleases(ctx, parse(['releases', '--platform', 'ios', '--limit', '5']))
    expect(lines[0]).toMatch(/^label\s+id\s+platform\s+created\s+rollout\s+state\s+message/)
    const state = (id: string) =>
      lines[0]
        ?.split('\n')
        .find((line) => line.split(/\s+/)[1] === id)
        ?.match(/\b(live|paused|stopped)\b/)?.[1]
    expect(state('r3')).toBe('stopped') // stopped wins over a kept `paused`
    expect(state('r2')).toBe('live')
    expect(state('r1')).toBe('paused')
    expect(lines[0]?.split('\n').map((line) => line.split(/\s+/).slice(0, 2).join(' '))).toEqual([
      'label id',
      'v3 r3',
      'v2 r2',
      'v1 r1',
    ])
  })

  describe('ramps in the state column', () => {
    const consoleCalls = () => calls.filter((c) => c.path.startsWith('/v1/dash/'))
    const stateOf = (table: string | undefined, id: string) =>
      table
        ?.split('\n')
        .find((line) => line.split(/\s+/)[1] === id)
        ?.split(/\s{2,}/)[5]

    test('shows the step, a hold, and a finished ramp, from one read per platform', async () => {
      rampsAnswer = () =>
        Response.json({
          current: [],
          ramps: [
            rampFixture({ releaseId: 'r2', step: 1, steps: [1, 5, 25, 100] }),
            rampFixture({ releaseId: 'r1', state: 'held' }),
            rampFixture({ releaseId: 'r3', state: 'done', step: 3 }),
          ],
        })
      try {
        calls.length = 0
        const { ctx, lines } = makeContext(consoleRoot, env)
        await runReleases(ctx, parse(['releases', '--platform', 'ios']))
        expect(consoleCalls().map((c) => c.path)).toEqual([
          '/v1/dash/ramps?appId=myapp&platform=ios&channel=production&releases=r3%2Cr2%2Cr1',
        ])
        expect(stateOf(lines[0], 'r2')).toBe('live, ramp 2/4')
        expect(stateOf(lines[0], 'r1')).toBe('paused, ramp held')
        expect(stateOf(lines[0], 'r3')).toBe('stopped, ramp done')
        expect(lines).toHaveLength(1)
      } finally {
        rampsAnswer = () => Response.json({ current: [], ramps: [] })
      }
    })

    test('an ended ramp adds nothing, and a critical release keeps its mark before the ramp', async () => {
      listed = [release('r2', true, 2, { critical: true })]
      rampsAnswer = () =>
        Response.json({
          current: [],
          ramps: [rampFixture({ releaseId: 'r2', state: 'ended', endReason: 'cancelled' })],
        })
      try {
        const { ctx, lines } = makeContext(consoleRoot, env)
        await runReleases(ctx, parse(['releases', '--platform', 'ios']))
        expect(stateOf(lines[0], 'r2')).toBe('live, critical')
        rampsAnswer = () => Response.json({ current: [], ramps: [rampFixture({ releaseId: 'r2' })] })
        const again = makeContext(consoleRoot, env)
        await runReleases(again.ctx, parse(['releases', '--platform', 'ios']))
        expect(stateOf(again.lines[0], 'r2')).toBe('live, critical, ramp 2/4')
      } finally {
        listed = defaultListed
        rampsAnswer = () => Response.json({ current: [], ramps: [] })
      }
    })

    test('a console that cannot be read leaves the column as it was and says so in one line', async () => {
      rampsAnswer = () => Response.json({ error: 'internal', message: 'boom' }, { status: 500 })
      try {
        const { ctx, lines } = makeContext(consoleRoot, env)
        await runReleases(ctx, parse(['releases', '--platform', 'ios']))
        expect(stateOf(lines[0], 'r2')).toBe('live')
        expect(lines[1]).toBe('ramps: not shown (console unreachable)')
        expect(lines).toHaveLength(2)
      } finally {
        rampsAnswer = () => Response.json({ current: [], ramps: [] })
      }
    })

    test('a console older than ramps says so and points to `torq deploy`, not to an outage', async () => {
      rampsAnswer = () => Response.json({ error: 'not_found', message: 'no such route' }, { status: 404 })
      try {
        const { ctx, lines } = makeContext(consoleRoot, env)
        await runReleases(ctx, parse(['releases', '--platform', 'ios']))
        expect(stateOf(lines[0], 'r2')).toBe('live')
        expect(lines[1]).toBe('ramps: not shown (this server is too old for ramps; run `torq deploy`)')
        expect(lines).toHaveLength(2)
      } finally {
        rampsAnswer = () => Response.json({ current: [], ramps: [] })
      }
    })

    test('a console that refuses the token says so, not that it is unreachable', async () => {
      rampsAnswer = () => Response.json({ error: 'unauthorized', message: 'bad token' }, { status: 401 })
      try {
        const { ctx, lines } = makeContext(consoleRoot, env)
        await runReleases(ctx, parse(['releases', '--platform', 'ios']))
        expect(lines[1]).toBe('ramps: not shown (the console refused this token: 401)')
        expect(lines).toHaveLength(2)
      } finally {
        rampsAnswer = () => Response.json({ current: [], ramps: [] })
      }
    })

    test('another answer below 500 gives its status, not an outage', async () => {
      rampsAnswer = () => Response.json({ error: 'bad_request', message: 'no' }, { status: 400 })
      try {
        const { ctx, lines } = makeContext(consoleRoot, env)
        await runReleases(ctx, parse(['releases', '--platform', 'ios']))
        expect(lines[1]).toBe('ramps: not shown (the console answered 400)')
      } finally {
        rampsAnswer = () => Response.json({ current: [], ramps: [] })
      }
    })

    test('without a console in torq.json it prints no line and calls no console', async () => {
      calls.length = 0
      const { ctx, lines } = makeContext(root, env)
      await runReleases(ctx, parse(['releases', '--platform', 'ios']))
      expect(consoleCalls()).toEqual([])
      expect(lines).toHaveLength(1)
      expect(lines[0]).not.toContain('ramp')
    })

    test('a platform with no releases asks nothing', async () => {
      listed = []
      try {
        calls.length = 0
        const { ctx, lines } = makeContext(consoleRoot, env)
        await runReleases(ctx, parse(['releases', '--platform', 'ios']))
        expect(lines).toEqual(['No releases on channel production.'])
        expect(consoleCalls()).toEqual([])
      } finally {
        listed = defaultListed
      }
    })
  })

  test('rollout: --percent, --pause and the other existing actions make no console call, even with a console', async () => {
    const { ctx } = makeContext(consoleRoot, env)
    calls.length = 0
    await runRollout(ctx, parse(['rollout', 'r2', '--percent', '50']))
    await runRollout(ctx, parse(['rollout', 'r2', '--pause']))
    await runRollout(ctx, parse(['rollout', 'r2', '--unpause']))
    await runRollout(ctx, parse(['rollout', 'r2', '--stop']))
    await runRollout(ctx, parse(['rollout', 'r2', '--resume']))
    expect(calls.every((c) => c.path.startsWith('/v1/admin/'))).toBe(true)
    expect(calls).toHaveLength(5)
  })

  test('rollout --help lists the ramp actions', () => {
    const help = commandHelp('rollout')
    expect(help).toMatch(/--ramp <p1,p2,…>\s+start a ramp/)
    expect(help).toMatch(/--cancel-ramp\s+end the ramp/)
    expect(help).toMatch(/--resume-ramp\s+a held ramp/)
    expect(help).toMatch(/--status\s+show the ramp/)
  })

  test('releases leaves the label empty for a server that sends none', async () => {
    listed = unlabelled(defaultListed) as typeof listed
    try {
      const { ctx, lines } = makeContext(root, env)
      await runReleases(ctx, parse(['releases', '--platform', 'ios']))
      expect(lines[0]?.split('\n').map((line) => line.trim().split(/\s+/)[0])).toEqual(['label', 'r3', 'r2', 'r1'])
    } finally {
      listed = defaultListed
    }
  })

  describe('critical releases', () => {
    const stateOf = (text: string | undefined, id: string) =>
      text
        ?.split('\n')
        .find((line) => line.split(/\s+/)[1] === id)
        ?.match(/\b(live|paused|stopped)\b(, critical)?/)?.[0]

    const cases: [string, ReleaseFixture & { enabled: boolean }, string][] = [
      ['live', { enabled: true }, 'live'],
      ['paused', { enabled: true, paused: true }, 'paused'],
      ['stopped', { enabled: false, paused: true }, 'stopped'],
    ]
    for (const [state, fixture, shown] of cases) {
      for (const critical of [false, true]) {
        test(`a ${state} release ${critical ? 'shows' : 'does not show'} critical`, async () => {
          listed = [release('r9', fixture.enabled, 9, { paused: fixture.paused, critical })]
          try {
            const { ctx, lines } = makeContext(root, env)
            await runReleases(ctx, parse(['releases', '--platform', 'ios']))
            expect(stateOf(lines[0], 'r9')).toBe(critical ? `${shown}, critical` : shown)
          } finally {
            listed = defaultListed
          }
        })
      }
    }

    test('an unreadable or non-true critical gets no suffix', async () => {
      listed = [
        release('r7', true, 7, { manifest: 'not json' }),
        release('r8', true, 8, { manifest: '{"critical":"true"}' }),
        release('r9', true, 9, { manifest: 'null' }),
      ]
      try {
        const { ctx, lines } = makeContext(root, env)
        await runReleases(ctx, parse(['releases', '--platform', 'ios']))
        for (const id of ['r7', 'r8', 'r9']) expect(stateOf(lines[0], id)).toBe('live')
      } finally {
        listed = defaultListed
      }
    })
  })

  test('insights prints one table per release with a failure summary', async () => {
    const { ctx, lines } = makeContext(root, env)
    await runInsights(ctx, parse(['insights', '--platform', 'ios', '--days', '7']))
    const text = lines.join('\n')
    expect(text).toContain('downloaded')
    expect(text).toMatch(/2026-12-01\s+5\s+0\s+0\s+2\s+0\s+load_error:2/)
    expect(text).toContain('embedded:myapp:ios:production')
    expect(calls.at(-1)?.path).toContain('days=7')
  })

  describe('insights with labels', () => {
    const labelled = [
      { releaseId: 'r2', day: '2026-12-01', event: 'downloaded', reason: '', count: 5, label: 2 },
      { releaseId: 'r2', day: '2026-12-01', event: 'failed', reason: 'load_error', count: 2, label: 2 },
      {
        releaseId: 'embedded:myapp:ios:production',
        day: '2026-12-01',
        event: 'active',
        reason: '',
        count: 9,
        label: null,
      },
    ]
    const withLabels = async (run: () => Promise<void>) => {
      insightRows = labelled
      try {
        await run()
      } finally {
        insightRows = defaultRows
      }
    }

    test('heads a block with the platform, the label and the id; the embedded bundle keeps its id', async () => {
      await withLabels(async () => {
        const { ctx, lines } = makeContext(root, env)
        await runInsights(ctx, parse(['insights', '--platform', 'ios']))
        const heads = lines
          .join('\n')
          .split('\n\n')
          .map((block) => block.split('\n')[0])
        expect(heads).toEqual(['ios v2 r2', 'embedded:myapp:ios:production'])
      })
    })

    test('an empty --release is refused, so a gate never passes for want of an id', async () => {
      await withLabels(async () => {
        const { ctx } = makeContext(root, env)
        await expect(runInsights(ctx, parse(['insights', '--platform', 'ios', '--release', '']))).rejects.toThrow(
          '--release needs',
        )
      })
    })

    test('--release v2 is read from the rows already loaded, without asking for the releases list', async () => {
      await withLabels(async () => {
        calls.length = 0
        const { ctx, lines } = makeContext(root, env)
        await runInsights(ctx, parse(['insights', '--platform', 'ios', '--release', 'v2']))
        expect(lines.join('\n').split('\n')[0]).toBe('ios v2 r2')
        expect(calls.map((c) => c.path.split('?')[0])).toEqual(['/v1/admin/insights'])
      })
    })

    test('--release v1 has no events, so the releases list names it, and the gate result carries the label', async () => {
      await withLabels(async () => {
        calls.length = 0
        const { ctx, lines } = makeContext(root, env)
        await runInsights(
          ctx,
          parse(['insights', '--platform', 'ios', '--release', 'v1', '--fail-if', 'failed>1', '--json']),
        )
        const out = JSON.parse(lines.join('\n'))
        expect(out.gate.releases).toEqual([
          { platform: 'ios', releaseId: 'r1', label: 1, launches: 0, status: 'too_few_launches', tripped: [] },
        ])
        expect(calls.map((c) => c.path.split('?')[0])).toEqual(['/v1/admin/insights', '/v1/admin/releases'])
      })
    })

    test('--release v9 is refused when no release has it, and a label needs one platform', async () => {
      await withLabels(async () => {
        const { ctx } = makeContext(root, env)
        await expect(runInsights(ctx, parse(['insights', '--platform', 'ios', '--release', 'v9']))).rejects.toThrow(
          'no release v9 on ios/production',
        )
        await expect(runInsights(ctx, parse(['insights', '--release', 'v2']))).rejects.toThrow(/--platform/)
      })
    })

    test('--release v2 on a server without labels says the server is too old', async () => {
      listed = unlabelled(defaultListed) as typeof listed
      try {
        const { ctx } = makeContext(root, env)
        await expect(runInsights(ctx, parse(['insights', '--platform', 'ios', '--release', 'v2']))).rejects.toThrow(
          'this server is too old for labels; run `torq deploy`',
        )
      } finally {
        listed = defaultListed
      }
    })
  })

  test('insights --json carries the derived fields', async () => {
    const { ctx, lines } = makeContext(root, env)
    await runInsights(ctx, parse(['insights', '--platform', 'ios', '--json']), new Date('2026-12-02T10:00:00Z'))
    const out = JSON.parse(lines.join('\n'))
    const r2 = out.platforms[0].releases.find((r: { releaseId: string }) => r.releaseId === 'r2')
    expect(r2).toMatchObject({ downloaded: 5, failed: 2, failureRate: 1, notYetRun: 5, adoptionPercent: 0 })
    expect(out.platforms[0].rows).toHaveLength(3)
  })

  test('a wrong token is reported', async () => {
    const { ctx } = makeContext(root, { TORQ_ADMIN_TOKEN: 'nope' })
    await expect(runReleases(ctx, parse(['releases', '--platform', 'ios']))).rejects.toThrow(/401.*unauthorized/)
  })
})

describe('rollout and rollback, with a statement older than torq.json', () => {
  const warning =
    "The server's statement for myapp (seq 5) is older than the one this checkout last signed (seq 9). Devices that saw the newer one refuse every answer. Run `torq keys certify`"
  const statementCalls = () => calls.filter((c) => c.path === '/v1/admin/server-statements')

  /** A context whose standard error lines are kept. */
  const withErrors = (dir: string) => {
    const made = makeContext(dir, env)
    const errors: string[] = []
    return { ...made, errors, ctx: { ...made.ctx, err: (line: string) => errors.push(line) } }
  }

  test('a percent change and --stop warn on stderr and still write', async () => {
    statementSeq = 5
    try {
      for (const [flag, body] of [
        [['--percent', '50'], { rolloutPercent: 50 }],
        [['--stop'], { enabled: false }],
      ] as const) {
        calls.length = 0
        const { ctx, errors, lines } = withErrors(signedRoot)
        await runRollout(ctx, parse(['rollout', 'r2', ...flag]))
        expect(errors).toEqual([warning])
        expect(lines.join('\n')).not.toContain('older than')
        expect(calls.filter((c) => c.method === 'PATCH').map((c) => c.body)).toEqual([body])
        expect(statementCalls()).toHaveLength(1)
      }
    } finally {
      statementSeq = null
    }
  })

  test('rollback and rollback --embedded warn on stderr and still write', async () => {
    statementSeq = 5
    try {
      calls.length = 0
      const plain = withErrors(signedRoot)
      await runRollback(plain.ctx, parse(['rollback', '--platform', 'ios']))
      expect(plain.errors).toEqual([warning])
      expect(calls.some((c) => c.method === 'PATCH')).toBe(true)

      calls.length = 0
      const embedded = withErrors(signedRoot)
      await runRollback(embedded.ctx, parse(['rollback', '--platform', 'ios', '--embedded']))
      expect(embedded.errors).toEqual([warning])
      expect(calls.some((c) => c.path === '/v1/admin/rollback')).toBe(true)
    } finally {
      statementSeq = null
    }
  })

  test('an equal or higher seq prints nothing', async () => {
    try {
      for (const seq of [9, 12]) {
        statementSeq = seq
        const { ctx, errors } = withErrors(signedRoot)
        await runRollout(ctx, parse(['rollout', 'r2', '--stop']))
        expect(errors).toEqual([])
      }
    } finally {
      statementSeq = null
    }
  })

  test('an app without signed answers makes no statements request', async () => {
    statementSeq = 5
    try {
      calls.length = 0
      const { ctx, errors } = withErrors(root)
      await runRollout(ctx, parse(['rollout', 'r2', '--stop']))
      await runRollback(ctx, parse(['rollback', '--platform', 'ios', '--embedded']))
      expect(errors).toEqual([])
      expect(statementCalls()).toEqual([])
    } finally {
      statementSeq = null
    }
  })
})
