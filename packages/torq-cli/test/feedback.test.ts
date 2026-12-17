import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { commandHelp, parseCommand } from '../src/args'
import { realCliDeps, runCli } from '../src/cli'
import { writeTorqConfig } from '../src/config'
import { makeApp, makeContext } from './helpers'

const ADMIN = 'admin-token-value-1234567890'

const item = (number: number, title: string, state = 'open') => ({
  appId: 'myapp',
  number,
  kind: 'feedback',
  severity: 'info',
  platform: 'ios',
  channel: 'production',
  releaseId: null,
  state,
  title,
  detail: null,
  firstAt: `2026-12-0${number}T10:00:00.000Z`,
  lastAt: `2026-12-0${number}T10:00:00.000Z`,
  quietUntil: null,
  autoPausedAt: null,
  assignee: null,
  assigneeName: null,
  actedBy: null,
  actedAt: null,
})

const feedback = {
  installId: 'install-1',
  platform: 'ios',
  channel: 'production',
  binaryVersion: '1.2.0',
  updateId: null,
  message: 'The save button does nothing\nsecond line',
  email: 'a@example.com',
  screen: 'Settings',
  locale: 'en-GB',
  os: 'iOS 19.2',
  model: 'iPhone17,1',
  hasScreenshot: true,
  screenshotBytes: 2048,
  createdAt: '2026-12-02T10:00:00.000Z',
}

