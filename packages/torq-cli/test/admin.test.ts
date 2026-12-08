import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { commandHelp, parseCommand, type ParsedCommand } from '../src/args'
import { runInsights } from '../src/commands/insights'
import { runReleases } from '../src/commands/releases'
import { runRollback } from '../src/commands/rollback'
import { runRollout } from '../src/commands/rollout'
import { makeApp, makeContext } from './helpers'

interface Call {
  method: string
  path: string
  body: unknown
}
const calls: Call[] = []
let server: ReturnType<typeof Bun.serve>
let root: string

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
        return Response.json({
          rows: [
            { releaseId: 'r2', day: '2026-12-01', event: 'downloaded', reason: '', count: 5 },
            { releaseId: 'r2', day: '2026-12-01', event: 'failed', reason: 'load_error', count: 2 },
            { releaseId: 'embedded:myapp:ios:production', day: '2026-12-01', event: 'active', reason: '', count: 9 },
          ],
        })
      }
      return Response.json({ error: 'not_found', message: 'x' }, { status: 404 })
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

const parse = (argv: string[]): ParsedCommand => parseCommand(argv) as ParsedCommand
const env = { TORQ_ADMIN_TOKEN: 'secret' }

describe('rollback', () => {
  test('no flag disables the newest enabled release with PATCH', async () => {
    calls.length = 0
    const { ctx, lines } = makeContext(root, env)
    await runRollback(ctx, parse(['rollback', '--platform', 'ios']))
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/admin/releases?appId=myapp&platform=ios&channel=production&limit=100',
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
    expect(lines[0]).toMatch(/^id\s+platform\s+created\s+rollout\s+state\s+message/)
    const state = (id: string) =>
      lines[0]
        ?.split('\n')
        .find((line) => line.startsWith(id))
        ?.match(/\b(live|paused|stopped)\b/)?.[1]
    expect(state('r3')).toBe('stopped') // stopped wins over a kept `paused`
    expect(state('r2')).toBe('live')
    expect(state('r1')).toBe('paused')
  })

  describe('critical releases', () => {
    const stateOf = (text: string | undefined, id: string) =>
      text
        ?.split('\n')
        .find((line) => line.startsWith(id))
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
