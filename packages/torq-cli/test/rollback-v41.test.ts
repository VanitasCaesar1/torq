import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { parseCommand, type ParsedCommand } from '../src/args'
import { runRollback } from '../src/commands/rollback'
import { makeApp, makeContext } from './helpers'

// A v4.1 server (f91b853) knows `PATCH enabled`, `POST /v1/admin/rollback` and the list. It has no `paused`, no
// `updatedAt`, no audit log and no /v1/dash routes, and it ignores body fields it doesn't know. This fake keeps state
// the way that server did, so the test can say what a plain `torq rollback` leaves enabled.

interface V41Release {
  seq: number
  id: string
  appId: string
  platform: string
  channel: string
  frameworkId: string
  manifest: string
  signature: string
  bundleSha256: string
  bundleSize: number
  rolloutPercent: number
  enabled: boolean
  message: null
  createdAt: string
}

const releases: V41Release[] = []
const calls: { method: string; path: string; body: unknown }[] = []
let server: ReturnType<typeof Bun.serve>
let root: string

function reset(): void {
  releases.length = 0
  for (const seq of [1, 2, 3, 4]) {
    releases.push({
      seq,
      id: `r${seq}`,
      appId: 'myapp',
      platform: 'ios',
      channel: 'production',
      frameworkId: 'f',
      manifest: '{}',
      signature: 's',
      bundleSha256: 'h',
      bundleSize: 1,
      rolloutPercent: 100,
      enabled: true,
      message: null,
      createdAt: '2026-12-01T00:00:00.000Z',
    })
  }
  calls.length = 0
}

const enabled = (): string[] => releases.filter((r) => r.enabled).map((r) => r.id)

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const text = await request.text()
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : null
      calls.push({ method: request.method, path: url.pathname + url.search, body })
      if (!url.pathname.startsWith('/v1/admin/'))
        return Response.json({ error: 'not_found', message: 'no such route' }, { status: 404 })
      if (request.method === 'GET' && url.pathname === '/v1/admin/releases') {
        return Response.json({ releases: [...releases].sort((a, b) => b.seq - a.seq) })
      }
      const patch = /^\/v1\/admin\/releases\/([^/]+)$/.exec(url.pathname)
      if (request.method === 'PATCH' && patch) {
        const release = releases.find((r) => r.id === patch[1])
        if (!release) return Response.json({ error: 'not_found', message: 'no such release' }, { status: 404 })
        if (typeof body?.enabled === 'boolean') release.enabled = body.enabled
        return Response.json({ release })
      }
      if (request.method === 'POST' && url.pathname === '/v1/admin/rollback') {
        const to = body?.to as string | undefined
        const floor = to === undefined ? 0 : (releases.find((r) => r.id === to)?.seq ?? 0)
        let disabled = 0
        for (const release of releases) {
          if (release.seq > floor && release.enabled) {
            release.enabled = false
            disabled += 1
          }
        }
        const target = releases.find((r) => r.id === to)
        if (target) target.enabled = true
        return Response.json({ disabled, enabledId: to ?? null })
      }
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

const parse = (argv: string[]): ParsedCommand => parseCommand(argv) as ParsedCommand
const env = { TORQ_ADMIN_TOKEN: 'secret' }

describe("the new CLI's rollback against a v4.1 server", () => {
  test('plain `torq rollback` stops only the newest enabled release', async () => {
    reset()
    const { ctx } = makeContext(root, env)
    await runRollback(ctx, parse(['rollback', '--platform', 'ios']))
    expect(enabled()).toEqual(['r1', 'r2', 'r3'])
    // Only the v4.1 calls: the list, then a PATCH of that release. Never the rollback route, and nothing under /v1/dash.
    expect(calls.map((c) => `${c.method} ${c.path.split('?')[0]}`)).toEqual([
      'GET /v1/admin/releases',
      'PATCH /v1/admin/releases/r4',
    ])
    expect(calls[1]?.body).toEqual({ enabled: false })
    await runRollback(ctx, parse(['rollback', '--platform', 'ios']))
    expect(enabled()).toEqual(['r1', 'r2'])
  })

  test('plain `torq rollback` skips a stopped release, and stops nothing when none is enabled', async () => {
    reset()
    for (const release of releases) release.enabled = release.id === 'r2' || release.id === 'r1'
    const { ctx, lines } = makeContext(root, env)
    await runRollback(ctx, parse(['rollback', '--platform', 'ios']))
    expect(enabled()).toEqual(['r1'])
    await runRollback(ctx, parse(['rollback', '--platform', 'ios']))
    await runRollback(ctx, parse(['rollback', '--platform', 'ios']))
    expect(enabled()).toEqual([])
    expect(lines.at(-1)).toBe('No enabled release to roll back.')
  })

  test('`--to` and `--embedded` send the v4.1 bodies, which this server reads as before', async () => {
    reset()
    const { ctx } = makeContext(root, env)
    await runRollback(ctx, parse(['rollback', '--platform', 'ios', '--to', 'r2']))
    expect(enabled()).toEqual(['r1', 'r2'])
    await runRollback(ctx, parse(['rollback', '--platform', 'ios', '--embedded']))
    expect(enabled()).toEqual([])
    const bodies = calls.map((c) => c.body)
    expect(bodies).toEqual([
      { appId: 'myapp', platform: 'ios', channel: 'production', to: 'r2' },
      { appId: 'myapp', platform: 'ios', channel: 'production' },
    ])
    for (const body of bodies) expect(body).not.toHaveProperty('newest')
  })

  test('`--to v2` is refused: this server sends no labels, so no release is guessed', async () => {
    reset()
    const { ctx } = makeContext(root, env)
    await expect(runRollback(ctx, parse(['rollback', '--platform', 'ios', '--to', 'v2']))).rejects.toThrow(
      'this server is too old for labels; run `torq deploy`',
    )
    expect(enabled()).toEqual(['r1', 'r2', 'r3', 'r4'])
    expect(calls.map((c) => `${c.method} ${c.path.split('?')[0]}`)).toEqual(['GET /v1/admin/releases'])
  })
})
