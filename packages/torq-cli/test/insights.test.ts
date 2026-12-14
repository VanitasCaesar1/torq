import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { latestCompleteDay, summarize, type InsightsRow } from 'torq-protocol'
import { parseCommand, type ParsedCommand } from '../src/args'
import { formatInsights, runInsights } from '../src/commands/insights'
import { makeApp } from './helpers'

const EMB = 'embedded:myapp:ios:production'
const row = (releaseId: string, day: string, event: string, count: number, reason = ''): InsightsRow => ({
  releaseId,
  day,
  event,
  reason,
  count,
})
const NOW = new Date('2026-12-04T03:00:00Z')

test('the latest complete UTC day is yesterday', () => {
  expect(latestCompleteDay(NOW)).toBe('2026-12-03')
  expect(latestCompleteDay(new Date('2026-01-01T00:00:00Z'))).toBe('2025-12-31')
})

test('failure rate leaves out incompatible, which is reported on its own', () => {
  const rows = [
    row('r1', '2026-12-02', 'applied', 8),
    row('r1', '2026-12-02', 'failed', 2, 'load_error'),
    row('r1', '2026-12-02', 'failed', 10, 'incompatible'),
  ]
  const [s] = summarize(rows, NOW)
  expect(s?.failureRate).toBeCloseTo(0.2)
  expect(s?.incompatible).toBe(10)
  expect(s?.failed).toBe(12)
  const text = formatInsights(rows, NOW)
  expect(text).toContain('failure rate: 20.0%')
  expect(text).toContain('incompatible: 10')
})

test('a js_error row with a self-check reason shows in the reasons column, an error group does not', () => {
  const rows = [
    row('r1', '2026-12-02', 'applied', 8),
    row('r1', '2026-12-02', 'js_error', 3, 'assets:resolver'),
    row('r1', '2026-12-02', 'js_error', 2, 'js_error@abc123'),
    row('r1', '2026-12-02', 'js_error', 1),
  ]
  const text = formatInsights(rows, NOW)
  expect(text).toContain('assets:resolver:3')
  expect(text).not.toContain('js_error@abc123')
})

test('failure rate is n/a with nothing applied or failed', () => {
  const [s] = summarize(
    [row('r1', '2026-12-02', 'downloaded', 3), row('r1', '2026-12-02', 'failed', 4, 'incompatible')],
    NOW,
  )
  expect(s?.failureRate).toBeNull()
  expect(formatInsights([row('r1', '2026-12-02', 'downloaded', 3)], NOW)).toContain('failure rate: n/a')
})

test('not yet run subtracts applied and the not_marked, hook_miss and js_error failures, never below 0', () => {
  const rows = [
    row('r1', '2026-12-01', 'downloaded', 20),
    row('r1', '2026-12-02', 'applied', 10),
    row('r1', '2026-12-02', 'failed', 2, 'not_marked'),
    row('r1', '2026-12-02', 'failed', 1, 'hook_miss'),
    row('r1', '2026-12-02', 'failed', 1, 'js_error'),
    row('r1', '2026-12-02', 'failed', 4, 'load_error'),
    row('r2', '2026-12-02', 'downloaded', 1),
    row('r2', '2026-12-02', 'applied', 5),
  ]
  const byId = new Map(summarize(rows, NOW).map((s) => [s.releaseId, s]))
  expect(byId.get('r1')?.notYetRun).toBe(6)
  expect(byId.get('r2')?.notYetRun).toBe(0)
  expect(formatInsights(rows, NOW)).toContain('not yet run (approx., upper bound): 6')
})

test('adoption uses the latest complete day over every release plus the embedded id', () => {
  const rows = [
    row('r1', '2026-12-03', 'active', 30),
    row('r2', '2026-12-03', 'active', 10),
    row(EMB, '2026-12-03', 'active', 60),
    // Today is incomplete and earlier days are not used.
    row('r1', '2026-12-04', 'active', 500),
    row('r1', '2026-12-02', 'active', 400),
  ]
  const byId = new Map(summarize(rows, NOW).map((s) => [s.releaseId, s]))
  expect(byId.get('r1')?.adoptionPercent).toBeCloseTo(30)
  expect(byId.get('r2')?.adoptionPercent).toBeCloseTo(10)
  expect(byId.get(EMB)?.adoptionPercent).toBeCloseTo(60)
  expect(byId.get('r1')?.adoptionDay).toBe('2026-12-03')
  const text = formatInsights(rows, NOW)
  expect(text).toContain('adoption on 2026-12-03 (latest complete UTC day): 30.0%')
  // Summed active across days is labelled device-days.
  expect(text).toContain('active: 930 device-days')
  expect(text).not.toMatch(/\busers\b/)
})

test('adoption is n/a when no device was active on the latest complete day', () => {
  const [s] = summarize([row('r1', '2026-12-02', 'active', 3)], NOW)
  expect(s?.adoptionPercent).toBeNull()
})

test('the embedded id has no failure rate or not-yet-run line', () => {
  const text = formatInsights([row(EMB, '2026-12-03', 'active', 9)], NOW)
  expect(text).not.toContain('failure rate')
  expect(text).not.toContain('not yet run')
  expect(text).toContain('adoption on 2026-12-03')
})

