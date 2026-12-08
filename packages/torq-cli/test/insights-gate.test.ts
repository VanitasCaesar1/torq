import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import type { InsightsRow } from 'torq-protocol'
import { parseCommand, type ParsedCommand } from '../src/args'
import { realCliDeps, runCli } from '../src/cli'
import { runInsights } from '../src/commands/insights'
import { GATE_EXIT_CODE, parseConditions } from '../src/commands/insights-gate'
import { makeApp, makeContext } from './helpers'

const NOW = new Date('2026-12-04T03:00:00Z')
const row = (releaseId: string, event: string, count: number, reason = ''): InsightsRow => ({
  releaseId,
  day: '2026-12-02',
  event,
  reason,
  count,
})

// ios: r-bad has 8 failed of 100 launches (8%), 12 incompatible on top, which the rate leaves out. r-good has 1 of 100.
// r-tiny has 2 failed of 2. r-many has 30 failed of 600 (5%).
// android: r-droid has 20 failed of 100.
const ROWS: Record<string, InsightsRow[]> = {
  ios: [
    row('r-bad', 'applied', 92),
    row('r-bad', 'failed', 8, 'load_error'),
    row('r-bad', 'failed', 12, 'incompatible'),
    row('r-good', 'applied', 99),
    row('r-good', 'failed', 1, 'load_error'),
    row('r-tiny', 'failed', 2, 'load_error'),
    row('r-many', 'applied', 570),
    row('r-many', 'failed', 30, 'load_error'),
    row('embedded:myapp:ios:production', 'failed', 90, 'load_error'),
  ],
  android: [row('r-droid', 'applied', 80), row('r-droid', 'failed', 20, 'load_error')],
}

/** When set, the server sends a `label` per release (null for ids not listed), like a 0.4 server; else none, like 0.3. */
let labels: Record<string, number> | null = null

let server: ReturnType<typeof Bun.serve>
let root: string

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname !== '/v1/admin/insights')
        return Response.json({ error: 'not_found', message: 'x' }, { status: 404 })
      const rows = ROWS[url.searchParams.get('platform') ?? ''] ?? []
      return Response.json({
        rows: labels === null ? rows : rows.map((r) => ({ ...r, label: labels?.[r.releaseId] ?? null })),
      })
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

const env = { TORQ_ADMIN_TOKEN: 'secret' }

/** Runs `torq insights` with the arguments and returns its exit code and printed lines. */
async function insights(...args: string[]): Promise<{ code: number; text: string }> {
  const { ctx, lines } = makeContext(root, env)
  const code = await runInsights(ctx, parseCommand(['insights', '--platform', 'ios', ...args]) as ParsedCommand, NOW)
  return { code, text: lines.join('\n') }
}

describe('parsing --fail-if', () => {
  test('accepts failure-rate and failed, with a whole or decimal N', () => {
    expect(parseConditions(['failure-rate>5', ' failed > 20 ', 'failure-rate>2.5'])).toEqual([
      { metric: 'failure-rate', limit: 5, text: 'failure-rate>5' },
      { metric: 'failed', limit: 20, text: 'failed>20' },
      { metric: 'failure-rate', limit: 2.5, text: 'failure-rate>2.5' },
    ])
    expect(parseConditions([])).toEqual([])
  })

  test('refuses what it cannot read, with one line each', () => {
    const problem = (value: string): string => {
      try {
        parseConditions([value])
      } catch (error) {
        return (error as Error).message
      }
      return ''
    }
    expect(problem('failure-rate')).toMatch(/not a condition.*quote the >/)
    expect(problem('crash-rate>5')).toBe(
      '--fail-if "crash-rate>5": unknown metric "crash-rate". Use failure-rate or failed',
    )
    expect(problem('failed>-1')).toContain('N must be a number that is 0 or more')
    expect(problem('failed>')).toContain('N must be a number')
    expect(problem('failed>many')).toContain('N must be a number')
    expect(problem('failed>1.5')).toContain('whole number')
    expect(problem('failure-rate>101')).toContain('0 to 100')
    expect(problem('failure-rate<5')).toContain('not a condition')
    for (const value of ['failure-rate', 'crash-rate>5', 'failed>-1', 'failed>1.5', 'failure-rate>101'])
      expect(problem(value)).not.toContain('\n')
  })

  test('a bad condition is a CLI error with exit code 1, before any request', async () => {
    const { ctx } = makeContext(root, env)
    const errors: unknown[][] = []
    const original = console.error
    console.error = (...args: unknown[]) => void errors.push(args)
    try {
      expect(await runCli(['insights', '--fail-if', 'failed>-3'], ctx, realCliDeps)).toBe(1)
    } finally {
      console.error = original
    }
    expect(errors[0]?.[0]).toMatch(/^torq: --fail-if "failed>-3"/)
  })
})

