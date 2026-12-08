import { afterAll, beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'
import type { InsightsRow } from 'torq-protocol'
import { parseCommand, type ParsedCommand } from '../src/args'
import { runInsights } from '../src/commands/insights'
import { makeApp } from './helpers'

// These snapshots pin the exact bytes `torq insights` prints, in text and with --json, on fixed rows.
// They were taken before the health maths moved to torq-protocol and must not change with it.

const NOW = new Date('2026-12-04T03:00:00Z')
const row = (releaseId: string, day: string, event: string, count: number, reason = ''): InsightsRow => ({
  releaseId,
  day,
  event,
  reason,
  count,
})

const EMB_IOS = 'embedded:myapp:ios:production'
const EMB_ANDROID = 'embedded:myapp:android:production'

// iOS covers every derived field: a failure rate with incompatible left out, not-yet-run, adoption on the latest
// complete day, and the not_marked warning (5 or more, no js_error).
const IOS_ROWS: InsightsRow[] = [
  row('r2', '2026-12-01', 'downloaded', 40),
  row('r2', '2026-12-02', 'downloaded', 25),
  row('r2', '2026-12-02', 'applied', 50),
  row('r2', '2026-12-02', 'failed', 3, 'load_error'),
  row('r2', '2026-12-02', 'failed', 6, 'not_marked'),
  row('r2', '2026-12-02', 'failed', 12, 'incompatible'),
  row('r2', '2026-12-02', 'active', 31),
  row('r2', '2026-12-03', 'active', 44),
  row('r2', '2026-12-03', 'applied', 20),
  row('r2', '2026-12-04', 'active', 9),
  row('r1', '2026-12-01', 'downloaded', 10),
  row('r1', '2026-12-01', 'applied', 10),
  row('r1', '2026-12-01', 'failed', 1, 'hook_miss'),
  row('r1', '2026-12-01', 'failed', 1, 'js_error'),
  row('r1', '2026-12-03', 'active', 16),
  row(EMB_IOS, '2026-12-02', 'active', 70),
  row(EMB_IOS, '2026-12-03', 'active', 40),
  row(EMB_IOS, '2026-12-03', 'hook_not_run', 7),
]

// Android has no active events on the latest complete day, so adoption is n/a, and nothing failed or applied.
const ANDROID_ROWS: InsightsRow[] = [
  row('a1', '2026-12-02', 'downloaded', 4),
  row('a1', '2026-12-02', 'active', 3),
  row(EMB_ANDROID, '2026-12-02', 'active', 12),
]

let root: string
const requested: string[] = []

beforeAll(async () => {
  root = await makeApp()
  await Bun.write(
    join(root, 'torq.json'),
    JSON.stringify({ appId: 'myapp', channel: 'production', server: 'http://localhost:1', workerName: 'torq' }),
  )
})
afterAll(async () => {
  const { rm } = await import('node:fs/promises')
  await rm(root, { recursive: true, force: true })
})

/** Runs `torq insights` against fixed rows per platform and returns what it printed. */
async function run(argv: string[], rowsFor: Record<string, InsightsRow[]>): Promise<string> {
  const lines: string[] = []
  const fetchRows = async (input: string | URL | Request): Promise<Response> => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    requested.push(url.pathname + url.search)
    return Response.json({ rows: rowsFor[url.searchParams.get('platform') ?? ''] ?? [] })
  }
  const ctx = {
    cwd: root,
    env: { TORQ_ADMIN_TOKEN: 'secret' },
    out: (line: string) => lines.push(line),
    fetch: fetchRows as unknown as typeof fetch,
    readStdin: () => Promise.reject(new Error('no stdin expected')),
    readSecret: () => Promise.reject(new Error('no prompt expected')),
  }
  await runInsights(ctx, parseCommand(['insights', ...argv]) as ParsedCommand, NOW)
  return lines.join('\n')
}

test('text output for one platform', async () => {
  expect(await run(['--platform', 'ios', '--days', '14'], { ios: IOS_ROWS })).toMatchSnapshot()
})

test('text output for both platforms, with an empty one skipped', async () => {
  expect(await run(['--days', '14'], { ios: IOS_ROWS, android: ANDROID_ROWS })).toMatchSnapshot()
  expect(await run(['--platform', 'android', '--days', '14'], { android: ANDROID_ROWS })).toMatchSnapshot()
  expect(await run(['--platform', 'ios'], {})).toMatchSnapshot()
})

test('--days 1 adds its note', async () => {
  expect(await run(['--platform', 'ios', '--days', '1'], { ios: ANDROID_ROWS })).toMatchSnapshot()
})

test('--json output for both platforms', async () => {
  expect(await run(['--json', '--days', '14'], { ios: IOS_ROWS, android: ANDROID_ROWS })).toMatchSnapshot()
})

test('--json output with no rows', async () => {
  expect(await run(['--json', '--platform', 'ios', '--channel', 'beta'], {})).toMatchSnapshot()
})

test('the snapshot rows made the requests the command should make', () => {
  expect(requested[0]).toBe('/v1/admin/insights?appId=myapp&platform=ios&channel=production&days=14')
})

// Answers that devices ignored (protocol v2) get their own column beside the failure reasons, only for a release that
// has some. The other snapshots above are unchanged.
const REJECTED_ROWS: InsightsRow[] = [
  row('r3', '2026-12-02', 'applied', 30),
  row('r3', '2026-12-02', 'failed', 2, 'load_error'),
  row('r3', '2026-12-02', 'answer_rejected', 4, 'unsigned'),
  row('r3', '2026-12-02', 'answer_rejected', 1, 'bad_statement'),
  row('r3', '2026-12-03', 'answer_rejected', 7, 'old_statement'),
  row('r3', '2026-12-03', 'active', 20),
  row('r2', '2026-12-03', 'applied', 5),
  row(EMB_IOS, '2026-12-03', 'active', 50),
]

test('text output lists answer_rejected reasons beside the failure reasons', async () => {
  expect(await run(['--platform', 'ios', '--days', '14'], { ios: REJECTED_ROWS })).toMatchSnapshot()
})

test('--json output carries the answer_rejected rows as they are', async () => {
  const out = JSON.parse(await run(['--json', '--platform', 'ios', '--days', '14'], { ios: REJECTED_ROWS }))
  expect(out.platforms[0].rows.filter((r: InsightsRow) => r.event === 'answer_rejected')).toHaveLength(3)
})

// A 0.4 server labels every release row and gives the embedded bundle null. A block is headed `ios v2 <id>`; the
// embedded bundle keeps its id. The snapshots above have no labels and print as they always did.
const LABELS: Record<string, number | null> = { r2: 2, r1: 1, [EMB_IOS]: null }
const LABELLED_ROWS: InsightsRow[] = IOS_ROWS.map((r) => ({ ...r, label: LABELS[r.releaseId] ?? null }))

test('text output heads each labelled release with its platform and label', async () => {
  expect(await run(['--platform', 'ios', '--days', '14'], { ios: LABELLED_ROWS })).toMatchSnapshot()
})

test('text output for both platforms keeps the platform header over the labelled heads', async () => {
  const text = await run(['--days', '14'], { ios: LABELLED_ROWS, android: ANDROID_ROWS })
  expect(text).toMatchSnapshot()
})

test('--json output carries the label on every row, and the release summaries are as before', async () => {
  expect(await run(['--json', '--platform', 'ios', '--days', '14'], { ios: LABELLED_ROWS })).toMatchSnapshot()
})
