import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import type { InsightsRow, Release } from 'torq-protocol'
import { parseCommand, type ParsedCommand } from '../src/args'
import { runInsights } from '../src/commands/insights'
import { makeApp, makeContext } from './helpers'

const NOW = new Date('2026-12-09T03:00:00Z')

const release = (label: number, extra: Partial<Release> = {}): Release => ({
  seq: label * 10,
  id: `r${label}`,
  label,
  appId: 'myapp',
  platform: 'ios',
  channel: 'production',
  frameworkId: 'fw1',
  manifest: '',
  signature: '',
  bundleSha256: '',
  bundleSize: 1,
  rolloutPercent: 100,
  enabled: true,
  paused: false,
  message: null,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: null,
  ...extra,
})

const row = (releaseId: string, day: string, event: string, count: number, reason = ''): InsightsRow => ({
  releaseId,
  day,
  event,
  reason,
  count,
})

/** `launches` first launches with `failed` of them failing, on one day, plus 100 active device-days and 5 js errors. */
const side = (id: string, launches: number, failed: number, day = '2026-12-05'): InsightsRow[] => [
  row(id, day, 'applied', launches - failed),
  ...(failed > 0 ? [row(id, day, 'failed', failed, 'load_error')] : []),
  row(id, day, 'active', 100),
  row(id, day, 'js_error', 5),
]

let releases: Release[] = []
let rows: InsightsRow[] = []
const requests: string[] = []
let server: ReturnType<typeof Bun.serve>
let root: string

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      requests.push(`${url.pathname}?${url.searchParams}`)
      if (url.pathname === '/v1/admin/releases') return Response.json({ releases })
      if (url.pathname === '/v1/admin/insights') return Response.json({ rows })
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

async function compare(...args: string[]): Promise<{ code: number; text: string }> {
  const { ctx, lines } = makeContext(root, { TORQ_ADMIN_TOKEN: 'secret' })
  const parsed = parseCommand(['insights', '--platform', 'ios', ...args]) as ParsedCommand
  const code = await runInsights(ctx, parsed, NOW)
  return { code, text: lines.join('\n') }
}

const failure = async (...args: string[]): Promise<string> => {
  try {
    await compare(...args)
  } catch (error) {
    return (error as Error).message
  }
  return ''
}

function setup(a: [number, number], b: [number, number]): void {
  releases = [release(23), release(22), release(21)]
  rows = [...side('r23', ...a), ...side('r22', ...b)]
  requests.length = 0
}