describe('torq feedback', () => {
  let server: ReturnType<typeof Bun.serve>
  let calls: { method: string; url: string; authorization: string | null }[] = []
  let answer: (url: URL, method: string) => Response = () => Response.json({})
  let root: string

  beforeAll(async () => {
    server = Bun.serve({
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        calls.push({
          method: request.method,
          url: url.pathname + url.search,
          authorization: request.headers.get('authorization'),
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

  test('parses each subcommand with its own options and positionals', () => {
    expect(parseCommand(['feedback', 'list', '--json', '--app', 'x'])).toMatchObject({
      subcommand: 'list',
      values: { json: true, app: 'x' },
    })
    expect(parseCommand(['feedback', 'show', '3'])).toMatchObject({ subcommand: 'show', positionals: ['3'] })
    expect(parseCommand(['feedback', 'export', '3'])).toMatchObject({ subcommand: 'export', positionals: ['3'] })
    expect(parseCommand(['feedback', 'erase', '--install', 'abc'])).toMatchObject({ values: { install: 'abc' } })
    expect(() => parseCommand(['feedback', 'show'])).toThrow(/Usage: torq feedback show/)
    expect(() => parseCommand(['feedback', 'nope'])).toThrow(/unknown subcommand "nope"/)
    expect(commandHelp('feedback')).toContain('erase')
    expect(commandHelp('feedback', 'erase')).toContain('can not be undone')
  })

  test("list asks for this app's reports and prints a table", async () => {
    calls = []
    answer = () => Response.json({ items: [item(2, 'The save button does nothing'), item(1, 'Love it', 'resolved')] })
    const result = await run(['feedback', 'list'])
    expect(result.code).toBe(0)
    expect(calls).toEqual([
      { method: 'GET', url: '/v1/dash/items?kind=feedback&appId=myapp&limit=100', authorization: `Bearer ${ADMIN}` },
    ])
    expect(result.out).toBe(
      [
        '#  STATE     DATE        MESSAGE',
        '2  open      2026-12-02  The save button does nothing',
        '1  resolved  2026-12-01  Love it',
      ].join('\n'),
    )
  })

  test('list takes --app and --state, prints --json as it came, and says when there is nothing', async () => {
    calls = []
    answer = () => Response.json({ items: [] })
    expect((await run(['feedback', 'list', '--app', 'other', '--state', 'open'])).out).toBe('No feedback yet.')
    expect(calls[0]?.url).toBe('/v1/dash/items?kind=feedback&appId=other&limit=100&state=open')
    expect(JSON.parse((await run(['feedback', 'list', '--json'])).out)).toEqual({ items: [] })
    const bad = await run(['feedback', 'list', '--state', 'nope'])
    expect(bad.code).toBe(1)
    expect(bad.err).toContain('--state must be one of')
  })

  /** A server that pages like the console's: newest first, 100 at most, `nextBefore` on a full page. */
  const pager = (total: number) => (url: URL) => {
    const limit = Number(url.searchParams.get('limit'))
    const before = url.searchParams.has('before') ? Number(url.searchParams.get('before')) : total + 1
    const ids = Array.from({ length: Math.min(limit, before - 1) }, (_, i) => before - 1 - i)
    const last = ids[ids.length - 1]
    return Response.json({
      items: ids.map((id) => ({ ...item(1, `Report ${id}`), number: id })),
      ...(ids.length === limit && last !== undefined ? { nextBefore: last } : {}),
    })
  }

  test('list follows the cursor: 250 reports come back whole across 3 pages', async () => {
    calls = []
    answer = pager(250)
    const result = await run(['feedback', 'list', '--json'])
    expect(result.code).toBe(0)
    expect(result.err).toBe('')
    const { items } = JSON.parse(result.out) as { items: { number: number }[] }
    expect(items.map((i) => i.number)).toEqual(Array.from({ length: 250 }, (_, i) => 250 - i))
    expect(calls.map((c) => c.url)).toEqual([
      '/v1/dash/items?kind=feedback&appId=myapp&limit=100',
      '/v1/dash/items?kind=feedback&appId=myapp&limit=100&before=151',
      '/v1/dash/items?kind=feedback&appId=myapp&limit=100&before=51',
    ])
  })

  test('list stops at 5,000 reports with one line on stderr, and --json is still JSON', async () => {
    answer = pager(5100)
    const result = await run(['feedback', 'list', '--json'])
    expect(result.code).toBe(0)
    expect(result.err).toBe('warning: only the newest 5,000 items are listed. Narrow the list with --state or --app.')
    const { items } = JSON.parse(result.out) as { items: unknown[] }
    expect(items).toHaveLength(5000)
  })

  test('show prints the message, the device and the thread', async () => {
    calls = []
    answer = () =>
      Response.json({
        item: item(2, 'The save button does nothing'),
        feedback,
        messages: [
          {
            id: 1,
            author: 'app-user',
            authorName: null,
            body: 'The save button does nothing',
            at: '2026-12-02T10:00:00.000Z',
          },
          { id: 2, author: 'user:u1', authorName: 'Sam', body: 'Thanks, fixing it', at: '2026-12-02T11:00:00.000Z' },
        ],
        tags: ['bug'],
      })
    const result = await run(['feedback', 'show', '2'])
    expect(calls[0]?.url).toBe('/v1/dash/items/myapp/2')
    expect(result.out).toContain('#2  open')
    expect(result.out).toContain('Tags: bug')
    expect(result.out).toContain('second line')
    expect(result.out).toContain('Install:    install-1')
    expect(result.out).toContain('Update:     embedded bundle')
    expect(result.out).toContain('Device:     iPhone17,1')
    expect(result.out).toContain('Screenshot: 2048 bytes, in the console')
    expect(result.out).toContain('app user: The save button does nothing')
    expect(result.out).toContain('Sam: Thanks, fixing it')
  })

  test('show and list strip control codes a device put in its text', async () => {
    const evil = { ...feedback, message: 'hi\u001b]52;c;AAAA\u0007\u001b[2Kthere\nsecond', screen: 'A\u009bB' }
    answer = () => Response.json({ item: item(2, 'x\u001b[31mred'), feedback: evil, messages: [], tags: [] })
    const shown = await run(['feedback', 'show', '2'])
    expect(shown.out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/)
    expect(shown.out).toContain('hi?]52;c;AAAA??[2Kthere\nsecond')
    answer = () => Response.json({ items: [item(2, 'x\u001b[31mred\nrow')] })
    const listed = await run(['feedback', 'list'])
    expect(listed.out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/)
    expect(listed.out.split('\n')).toHaveLength(2)
  })

  test('show refuses an item that is not feedback, and a number that is not one', async () => {
    answer = () => Response.json({ item: item(3, 'Failure rate'), tags: [] })
    const notFeedback = await run(['feedback', 'show', '3'])
    expect(notFeedback.code).toBe(1)
    expect(notFeedback.err).toContain('#3 is not a feedback report')
    calls = []
    const bad = await run(['feedback', 'show', 'abc'])
    expect(bad.err).toContain('"abc" is not a report number')
    expect(calls).toEqual([])
  })

  test('export prints the JSON the console sent', async () => {
    const body = {
      item: item(2, 'x'),
      feedback,
      messages: [],
      tags: [],
      screenshotUrl: 'https://c/v1/dash/items/myapp/2/screenshot',
    }
    answer = () => Response.json(body)
    calls = []
    const result = await run(['feedback', 'export', '2'])
    expect(calls[0]?.url).toBe('/v1/dash/feedback/myapp/2/export')
    expect(JSON.parse(result.out)).toEqual(body)
  })

  test('erase deletes an install, repeats while a request hit its cap, and says what it did', async () => {
    calls = []
    const sizes = [5000, 120]
    answer = () => Response.json({ erased: sizes.shift() ?? 0 })
    const result = await run(['feedback', 'erase', '--install', 'install 1'])
    expect(result.out).toBe('Erased 5120 reports from install install 1 in myapp, with their threads and screenshots.')
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'DELETE /v1/dash/feedback?appId=myapp&installId=install+1',
      'DELETE /v1/dash/feedback?appId=myapp&installId=install+1',
    ])
    answer = () => Response.json({ erased: 0 })
    expect((await run(['feedback', 'erase', '--install', 'gone'])).out).toBe('No reports from install gone in myapp.')
    answer = () => Response.json({ erased: 1 })
    expect((await run(['feedback', 'erase', '--install', 'one'])).out).toContain('Erased 1 report from')
  })

  test('erase without --install sends nothing, and a refusal is one line', async () => {
    calls = []
    const missing = await run(['feedback', 'erase'])
    expect(missing.code).toBe(1)
    expect(missing.err).toContain('needs --install <id>')
    expect(calls).toEqual([])
    answer = () => Response.json({ error: 'forbidden', message: 'only the owner can do this' }, { status: 403 })
    const denied = await run(['feedback', 'erase', '--install', 'x'])
    expect(denied.err).toBe('torq: server answered 403 (forbidden: only the owner can do this)')
  })
})