describe('the gate', () => {
  test('without --fail-if the output and exit code are as before', async () => {
    const { code, text } = await insights()
    expect(code).toBe(0)
    expect(text).not.toContain('gate:')
  })

  test('failure-rate trips above N and not at N, on the rate insights shows (incompatible left out)', async () => {
    const above = await insights('--fail-if', 'failure-rate>7')
    expect(above.code).toBe(GATE_EXIT_CODE)
    expect(above.text).toContain('failure rate: 8.0%')
    expect(above.text).toContain('gate: ios r-bad: failure-rate>7 (measured 8.00% of 100 launches)')
    expect(above.text).not.toContain('gate: ios r-good')
    // 8 of 100 is exactly 8%: not above 8.
    expect((await insights('--fail-if', 'failure-rate>8')).code).toBe(0)
    // 30 of 600 is 5%; the float 0.05 * 100 must not read as above 5.
    expect((await insights('--fail-if', 'failure-rate>5', '--release', 'r-many')).code).toBe(0)
    expect((await insights('--fail-if', 'failure-rate>4.9', '--release', 'r-many')).code).toBe(GATE_EXIT_CODE)
  })

  test('failed trips above N and counts failures without incompatible', async () => {
    const tripped = await insights('--fail-if', 'failed>7')
    expect(tripped.code).toBe(GATE_EXIT_CODE)
    expect(tripped.text).toContain('gate: ios r-bad: failed>7 (measured 8 failed launches)')
    expect((await insights('--fail-if', 'failed>8', '--release', 'r-bad')).code).toBe(0)
    // r-many has 30 failures out of 600 launches.
    expect((await insights('--fail-if', 'failed>29', '--release', 'r-many')).code).toBe(GATE_EXIT_CODE)
  })

  test('a release with fewer launches than --min-launches is reported and never trips', async () => {
    const { code, text } = await insights('--fail-if', 'failure-rate>5', '--fail-if', 'failed>0')
    expect(text).toContain('gate: ios r-tiny: too few launches (2 of 50), not checked')
    expect(text).not.toContain('r-tiny: failure-rate')
    expect(text).not.toContain('r-tiny: failed')
    expect(code).toBe(GATE_EXIT_CODE) // r-bad, not r-tiny
    const onlyTiny = await insights('--fail-if', 'failed>0', '--release', 'r-tiny')
    expect(onlyTiny.code).toBe(0)
    // Lower the minimum to 2 and r-tiny is checked.
    const checked = await insights('--fail-if', 'failed>0', '--release', 'r-tiny', '--min-launches', '2')
    expect(checked.code).toBe(GATE_EXIT_CODE)
    expect(checked.text).toContain('r-tiny: failed>0 (measured 2 failed launches)')
    // 100 launches meet the default 50 but not 101.
    const high = await insights('--fail-if', 'failed>0', '--release', 'r-bad', '--min-launches', '101')
    expect(high.code).toBe(0)
    expect(high.text).toContain('too few launches (100 of 101)')
  })

  test('the embedded bundle is never gated', async () => {
    const { code, text } = await insights('--fail-if', 'failed>0', '--release', 'r-good')
    expect(code).toBe(GATE_EXIT_CODE)
    expect(text).not.toContain('embedded')
    const all = await insights('--fail-if', 'failed>1000')
    expect(all.code).toBe(0)
    expect(all.text).not.toContain('gate: ios embedded')
  })

  test('several conditions: every one that is met is listed, on one line each', async () => {
    const { code, text } = await insights('--fail-if', 'failure-rate>5', '--fail-if', 'failed>5', '--release', 'r-bad')
    expect(code).toBe(GATE_EXIT_CODE)
    const lines = text.split('\n').filter((l) => l.startsWith('gate:'))
    expect(lines).toEqual([
      'gate: ios r-bad: failure-rate>5 (measured 8.00% of 100 launches)',
      'gate: ios r-bad: failed>5 (measured 8 failed launches)',
    ])
    // One met condition is enough, and the one that is not met adds no line.
    const one = await insights('--fail-if', 'failure-rate>50', '--fail-if', 'failed>5', '--release', 'r-bad')
    expect(one.code).toBe(GATE_EXIT_CODE)
    expect(one.text.split('\n').filter((l) => l.startsWith('gate:'))).toEqual([
      'gate: ios r-bad: failed>5 (measured 8 failed launches)',
    ])
  })

  test('--release limits the output and the gate to one release', async () => {
    const good = await insights('--fail-if', 'failure-rate>5', '--release', 'r-good')
    expect(good.code).toBe(0)
    expect(good.text).toContain('r-good')
    expect(good.text).not.toContain('r-bad')
    expect(good.text).not.toContain('gate:')
    // Adoption still divides by every release, so the numbers are the ones `torq insights` prints without --release.
    const bad = await insights('--release', 'r-bad')
    expect(bad.code).toBe(0)
    expect(bad.text).toContain('r-bad')
    expect(bad.text).not.toContain('r-good')
  })

  test('a release with no events yet is too few launches, not an error', async () => {
    const { code, text } = await insights('--fail-if', 'failed>0', '--release', 'just-published')
    expect(code).toBe(0)
    expect(text).toContain('No events for release just-published')
    expect(text).toContain('gate: ios just-published: too few launches (0 of 50), not checked')
  })

  test('with both platforms, a release on one is gated there and the other is skipped', async () => {
    const { ctx, lines } = makeContext(root, env)
    const code = await runInsights(
      ctx,
      parseCommand(['insights', '--fail-if', 'failure-rate>10', '--release', 'r-droid']) as ParsedCommand,
      NOW,
    )
    expect(code).toBe(GATE_EXIT_CODE)
    const text = lines.join('\n')
    expect(text).toContain('gate: android r-droid: failure-rate>10 (measured 20.00% of 100 launches)')
    expect(text).not.toContain('== ios ==')
    // Without --release both platforms are gated.
    const all = makeContext(root, env)
    await runInsights(all.ctx, parseCommand(['insights', '--fail-if', 'failed>10']) as ParsedCommand, NOW)
    expect(all.lines.join('\n')).toContain('gate: android r-droid: failed>10 (measured 20 failed launches)')
    expect(all.lines.join('\n')).toContain('gate: ios r-many: failed>10')
  })

  test('--json adds a gate object and no extra text', async () => {
    const { code, text } = await insights('--fail-if', 'failure-rate>5', '--fail-if', 'failed>0', '--json')
    expect(code).toBe(GATE_EXIT_CODE)
    const out = JSON.parse(text)
    expect(out.gate.conditions).toEqual(['failure-rate>5', 'failed>0'])
    expect(out.gate.minLaunches).toBe(50)
    expect(out.gate.tripped).toBe(true)
    const byId = new Map(out.gate.releases.map((r: { releaseId: string }) => [r.releaseId, r]))
    expect(byId.get('r-bad')).toEqual({
      platform: 'ios',
      releaseId: 'r-bad',
      label: null,
      launches: 100,
      status: 'tripped',
      tripped: [
        { condition: 'failure-rate>5', value: 8 },
        { condition: 'failed>0', value: 8 },
      ],
    })
    expect(byId.get('r-tiny')).toMatchObject({ status: 'too_few_launches', launches: 2, tripped: [] })
    expect(byId.has('embedded:myapp:ios:production')).toBe(false)
    // The existing fields are unchanged.
    expect(
      out.platforms[0].releases.find((r: { releaseId: string }) => r.releaseId === 'r-bad').failureRate,
    ).toBeCloseTo(0.08)
  })

  describe('with labels', () => {
    const withLabels = async (run: () => Promise<void>) => {
      labels = { 'r-bad': 13, 'r-good': 12, 'r-tiny': 14, 'r-many': 11 }
      try {
        await run()
      } finally {
        labels = null
      }
    }

    test('a gate line heads the release with its platform, label and id; one without a label keeps platform and id', async () => {
      await withLabels(async () => {
        const { text } = await insights('--fail-if', 'failure-rate>7')
        expect(text).toContain('gate: ios v13 r-bad: failure-rate>7 (measured 8.00% of 100 launches)')
        expect(text).toContain('gate: ios v14 r-tiny: too few launches (2 of 50), not checked')
      })
      const { text } = await insights('--fail-if', 'failure-rate>7')
      expect(text).toContain('gate: ios r-bad: failure-rate>7')
    })

    test('--json gate results carry the label, null when the server sent none', async () => {
      await withLabels(async () => {
        const out = JSON.parse((await insights('--fail-if', 'failed>0', '--json')).text)
        const byId = new Map(out.gate.releases.map((r: { releaseId: string }) => [r.releaseId, r]))
        expect(byId.get('r-bad')).toMatchObject({ platform: 'ios', label: 13, status: 'tripped' })
        expect(byId.get('r-tiny')).toMatchObject({ label: 14 })
      })
      const out = JSON.parse((await insights('--fail-if', 'failed>0', '--json')).text)
      expect(out.gate.releases.every((r: { label: number | null }) => r.label === null)).toBe(true)
    })

    test('--release v13 gates that release alone, from the rows', async () => {
      await withLabels(async () => {
        const { code, text } = await insights('--release', 'v13', '--fail-if', 'failure-rate>7')
        expect(code).toBe(GATE_EXIT_CODE)
        expect(text.split('\n')[0]).toBe('ios v13 r-bad')
        expect(text).not.toContain('r-good')
        expect(text).toContain('gate: ios v13 r-bad: failure-rate>7')
      })
    })
  })

  test('--json without a tripped condition has tripped false, and without --fail-if no gate key', async () => {
    const ok = JSON.parse((await insights('--fail-if', 'failed>1000', '--json')).text)
    expect(ok.gate.tripped).toBe(false)
    const plain = await insights('--json')
    expect(plain.code).toBe(0)
    expect(JSON.parse(plain.text)).not.toHaveProperty('gate')
  })

  test('--json with --release keeps only that release in rows and releases', async () => {
    const out = JSON.parse((await insights('--release', 'r-good', '--json')).text)
    expect(out.platforms[0].releases.map((r: { releaseId: string }) => r.releaseId)).toEqual(['r-good'])
    expect(out.platforms[0].rows.every((r: InsightsRow) => r.releaseId === 'r-good')).toBe(true)
  })

  test('the exit code reaches the process: 2 for a met condition, 0 otherwise, 1 for an error', async () => {
    const run = async (...args: string[]): Promise<number> => {
      const { ctx } = makeContext(root, env)
      const original = console.error
      console.error = () => {}
      try {
        return await runCli(['insights', '--platform', 'ios', ...args], ctx, realCliDeps)
      } finally {
        console.error = original
      }
    }
    expect(await run('--fail-if', 'failed>7')).toBe(2)
    expect(await run('--fail-if', 'failed>8', '--release', 'r-bad')).toBe(0)
    expect(await run('--fail-if', 'nonsense')).toBe(1)
    expect(await run('--min-launches', '10')).toBe(1)
    expect(await run('--release', 'embedded:myapp:ios:production', '--fail-if', 'failed>1')).toBe(1)
    expect(await run('--min-launches', 'x', '--fail-if', 'failed>1')).toBe(1)
  })
})
