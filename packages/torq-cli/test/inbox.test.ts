import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { commandHelp, parseCommand } from '../src/args'
import { realCliDeps, runCli } from '../src/cli'
import { writeTorqConfig } from '../src/config'
import { makeApp, makeContext } from './helpers'

const ADMIN = 'admin-token-value-1234567890'

const item = (appId: string, number: number, title: string, state = 'open', firstAt = '2026-12-05T11:46:00.000Z') => ({
  appId,
  number,
  kind: appId === '*' ? 'server_outdated' : 'failure_rate',
  severity: 'alert',
  platform: appId === '*' ? null : 'ios',
  channel: appId === '*' ? null : 'production',
  releaseId: null,
  state,
  title,
  detail: null,
  firstAt,
  lastAt: firstAt,
  quietUntil: null,
  autoPausedAt: null,
  assignee: null,
  assigneeName: null,
  actedBy: null,
  actedAt: null,
})

describe('torq inbox', () => {
  let server: ReturnType<typeof Bun.serve>
  let calls: { method: string; url: string; authorization: string | null; body: string }[] = []
  let answer: (url: URL, method: string) => Response = () => Response.json({})
  let root: string

  beforeAll(async () => {
    server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        calls.push({
          method: request.method,
          url: url.pathname + url.search,
          authorization: request.headers.get('authorization'),
          body: await request.text(),
        })
        return answer(url, request.method)
      },
    })
    root = await makeApp({ name: 'MyApp' })
    await writeTorqConfig(root, {
      appId: 'myapp',
      channel: 'production',
      server: null,
      workerName: 'torq',
      console: `http://localhost:${server.port}`,
    })
    await mkdir(join(root, '.torq'), { recursive: true })
    await writeFile(join(root, '.torq/admin-token'), `${ADMIN}\n`)
  })
  afterAll(() => server.stop(true))

  async function run(argv: string[]) {
    const { ctx, lines } = makeContext(root, {})
    const errors: string[] = []
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')))
    try {
      const code = await runCli(argv, ctx, realCliDeps)
      return { code, out: lines.join('\n'), err: errors.join('\n') }
    } finally {
      spy.mockRestore()
    }
  }

  test('lists with no subcommand, and takes its flags without one', () => {
    expect(parseCommand(['inbox'])).toMatchObject({ subcommand: 'list', values: {}, help: false })
    expect(parseCommand(['inbox', '--state', 'resolved', '--json'])).toMatchObject({
      subcommand: 'list',
      values: { state: 'resolved', json: true },
    })
    expect(parseCommand(['inbox', 'list', '--app', 'x'])).toMatchObject({ subcommand: 'list', values: { app: 'x' } })
    expect(parseCommand(['inbox', 'ack', '12'])).toMatchObject({ subcommand: 'ack', positionals: ['12'] })
    expect(parseCommand(['inbox', 'resolve', '12', '--app', 'x'])).toMatchObject({
      subcommand: 'resolve',
      values: { app: 'x' },
    })
    expect(() => parseCommand(['inbox', 'ack'])).toThrow(/Usage: torq inbox ack/)
    expect(() => parseCommand(['inbox', 'nope'])).toThrow(/unknown subcommand "nope"/)
  })

  test('help names the three commands and the default', () => {
    expect(parseCommand(['help', 'inbox'])).toMatchObject({ subcommand: null, help: true })
    expect(parseCommand(['inbox', '--help'])).toMatchObject({ subcommand: null, help: true })
    expect(commandHelp('inbox')).toContain('ack')
    expect(commandHelp('inbox')).toContain('resolve')
    expect(commandHelp('inbox', 'list')).toContain('--state')
    expect(commandHelp('inbox', 'ack')).toContain('torq inbox ack <n>')
  })

  test('lists what the console lists under Open: open and acknowledged, newest first', async () => {
    calls = []
    answer = (url) =>
      Response.json({
        items:
          url.searchParams.get('state') === 'open'
            ? [
                item('myapp', 12, 'Failure rate is above 5%'),
                item('*', 11, 'The device Worker is out of date', 'open', '2026-12-05T10:00:00.000Z'),
              ]
            : [item('myapp', 7, 'Failure rate is above 5%', 'acknowledged', '2026-12-04T10:00:00.000Z')],
      })
    const result = await run(['inbox'])
    expect(result.code).toBe(0)
    // The two requests go out together, so their order is not fixed.
    expect(calls.map((c) => `${c.method} ${c.url} ${c.authorization}`).sort()).toEqual([
      `GET /v1/dash/items?limit=100&state=acknowledged Bearer ${ADMIN}`,
      `GET /v1/dash/items?limit=100&state=open Bearer ${ADMIN}`,
    ])
    expect(result.out).toBe(
      [
        '#   WHERE                 KIND   STATE         OPENED            TITLE',
        '12  myapp ios/production  alert  open          2026-12-05 11:46  Failure rate is above 5%',
        '11  deployment            alert  open          2026-12-05 10:00  The device Worker is out of date',
        '7   myapp ios/production  alert  acknowledged  2026-12-04 10:00  Failure rate is above 5%',
      ].join('\n'),
    )
  })

  test('--state asks for one state, or all of them, and --app for one app', async () => {
    calls = []
    answer = () => Response.json({ items: [] })
    expect((await run(['inbox', '--state', 'resolved'])).out).toBe('Nothing here.')
    expect(calls.map((c) => c.url)).toEqual(['/v1/dash/items?limit=100&state=resolved'])
    calls = []
    await run(['inbox', '--state', 'all', '--app', 'myapp'])
    expect(calls.map((c) => c.url)).toEqual(['/v1/dash/items?limit=100&appId=myapp'])
    const bad = await run(['inbox', '--state', 'nope'])
    expect(bad.code).toBe(1)
    expect(bad.err).toContain('--state must be one of open, acknowledged, resolved, all')
  })

  test('--json prints the items as they came', async () => {
    const items = [item('myapp', 12, 'Failure rate is above 5%')]
    answer = () => Response.json({ items })
    const result = await run(['inbox', '--state', 'open', '--json'])
    expect(JSON.parse(result.out)).toEqual({ items })
  })

  /** A server that pages like the console's: newest first, 100 at most, `nextBefore` on a full page. */
  const pager =
    (total: number, options: { cursor?: boolean } = {}) =>
    (url: URL) => {
      const limit = Number(url.searchParams.get('limit'))
      const before = url.searchParams.has('before') ? Number(url.searchParams.get('before')) : total + 1
      const ids = Array.from({ length: Math.min(limit, before - 1) }, (_, i) => before - 1 - i)
      const last = ids[ids.length - 1]
      return Response.json({
        items: ids.map((id) => item('myapp', id, `Item ${id}`)),
        ...(options.cursor !== false && ids.length === limit && last !== undefined ? { nextBefore: last } : {}),
      })
    }

  test('follows the cursor: 250 items come back whole across 3 pages', async () => {
    calls = []
    answer = pager(250)
    const result = await run(['inbox', '--state', 'open', '--json'])
    expect(result.code).toBe(0)
    expect(result.err).toBe('')
    const { items } = JSON.parse(result.out) as { items: { number: number }[] }
    expect(items.map((i) => i.number)).toEqual(Array.from({ length: 250 }, (_, i) => 250 - i))
    expect(calls.map((c) => c.url)).toEqual([
      '/v1/dash/items?limit=100&state=open',
      '/v1/dash/items?limit=100&state=open&before=151',
      '/v1/dash/items?limit=100&state=open&before=51',
    ])
  })

  test('stops at 5,000 items with one line on stderr, and --json is still JSON', async () => {
    answer = pager(5100)
    const result = await run(['inbox', '--state', 'open', '--json'])
    expect(result.code).toBe(0)
    expect(result.err).toBe('warning: only the newest 5,000 items are listed. Narrow the list with --state or --app.')
    const { items } = JSON.parse(result.out) as { items: { number: number }[] }
    expect(items).toHaveLength(5000)
    expect(items[0]?.number).toBe(5100)
  })

  test('exactly 5,000 items is not cut', async () => {
    answer = pager(5000)
    const result = await run(['inbox', '--state', 'open', '--json'])
    expect((JSON.parse(result.out) as { items: unknown[] }).items).toHaveLength(5000)
    expect(result.err).toBe('')
  })

  test('a server without the cursor that sends a full page: one notice, the page still listed', async () => {
    answer = pager(250, { cursor: false })
    const result = await run(['inbox'])
    expect(result.code).toBe(0)
    expect(result.err.split('\n')).toEqual([
      "warning: only the newest 100 items are listed, and this console's server cannot page further. Run `torq deploy` to update it.",
    ])
    expect(result.out.split('\n')).toHaveLength(1 + 200)
  })

  test('ack and resolve set the state, in the app from torq.json or --app', async () => {
    calls = []
    answer = () => Response.json({ item: item('myapp', 12, 'x', 'acknowledged'), tags: [] })
    const ack = await run(['inbox', 'ack', '12'])
    expect(ack.out).toBe('Acknowledged #12 in myapp.')
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: '/v1/dash/items/myapp/12',
      authorization: `Bearer ${ADMIN}`,
      body: JSON.stringify({ state: 'acknowledged' }),
    })
    calls = []
    const resolved = await run(['inbox', 'resolve', '#3', '--app', '*'])
    expect(resolved.out).toBe('Resolved #3 in the deployment.')
    expect(calls[0]).toMatchObject({ url: '/v1/dash/items/*/3', body: JSON.stringify({ state: 'resolved' }) })
  })

  test('says so when the item is not there, and when the number is not one', async () => {
    answer = () => Response.json({ error: 'not_found', message: 'no such item' }, { status: 404 })
    const missing = await run(['inbox', 'resolve', '99'])
    expect(missing.code).toBe(1)
    expect(missing.err).toContain('myapp has no item #99')
    calls = []
    const bad = await run(['inbox', 'ack', 'abc'])
    expect(bad.err).toContain('"abc" is not an item number')
    expect(calls).toEqual([])
  })

  test("passes on the server's refusal of a change the lifecycle does not allow", async () => {
    answer = () =>
      Response.json(
        { error: 'conflict', message: 'an item that is resolved cannot be set to acknowledged' },
        { status: 409 },
      )
    const result = await run(['inbox', 'ack', '3'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('resolved cannot be set to acknowledged')
  })
})
