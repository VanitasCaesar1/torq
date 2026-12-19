import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { runCli } from '../src/cli'
import { makeApp, makeContext } from './helpers'

// v1 is live. v2 to v101 are stopped: experiment arms published with --stopped, or releases rolled back.
interface Row {
  seq: number
  id: string
  enabled: boolean
}
const rows: Row[] = []
const calls: string[] = []
let honorEnabled = true
let server: ReturnType<typeof Bun.serve>
let root: string

beforeEach(() => {
  rows.length = 0
  calls.length = 0
  rows.push({ seq: 1, id: 'live-v1', enabled: true })
  for (let seq = 2; seq <= 101; seq++) rows.push({ seq, id: `stopped-v${seq}`, enabled: false })
})

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      calls.push(`${request.method} ${url.pathname}`)
      if (request.method === 'GET' && url.pathname === '/v1/admin/releases') {
        const limit = Number(url.searchParams.get('limit') ?? 20)
        const onlyEnabled = honorEnabled && url.searchParams.get('enabled') === '1'
        const releases = rows
          .filter((r) => !onlyEnabled || r.enabled)
          .sort((a, b) => b.seq - a.seq)
          .slice(0, limit)
          .map((r) => ({ ...r, rolloutPercent: 100, platform: 'ios', channel: 'production', manifest: '{}' }))
        return Response.json({ releases })
      }
      if (url.pathname === '/v1/admin/server-statements') {
        return Response.json({ statements: [{ appId: 'myapp', seq: 5, keyId: 'k', uploadedAt: 'then' }] })
      }
      const patch = /^\/v1\/admin\/releases\/([^/]+)$/.exec(url.pathname)
      if (request.method === 'PATCH' && patch) {
        const row = rows.find((r) => r.id === patch[1])
        if (!row) return Response.json({ error: 'not_found', message: 'no such release' }, { status: 404 })
        row.enabled = ((await request.json()) as { enabled: boolean }).enabled
        return Response.json({ release: row })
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

describe('plain `torq rollback` with a live release behind 100 stopped ones', () => {
  test('a server that lists enabled releases only: disables the live release and exits 0', async () => {
    honorEnabled = true
    const { ctx, lines } = makeContext(root, { TORQ_ADMIN_TOKEN: 'secret' })
    expect(await runCli(['rollback', '--platform', 'ios'], ctx)).toBe(0)
    expect(lines[0]).toStartWith('Disabled release live-v1.')
    expect(rows.find((r) => r.id === 'live-v1')?.enabled).toBe(false)
    expect(calls).toEqual(['GET /v1/admin/releases', 'PATCH /v1/admin/releases/live-v1'])
  })

  test('an older server that ignores `enabled`: exits 1, asks for torq deploy and changes nothing', async () => {
    honorEnabled = false
    const made = makeContext(root, { TORQ_ADMIN_TOKEN: 'secret' })
    const { lines } = made
    const errors: string[] = []
    const ctx = { ...made.ctx, err: (line: string) => errors.push(line) }
    expect(await runCli(['rollback', '--platform', 'ios'], ctx)).toBe(1)
    expect(lines).toEqual([])
    expect(errors.join('\n')).toContain('No enabled release is among the newest 100')
    expect(errors.join('\n')).toContain('torq deploy')
    expect(rows.find((r) => r.id === 'live-v1')?.enabled).toBe(true)
    expect(calls).toEqual(['GET /v1/admin/releases'])
  })

  test('with nothing enabled and a short list, it still says so and exits 0', async () => {
    honorEnabled = true
    rows.splice(0, rows.length, { seq: 1, id: 'stopped-v1', enabled: false })
    const { ctx, lines } = makeContext(root, { TORQ_ADMIN_TOKEN: 'secret' })
    expect(await runCli(['rollback', '--platform', 'ios'], ctx)).toBe(0)
    expect(lines).toEqual(['No enabled release to roll back.'])
  })
})

describe('rollback, with a statement older than torq.json', () => {
  test('warns on stderr and still disables the release', async () => {
    const signed = await makeApp()
    await Bun.write(
      join(signed, 'torq.json'),
      JSON.stringify({
        appId: 'myapp',
        channel: 'production',
        server: `http://localhost:${server.port}`,
        workerName: 'torq',
        signedAnswers: true,
        minStatementSeq: 9,
      }),
    )
    honorEnabled = true
    const made = makeContext(signed, { TORQ_ADMIN_TOKEN: 'secret' })
    const errors: string[] = []
    const ctx = { ...made.ctx, err: (line: string) => errors.push(line) }
    expect(await runCli(['rollback', '--platform', 'ios'], ctx)).toBe(0)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('(seq 5) is older than the one this checkout last signed (seq 9)')
    expect(rows.find((r) => r.id === 'live-v1')?.enabled).toBe(false)
  })
})
