import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { commandHelp, parseCommand } from '../src/args'
import { realCliDeps, runCli } from '../src/cli'
import { writeTorqConfig } from '../src/config'
import { makeApp, makeContext } from './helpers'

const ADMIN = 'admin-token-value-1234567890'
const ID = '3f2c8a52-8f55-4b8b-9a62-0d6f1e7b0c11'

const announcement = (overrides: Record<string, unknown> = {}) => ({
  id: ID,
  appId: 'myapp',
  platform: null,
  channel: null,
  minBinaryVersion: null,
  title: 'Maintenance tonight',
  body: 'Back at 02:00.',
  url: null,
  startsAt: '2026-12-01T10:00:00.000Z',
  endsAt: null,
  createdBy: 'admin-token',
  createdByName: 'Admin token',
  createdAt: '2026-12-01T10:00:00.000Z',
  ...overrides,
})

describe('torq announce', () => {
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

  test('parses each subcommand with its own options and positionals', () => {
    expect(
      parseCommand([
        'announce',
        'create',
        '--title',
        't',
        '--body',
        'b',
        '--url',
        'https://x.test',
        '--platform',
        'ios',
        '--channel',
        'beta',
        '--min-binary',
        '2.3.0/41',
        '--starts',
        '2026-12-24T09:00:00Z',
        '--ends',
        '2026-12-25T09:00:00Z',
        '--app',
        'other',
      ]),
    ).toMatchObject({
      subcommand: 'create',
      values: {
        title: 't',
        body: 'b',
        url: 'https://x.test',
        platform: 'ios',
        channel: 'beta',
        'min-binary': '2.3.0/41',
        starts: '2026-12-24T09:00:00Z',
        ends: '2026-12-25T09:00:00Z',
        app: 'other',
      },
    })
    expect(parseCommand(['announce', 'list', '--ended', '--json'])).toMatchObject({
      subcommand: 'list',
      values: { ended: true, json: true },
    })
    expect(parseCommand(['announce', 'end', ID])).toMatchObject({ subcommand: 'end', positionals: [ID] })
    expect(() => parseCommand(['announce', 'end'])).toThrow(/Usage: torq announce end/)
    expect(() => parseCommand(['announce', 'nope'])).toThrow(/unknown subcommand "nope"/)
    expect(() => parseCommand(['announce', 'create', '--colour', 'red'])).toThrow(/Usage: torq announce create/)
    expect(commandHelp('announce')).toContain('create')
    expect(commandHelp('announce', 'create')).toContain('--min-binary')
  })

  test('create publishes for this app and says who gets it and until when', async () => {
    calls = []
    answer = () => Response.json({ announcement: announcement() })
    const result = await run(['announce', 'create', '--title', 'Maintenance tonight', '--body', 'Back at 02:00.'])
    expect(result.code).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ method: 'POST', url: '/v1/dash/announcements', authorization: `Bearer ${ADMIN}` })
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({
      appId: 'myapp',
      title: 'Maintenance tonight',
      body: 'Back at 02:00.',
    })
    expect(result.out.split('\n')).toEqual([
      `Published announcement ${ID} for myapp: "Maintenance tonight"`,
      'Reaches iOS and Android, every channel, every binary version.',
      'Shows from 2026-12-01T10:00:00.000Z until you end it.',
      `Devices get it with their next launch. End it with \`torq announce end ${ID}\`.`,
    ])
  })

  test('create sends every option it was given, and --app names another app', async () => {
    calls = []
    answer = () =>
      Response.json({
        announcement: announcement({
          appId: 'other',
          platform: 'android',
          channel: 'beta',
          minBinaryVersion: '2.3.0/41',
          endsAt: '2026-12-25T09:00:00.000Z',
        }),
      })
    const result = await run([
      'announce',
      'create',
      '--title',
      't',
      '--body',
      'b',
      '--url',
      'https://example.com/status',
      '--platform',
      'android',
      '--channel',
      'beta',
      '--min-binary',
      '2.3.0/41',
      '--starts',
      '2026-12-24T09:00:00Z',
      '--ends',
      '2026-12-25T09:00:00Z',
      '--app',
      'other',
    ])
    expect(JSON.parse(calls[0]?.body ?? '')).toEqual({
      appId: 'other',
      title: 't',
      body: 'b',
      url: 'https://example.com/status',
      platform: 'android',
      channel: 'beta',
      minBinaryVersion: '2.3.0/41',
      startsAt: '2026-12-24T09:00:00Z',
      endsAt: '2026-12-25T09:00:00Z',
    })
    expect(result.out).toContain('Reaches android, the beta channel, binaries from 2.3.0/41.')
    expect(result.out).toContain('until 2026-12-25T09:00:00.000Z.')
  })

  test('create without a title or a body, or with another platform, sends nothing', async () => {
    calls = []
    const noTitle = await run(['announce', 'create', '--body', 'b'])
    expect(noTitle.code).toBe(1)
    expect(noTitle.err).toContain('needs --title')
    expect((await run(['announce', 'create', '--title', 't'])).err).toContain('needs --body')
    expect((await run(['announce', 'create', '--title', 't', '--body', 'b', '--platform', 'web'])).err).toContain(
      '--platform must be ios or android',
    )
    expect((await run(['announce', 'create', '--title', 't', '--body', 'b', '--url', ''])).err).toContain(
      '--url needs a value',
    )
    expect(calls).toEqual([])
  })

  test("create shows the server's refusal on one line", async () => {
    answer = () =>
      Response.json({ error: 'invalid_request', message: 'title must be 1 to 80 characters' }, { status: 400 })
    const result = await run(['announce', 'create', '--title', 'x'.repeat(81), '--body', 'b'])
    expect(result.code).toBe(1)
    expect(result.err).toBe('torq: server answered 400 (invalid_request: title must be 1 to 80 characters)')
    answer = () => Response.json({ error: 'forbidden', message: 'your role can not do this' }, { status: 403 })
    expect((await run(['announce', 'create', '--title', 't', '--body', 'b'])).err).toContain('server answered 403')
  })

  test('list asks for the current announcements and shows showing and scheduled ones', async () => {
    calls = []
    const future = new Date(Date.now() + 86_400_000).toISOString()
    answer = () =>
      Response.json({
        announcements: [
          announcement({ id: 'b'.repeat(36), title: 'Later', startsAt: future, endsAt: null }),
          announcement({ id: 'a'.repeat(36), title: 'Now', endsAt: '2099-01-01T00:00:00.000Z' }),
        ],
        next: null,
      })
    const result = await run(['announce', 'list'])
    expect(result.code).toBe(0)
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET /v1/dash/announcements?appId=myapp&show=current&limit=100',
    ])
    const [header, later, now] = result.out.split('\n')
    expect(header).toBe(`ID${' '.repeat(34)}  STATUS     STARTS                    ENDS                      TITLE`)
    expect(later).toBe(`${'b'.repeat(36)}  scheduled  ${future}  -                         Later`)
    expect(now).toBe(`${'a'.repeat(36)}  showing    2026-12-01T10:00:00.000Z  2099-01-01T00:00:00.000Z  Now`)
  })

  test('list --ended asks for the ended ones, follows the pages, and says when there are none', async () => {
    calls = []
    const pages = [
      { announcements: [announcement({ id: '1'.repeat(36), endsAt: '2026-12-02T00:00:00.000Z' })], next: 'CURSOR1' },
      { announcements: [announcement({ id: '2'.repeat(36), endsAt: '2026-12-01T12:00:00.000Z' })], next: null },
    ]
    answer = () => Response.json(pages.shift() ?? { announcements: [], next: null })
    const result = await run(['announce', 'list', '--ended'])
    expect(calls.map((c) => c.url)).toEqual([
      '/v1/dash/announcements?appId=myapp&show=ended&limit=100',
      '/v1/dash/announcements?appId=myapp&show=ended&limit=100&before=CURSOR1',
    ])
    expect(result.out).toContain(`${'1'.repeat(36)}  ended`)
    expect(result.out).toContain(`${'2'.repeat(36)}  ended`)
    answer = () => Response.json({ announcements: [], next: null })
    expect((await run(['announce', 'list', '--ended'])).out).toBe('No ended announcements.')
    expect((await run(['announce', 'list'])).out).toBe('No announcements showing or scheduled.')
    expect((await run(['announce', 'list', '--app', 'other'])).code).toBe(0)
    expect(calls[calls.length - 1]?.url).toBe('/v1/dash/announcements?appId=other&show=current&limit=100')
  })

  test('list --json prints what the console sent', async () => {
    const rows = [announcement()]
    answer = () => Response.json({ announcements: rows, next: null })
    expect(JSON.parse((await run(['announce', 'list', '--json'])).out)).toEqual({ announcements: rows })
  })

  test('end stops one announcement and says what it was', async () => {
    calls = []
    answer = () => Response.json({ announcement: announcement({ endsAt: '2026-12-05T10:00:00.000Z' }) })
    const result = await run(['announce', 'end', ID])
    expect(result.code).toBe(0)
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: `/v1/dash/announcements/${ID}/end`,
      authorization: `Bearer ${ADMIN}`,
    })
    expect(result.out).toBe(
      `Ended announcement ${ID}: "Maintenance tonight". Devices stop getting it with their next launch.`,
    )
  })

  test('end explains an announcement that is gone or already over', async () => {
    answer = () => Response.json({ error: 'not_found', message: 'no such announcement' }, { status: 404 })
    const missing = await run(['announce', 'end', 'nope'])
    expect(missing.code).toBe(1)
    expect(missing.err).toBe('torq: no announcement with the id "nope". Run `torq announce list` to see them')
    answer = () => Response.json({ error: 'conflict', message: 'this announcement has already ended' }, { status: 409 })
    expect((await run(['announce', 'end', ID])).err).toBe(`torq: announcement ${ID} has already ended`)
    answer = () => Response.json({ error: 'forbidden', message: 'your role can not do this' }, { status: 403 })
    expect((await run(['announce', 'end', ID])).err).toContain('server answered 403')
  })
})
