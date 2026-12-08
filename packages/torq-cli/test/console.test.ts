import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { commandHelp, parseCommand } from '../src/args'
import { realCliDeps, runCli, type CliDeps } from '../src/cli'
import { readAdminTokenOnly, readCredential, writeTorqConfig } from '../src/config'
import { makeApp, makeContext } from './helpers'

const ADMIN = 'admin-token-value-1234567890'
const PERSONAL = 'personal-token-value-abcdef'

async function withTokens(root: string, files: { token?: string; admin?: string }): Promise<void> {
  await mkdir(join(root, '.torq'), { recursive: true })
  if (files.token) await writeFile(join(root, '.torq/token'), `${files.token}\n`)
  if (files.admin) await writeFile(join(root, '.torq/admin-token'), `${files.admin}\n`)
}

describe('the credential order', () => {
  test('TORQ_TOKEN, then .torq/token, then TORQ_ADMIN_TOKEN, then .torq/admin-token', async () => {
    const root = await makeApp()
    await withTokens(root, { token: 'file-token', admin: 'file-admin' })
    const at = (env: Record<string, string>) => readCredential(root, makeContext(root, env).ctx)
    expect(await at({ TORQ_TOKEN: 'env-token', TORQ_ADMIN_TOKEN: 'env-admin' })).toBe('env-token')
    expect(await at({ TORQ_ADMIN_TOKEN: 'env-admin' })).toBe('file-token')
    const noToken = await makeApp()
    await withTokens(noToken, { admin: 'file-admin' })
    const without = (env: Record<string, string>) => readCredential(noToken, makeContext(noToken, env).ctx)
    expect(await without({ TORQ_ADMIN_TOKEN: 'env-admin' })).toBe('env-admin')
    expect(await without({})).toBe('file-admin')
  })

  test('blank values are skipped, and nothing at all is an error that names the fix', async () => {
    const root = await makeApp()
    await withTokens(root, { token: '  ', admin: 'file-admin' })
    expect(await readCredential(root, makeContext(root, { TORQ_TOKEN: ' ', TORQ_ADMIN_TOKEN: '' }).ctx)).toBe(
      'file-admin',
    )
    const empty = await makeApp()
    await expect(readCredential(empty, makeContext(empty).ctx)).rejects.toThrow(/no admin token/)
  })

  test('readAdminTokenOnly never returns a personal or service token', async () => {
    const root = await makeApp()
    await withTokens(root, { token: 'file-token', admin: 'file-admin' })
    expect(await readAdminTokenOnly(root, makeContext(root, { TORQ_TOKEN: 'env-token' }).ctx)).toBe('file-admin')
    expect(await readAdminTokenOnly(root, makeContext(root, { TORQ_ADMIN_TOKEN: 'env-admin' }).ctx)).toBe('env-admin')
    const onlyPersonal = await makeApp()
    await withTokens(onlyPersonal, { token: 'file-token' })
    await expect(readAdminTokenOnly(onlyPersonal, makeContext(onlyPersonal, { TORQ_TOKEN: 'x' }).ctx)).rejects.toThrow(
      /no admin token/,
    )
  })
})

describe('subcommands in args', () => {
  test('parse a subcommand with its own options', () => {
    expect(parseCommand(['console', 'claim'])).toMatchObject({ command: 'console', subcommand: 'claim', help: false })
    expect(parseCommand(['console', 'open', '--print'])).toMatchObject({ subcommand: 'open', values: { print: true } })
  })

  test('an option belongs to its subcommand alone', () => {
    expect(() => parseCommand(['console', 'claim', '--print'])).toThrow(/Usage: torq console claim/)
    expect(() => parseCommand(['console', 'claim', 'extra'])).toThrow(/Usage: torq console claim/)
  })

  test('a missing or unknown subcommand', () => {
    expect(() => parseCommand(['console', 'nope'])).toThrow(/unknown subcommand "nope"/)
    expect(parseCommand(['console'])).toMatchObject({ command: 'console', subcommand: null, help: true })
  })

  test('help lists the subcommands, and `torq help <command>` is the same as --help', () => {
    const help = commandHelp('console')
    for (const word of ['claim', 'recover', 'open']) expect(help).toContain(word)
    expect(parseCommand(['help', 'console'])).toMatchObject({ command: 'console', subcommand: null, help: true })
    expect(parseCommand(['console', '--help'])).toMatchObject({ command: 'console', help: true })
    expect(parseCommand(['help', 'console', 'open'])).toMatchObject({ subcommand: 'open', help: true })
    expect(commandHelp('console', 'open')).toContain('torq console open [--print]')
    expect(parseCommand(['help'])).toMatchObject({ command: null, help: true })
  })

  test('a command without subcommands is unchanged', () => {
    expect(parseCommand(['rollout', 'abc', '--stop'])).toMatchObject({ command: 'rollout', subcommand: null })
    expect(commandHelp('rollback')).toBe(
      'Roll devices back to an earlier release or to the embedded bundle\n\nUsage: torq rollback --platform ios|android [--channel <c>] [--to <releaseId|vN> | --embedded]',
    )
  })
})