describe('insights --compare', () => {
  test('the previous release is the default second side, and a labelled table is printed', async () => {
    setup([200, 20], [200, 2])
    const { code, text } = await compare('--compare', 'v23')
    expect(code).toBe(0)
    expect(text).toContain('ios production, 2026-11-26 to 2026-12-09 (UTC)')
    expect(text).toMatch(/launches\s+200\s+200/)
    expect(text).toMatch(/failures\s+20\s+2/)
    expect(text).toContain('10.0% (6.6% to 14.9%)')
    expect(text).toMatch(/JS errors per 1,000 active device-days\s+50\.0\s+50\.0/)
    expect(text).toContain('v23 fails more often than v22: 9.0 points higher.')
    expect(requests.some((r) => r.startsWith('/v1/admin/insights') && r.includes('days=14'))).toBe(true)
  })

  test('an explicit second release, by label or by id', async () => {
    setup([200, 20], [200, 20])
    rows = [...rows, ...side('r21', 200, 2)]
    expect((await compare('--compare', 'v23', 'v21')).text).toContain('v23 fails more often than v21')
    expect((await compare('--compare', 'r23', 'r21')).text).toContain('v23 fails more often than v21')
    expect((await compare('--compare', 'v22', 'v23')).text).toContain('No clear difference between v22 and v23.')
  })

  test('the previous release skips a stopped release and another framework id', async () => {
    setup([200, 20], [200, 2])
    releases = [release(23), release(22, { enabled: false }), release(21, { frameworkId: 'other' }), release(20)]
    rows = [...rows, ...side('r20', 200, 20)]
    expect((await compare('--compare', 'v23')).text).toContain('No clear difference between v23 and v20.')
  })

  test('no earlier release stops with the design message', async () => {
    setup([200, 20], [200, 2])
    expect(await failure('--compare', 'v21')).toBe(
      'v21 has no earlier release among the newest 100 on production. Name one: torq insights --compare v21 <other>.',
    )
  })

  test('verdict lines', async () => {
    setup([200, 2], [200, 20])
    expect((await compare('--compare', 'v23')).text).toContain('v23 fails less often than v22: 9.0 points lower.')
    setup([200, 20], [200, 19])
    expect((await compare('--compare', 'v23')).text).toContain('No clear difference between v23 and v22.')
    setup([12, 0], [200, 2])
    expect((await compare('--compare', 'v23')).text).toContain('Too few launches on v23 to compare (12 of 20).')
    setup([200, 2], [12, 0])
    expect((await compare('--compare', 'v23')).text).toContain('Too few launches on v22 to compare (12 of 20).')
  })

  test('a tiny difference says less than 0.1 points', async () => {
    setup([20_000_000, 10_000], [20_000_000, 9_000])
    expect((await compare('--compare', 'v23')).text).toContain(
      'v23 fails more often than v22: less than 0.1 points higher.',
    )
    setup([20_000_000, 9_000], [20_000_000, 10_000])
    expect((await compare('--compare', 'v23')).text).toContain(
      'v23 fails less often than v22: less than 0.1 points lower.',
    )
  })

  test('no active device-days shows a dash, no launches shows n/a', async () => {
    setup([200, 20], [200, 2])
    rows = rows.filter((r) => r.releaseId !== 'r22' || r.event !== 'active')
    expect((await compare('--compare', 'v23')).text).toMatch(/active device-days\s+50\.0\s+—/)
    rows = []
    expect((await compare('--compare', 'v23')).text).toMatch(/failure rate \(95%\)\s+n\/a\s+n\/a/)
  })

  test('--json has the window, both sides and the result', async () => {
    setup([200, 20], [200, 2])
    const { code, text } = await compare('--compare', 'v23', '--json')
    expect(code).toBe(0)
    const json = JSON.parse(text)
    expect(Object.keys(json)).toEqual(['since', 'until', 'a', 'b', 'result'])
    expect(json).toMatchObject({
      since: '2026-11-26',
      until: '2026-12-09',
      a: { id: 'r23', label: 23, counts: { f: 20, n: 200, jsErrors: 5, activeDeviceDays: 100, notMarked: 0 } },
      b: { id: 'r22', label: 22, counts: { f: 2, n: 200 } },
      result: { verdict: 'higher', tiny: false },
    })
  })

  test('--days takes 1 to 90 and sets the window', async () => {
    setup([200, 20], [200, 2])
    expect(await failure('--compare', 'v23', '--days', '0')).toContain('--days must be an integer from 1 to 90')
    expect(await failure('--compare', 'v23', '--days', '91')).toContain('--days must be an integer from 1 to 90')
    const one = JSON.parse((await compare('--compare', 'v23', '--days', '1', '--json')).text)
    expect([one.since, one.until]).toEqual(['2026-12-09', '2026-12-09'])
    const ninety = JSON.parse((await compare('--compare', 'v23', '--days', '90', '--json')).text)
    expect(ninety.since).toBe('2026-09-11')
  })

  test('days outside the window are not counted', async () => {
    setup([200, 20], [200, 2])
    rows = [...rows, ...side('r23', 500, 0, '2026-11-25'), ...side('r23', 500, 0, '2026-12-10')]
    expect((await compare('--compare', 'v23', '--json').then((r) => JSON.parse(r.text))).a.counts.n).toBe(200)
    const short = JSON.parse((await compare('--compare', 'v23', '--days', '3', '--json')).text)
    expect(short.a.counts.n).toBe(0)
    expect(short.since).toBe('2026-12-07')
  })

  test('usage errors', async () => {
    setup([200, 20], [200, 2])
    expect(await failure('--compare', 'v23', '--release', 'v22')).toContain('cannot be used together')
    expect(await failure('--compare', 'v23', '--fail-if', 'failed>5')).toContain('cannot be used together')
    expect(await failure('--compare', '')).toContain('needs a release id or a label')
    expect(await failure('--compare', 'v99')).toContain('no release v99')
    expect(await failure('v22')).toContain('expected 0 argument(s)')
    const { ctx } = makeContext(root, { TORQ_ADMIN_TOKEN: 'secret' })
    const noPlatform = parseCommand(['insights', '--compare', 'v23']) as ParsedCommand
    await expect(runInsights(ctx, noPlatform, NOW)).rejects.toThrow('--compare needs --platform')
    expect(() => parseCommand(['insights', '--compare', 'a', 'b', 'c'])).toThrow()
  })

  test('an id that is on another platform or channel is refused', async () => {
    setup([200, 20], [200, 2])
    expect(await failure('--compare', 'v23', 'not-here')).toContain('not a release on ios/production')
  })
})