test('not_marked warning needs 5 or more and no js_error failures, and shows hook_not_run on embedded', () => {
  const base = [row(EMB, '2026-12-03', 'hook_not_run', 7), row('r1', '2026-12-03', 'failed', 5, 'not_marked')]
  const warned = summarize(base, NOW).find((s) => s.releaseId === 'r1')
  expect(warned?.warnings).toHaveLength(1)
  const text = formatInsights(base, NOW)
  expect(text).toContain('warning: Many launches ended before the 5 s health check with no JavaScript error caught.')
  expect(text).toContain('hook_not_run on embedded: 7.')

  const four = summarize([row('r1', '2026-12-03', 'failed', 4, 'not_marked')], NOW)
  expect(four[0]?.warnings).toEqual([])
  const withJsError = summarize(
    [row('r1', '2026-12-03', 'failed', 9, 'not_marked'), row('r1', '2026-12-03', 'failed', 1, 'js_error')],
    NOW,
  )
  expect(withJsError[0]?.warnings).toEqual([])
})

test('--days 1 explains why adoption is n/a', () => {
  const text = formatInsights([], new Date('2026-12-04T10:00:00Z'), 1)
  expect(text).toContain('--days 1 covers only today')
  expect(formatInsights([], new Date('2026-12-04T10:00:00Z'), 2)).not.toContain('--days 1')
})

describe('formatInsights headings with labels', () => {
  const labelled = (releaseId: string, label: number | null, day = '2026-12-02'): InsightsRow => ({
    ...row(releaseId, day, 'downloaded', 3),
    label,
  })
  const rows = [labelled('r2', 2), labelled('r3', 3), labelled(EMB, null)]
  const heads = (text: string) => text.split('\n\n').map((block) => block.split('\n')[0])

  test('with a platform, a labelled release is headed `ios v2 r2`', () => {
    expect(heads(formatInsights(rows, NOW, undefined, undefined, 'ios'))).toEqual(['ios v2 r2', 'ios v3 r3', EMB])
  })

  test('without a platform, the heading is `v2 r2`', () => {
    expect(heads(formatInsights(rows, NOW))).toEqual(['v2 r2', 'v3 r3', EMB])
  })

  test('a row with label null, like the embedded bundle, keeps its id alone', () => {
    expect(heads(formatInsights([labelled(EMB, null)], NOW, undefined, undefined, 'ios'))).toEqual([EMB])
  })

  test('`only` prints one block and it keeps its label', () => {
    const text = formatInsights(rows, NOW, undefined, 'r3', 'ios')
    expect(heads(text)).toEqual(['ios v3 r3'])
    expect(text).not.toContain('r2')
  })
})

describe('--json errors', () => {
  const FIXTURE = join(import.meta.dir, '../../torq-protocol/test/fixtures/symbolicate/composed.map.json')
  const group = {
    key: [3930, 4037],
    top: 3930,
    sample: [3930, 4037],
    reports: 7,
    failed: 3,
    err: 0,
    firstDay: '2026-12-02',
    lastDay: '2026-12-03',
  }
  let root: string
  beforeAll(async () => {
    root = await makeApp()
    const config = {
      appId: 'myapp',
      channel: 'production',
      server: 'https://s',
      console: 'https://c',
      workerName: 'torq',
    }
    await Bun.write(join(root, 'torq.json'), JSON.stringify(config))
  })
  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  async function json(argv: string[], stored: boolean): Promise<{ out: string; paths: string[] }> {
    const gzip = Bun.gzipSync(await Bun.file(FIXTURE).text())
    const lines: string[] = []
    const paths: string[] = []
    const fetchAll = async (input: string | URL | Request): Promise<Response> => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
      paths.push(url.pathname)
      if (url.pathname === '/v1/health') return Response.json({ ok: true, schema: 16 })
      if (url.pathname.endsWith('/errors')) {
        const sourceMap = stored
          ? { bytes: gzip.length, sha256: 'a'.repeat(64), uploadedAt: '', uploadedBy: 'x' }
          : null
        return Response.json({ groups: [group], sourceMap })
      }
      if (url.pathname.endsWith('/source-map')) return new Response(gzip)
      return Response.json({ rows: [row('r1', '2026-12-02', 'applied', 5)] })
    }
    const ctx = {
      cwd: root,
      env: { TORQ_ADMIN_TOKEN: 'secret' },
      out: (line: string) => lines.push(line),
      err: (line: string) => console.error(line),
      fetch: fetchAll as unknown as typeof fetch,
      readStdin: () => Promise.reject(new Error('no stdin expected')),
      readSecret: () => Promise.reject(new Error('no prompt expected')),
    }
    await runInsights(ctx, parseCommand(['insights', '--json', '--platform', 'ios', ...argv]) as ParsedCommand, NOW)
    return { out: lines.join('\n'), paths }
  }

  test('has errors, each group with the positions of its sample', async () => {
    const { out, paths } = await json(['--release', 'r1'], true)
    expect(JSON.parse(out).errors).toEqual([
      { ...group, positions: [{ source: 'src/cart.ts', line: 7, column: 37 }, null] },
    ])
    expect(paths).toContain('/v1/dash/releases/r1/errors')
  })

  test('has null positions when the release has no map, and does not download one', async () => {
    const { out, paths } = await json(['--release', 'r1'], false)
    expect(JSON.parse(out).errors[0].positions).toEqual([null, null])
    expect(paths).not.toContain('/v1/dash/releases/r1/source-map')
  })

  test('has no errors key without --release, and asks for no groups', async () => {
    const { out, paths } = await json([], true)
    expect('errors' in JSON.parse(out)).toBe(false)
    expect(paths.some((p) => p.endsWith('/errors'))).toBe(false)
  })
})

test('--errors needs --release', async () => {
  const run = runInsights(
    { cwd: '/nonexistent', env: {}, out: () => {} } as unknown as Parameters<typeof runInsights>[0],
    parseCommand(['insights', '--errors']) as ParsedCommand,
  )
  await expect(run).rejects.toThrow('--errors needs --release')
})