describe('torq console', () => {
  let server: ReturnType<typeof Bun.serve>
  let calls: { method: string; path: string; authorization: string | null; body: string }[] = []
  let answer: (path: string) => Response = () => Response.json({ url: 'https://console.example/claim/LINK' })
  let root: string
  const opened: string[] = []
  const deps: CliDeps = { ...realCliDeps, open: async (url) => void opened.push(url) }

  beforeAll(async () => {
    server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        calls.push({
          method: request.method,
          path: url.pathname,
          authorization: request.headers.get('authorization'),
          body: await request.text(),
        })
        return answer(url.pathname)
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
    await withTokens(root, { admin: ADMIN })
  })
  afterAll(() => server.stop(true))

  /** Runs the command, and returns its exit code, standard output and standard error. */
  async function run(argv: string[], env: Record<string, string> = {}, cwd = root) {
    const { ctx, lines } = makeContext(cwd, env)
    ctx.fetch = globalThis.fetch
    const errors: string[] = []
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')))
    try {
      const code = await runCli(argv, ctx, deps)
      return { code, out: lines.join('\n'), err: errors.join('\n') }
    } finally {
      spy.mockRestore()
    }
  }

  test('claim posts to the console with the admin token and prints the link once', async () => {
    calls = []
    const result = await run(['console', 'claim'])
    expect(result.code).toBe(0)
    expect(calls).toEqual([{ method: 'POST', path: '/v1/dash/claim', authorization: `Bearer ${ADMIN}`, body: '' }])
    expect(result.out.split('https://console.example/claim/LINK')).toHaveLength(2)
    expect(result.out).toContain('15 minutes')
  })

  test('recover posts to /v1/dash/recover', async () => {
    calls = []
    answer = () => Response.json({ url: 'https://console.example/recover/LINK' })
    const result = await run(['console', 'recover'])
    expect(result.code).toBe(0)
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /v1/dash/recover'])
    expect(result.out).toContain('https://console.example/recover/LINK')
  })

  test('they use the admin token even when a personal token is set', async () => {
    calls = []
    await run(['console', 'claim'], { TORQ_TOKEN: PERSONAL, TORQ_ADMIN_TOKEN: 'env-admin' })
    expect(calls[0]?.authorization).toBe('Bearer env-admin')
  })

  test('a claim refused because an owner exists points to recover', async () => {
    answer = () =>
      Response.json({ error: 'conflict', message: 'this deployment already has an owner' }, { status: 409 })
    const result = await run(['console', 'claim'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('already has an owner')
    expect(result.err).toContain('torq console recover')
    // Recover is never answered with that hint.
    const recover = await run(['console', 'recover'])
    expect(recover.err).toContain('server answered 409')
    expect(recover.err).not.toContain('torq console recover')
  })

  test('a bad token and an unreachable console fail on one line', async () => {
    answer = () => Response.json({ error: 'unauthorized', message: 'sign in, or send a valid token' }, { status: 401 })
    const bad = await run(['console', 'claim'])
    expect(bad.code).toBe(1)
    expect(bad.err).toBe('torq: server answered 401 (unauthorized: sign in, or send a valid token)')
    const down = await makeApp()
    await writeTorqConfig(down, {
      appId: 'myapp',
      channel: 'production',
      server: null,
      workerName: 'torq',
      console: 'http://localhost:1',
    })
    await withTokens(down, { admin: ADMIN })
    const unreachable = await run(['console', 'claim'], {}, down)
    expect(unreachable.code).toBe(1)
    expect(unreachable.err).toContain('could not reach http://localhost:1')
  })

  test('no admin token, or no console URL, says what to do', async () => {
    const noToken = await makeApp()
    await writeTorqConfig(noToken, {
      appId: 'myapp',
      channel: 'production',
      server: null,
      workerName: 'torq',
      console: 'http://localhost:1',
    })
    expect((await run(['console', 'claim'], {}, noToken)).err).toContain('no admin token')
    // A personal token is not an admin token.
    expect((await run(['console', 'claim'], { TORQ_TOKEN: PERSONAL }, noToken)).err).toContain('no admin token')
    const noConsole = await makeApp()
    await writeTorqConfig(noConsole, { appId: 'myapp', channel: 'production', server: null, workerName: 'torq' })
    await withTokens(noConsole, { admin: ADMIN })
    for (const sub of ['claim', 'recover', 'open']) {
      const result = await run(['console', sub], {}, noConsole)
      expect(result.code).toBe(1)
      expect(result.err).toContain('torq.json has no console yet')
    }
  })

  test('open prints the console address and opens it, and --print only prints', async () => {
    opened.length = 0
    const result = await run(['console', 'open'])
    expect(result.code).toBe(0)
    expect(result.out).toBe(`http://localhost:${server.port}`)
    expect(opened).toEqual([`http://localhost:${server.port}`])
    await run(['console', 'open', '--print'])
    expect(opened).toHaveLength(1)
  })

  test('no output holds the admin token, a personal token, or the auth secret', async () => {
    const secrets = [ADMIN, PERSONAL, 'env-admin']
    const outputs: string[] = []
    for (const [status, body] of [
      [200, { url: 'https://console.example/claim/LINK' }],
      [409, { error: 'conflict', message: 'owner exists' }],
      [401, { error: 'unauthorized', message: 'no' }],
      [500, { error: 'internal', message: 'boom' }],
    ] as const) {
      answer = () => Response.json(body, { status })
      for (const argv of [
        ['console', 'claim'],
        ['console', 'recover'],
        ['console', 'open', '--print'],
        ['help', 'console'],
      ]) {
        const result = await run(argv, {
          TORQ_TOKEN: PERSONAL,
          TORQ_ADMIN_TOKEN: 'env-admin',
          TORQ_AUTH_SECRET: 'auth-secret-xyz',
        })
        outputs.push(result.out, result.err)
      }
    }
    const everything = outputs.join('\n')
    for (const secret of [...secrets, 'auth-secret-xyz']) expect(everything).not.toContain(secret)
  })
})
