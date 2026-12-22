import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { chmod, mkdir, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { commandHelp, parseCommand, topLevelHelp } from '../src/args'
import { realCliDeps, runCli, type CliDeps } from '../src/cli'
import { readCredential, writeTorqConfig } from '../src/config'
import { makeApp, makeContext } from './helpers'

const PAT = 'torq_pat_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG'
const ADMIN = 'admin-token-value-1234567890'

interface Call {
  method: string
  path: string
  authorization: string | null
}

describe('torq login and torq logout', () => {
  let server: ReturnType<typeof Bun.serve>
  let calls: Call[] = []
  let answer: (call: Call) => Response = () => new Response('unexpected', { status: 500 })
  let opened: string[] = []
  let openFails = false
  const deps: CliDeps = {
    ...realCliDeps,
    open: async (url) => {
      if (openFails) throw new Error('no browser')
      opened.push(url)
    },
  }

  const me = (member: { id: string; name: string; role: string } | null) =>
    Response.json({ member, deployment: { name: 'Acme', version: '1', schema: 1 }, checks: {}, thresholds: [] })
  const unauthorized = () =>
    Response.json({ error: 'unauthorized', message: 'sign in, or send a valid token' }, { status: 401 })

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      fetch(request) {
        const call = {
          method: request.method,
          path: new URL(request.url).pathname,
          authorization: request.headers.get('authorization'),
        }
        calls.push(call)
        return answer(call)
      },
    })
  })
  afterAll(() => server.stop(true))

  /** An app folder whose torq.json points at the fake console. */
  async function app(options: { gitignore?: string | null; console?: string | null } = {}): Promise<string> {
    const root = await makeApp({ name: 'MyApp' })
    const consoleUrl = options.console === undefined ? `http://localhost:${server.port}` : options.console
    await writeTorqConfig(root, {
      appId: 'myapp',
      channel: 'production',
      server: null,
      workerName: 'torq',
      ...(consoleUrl ? { console: consoleUrl } : {}),
    })
    if (options.gitignore !== null) await writeFile(join(root, '.gitignore'), options.gitignore ?? '.torq/\n')
    return root
  }

  const tokenPath = (root: string) => join(root, '.torq/token')
  const exists = (path: string) => Bun.file(path).exists()

  async function run(
    root: string,
    argv: string[],
    input: { env?: Record<string, string>; stdin?: string; secret?: string | string[] } = {},
  ) {
    calls = []
    opened = []
    const { ctx, lines } = makeContext(root, input.env ?? {}, input.stdin, input.secret)
    const errors: string[] = []
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')))
    try {
      const code = await runCli(argv, ctx, deps)
      return { code, out: lines.join('\n'), err: errors.join('\n') }
    } finally {
      spy.mockRestore()
    }
  }

  /** The command's own words never hold the token, whatever happened. */
  const showsNoToken = (result: { out: string; err: string }, ...secrets: string[]) => {
    for (const secret of secrets) {
      expect(result.out).not.toContain(secret)
      expect(result.err).not.toContain(secret)
    }
  }

  describe('login', () => {
    test('opens the console’s token page, reads a hidden token, checks it, and saves it owner-only', async () => {
      const root = await app()
      answer = () => me({ id: 'u1', name: 'Ada', role: 'releaser' })
      const result = await run(root, ['login'], { secret: `  ${PAT}\n` })
      expect(result.code).toBe(0)
      expect(opened).toEqual([`http://localhost:${server.port}/settings/tokens`])
      expect(calls).toEqual([{ method: 'GET', path: '/v1/dash/me', authorization: `Bearer ${PAT}` }])
      expect(await Bun.file(tokenPath(root)).text()).toBe(`${PAT}\n`)
      expect((await stat(tokenPath(root))).mode & 0o777).toBe(0o600)
      expect(result.out).toContain('Signed in as Ada (releaser)')
      showsNoToken(result, PAT)
    })

    test('prints the address when no browser opens, and carries on', async () => {
      const root = await app()
      answer = () => me({ id: 'u1', name: 'Ada', role: 'viewer' })
      openFails = true
      try {
        const result = await run(root, ['login'], { secret: PAT })
        expect(result.code).toBe(0)
        expect(result.out).toContain(
          `Could not open a browser. Open http://localhost:${server.port}/settings/tokens yourself.`,
        )
        expect(await exists(tokenPath(root))).toBe(true)
      } finally {
        openFails = false
      }
    })

    test('says to pipe the token in where there is no terminal', async () => {
      const root = await app()
      // The fake's error holds what the command says to do instead.
      const result = await run(root, ['login'], { secret: [] })
      expect(result.code).toBe(1)
      expect(result.err).toContain('Pipe the token in instead, for example: pbpaste | torq login --token-stdin')
    })

    test('--token-stdin reads standard input, opens no browser and shows no prompt', async () => {
      const root = await app()
      answer = () => me({ id: 'u1', name: 'Ada', role: 'owner' })
      // `secret` is left out, so the context's prompt rejects if the command asks for it.
      const result = await run(root, ['login', '--token-stdin'], { stdin: `${PAT}\n` })
      expect(result.code).toBe(0)
      expect(opened).toEqual([])
      expect(calls[0]?.authorization).toBe(`Bearer ${PAT}`)
      expect(await Bun.file(tokenPath(root)).text()).toBe(`${PAT}\n`)
      showsNoToken(result, PAT)
    })

    test('a token the console refuses is rejected and nothing is written', async () => {
      const root = await app({ gitignore: null })
      answer = unauthorized
      for (const argv of [['login'], ['login', '--token-stdin']]) {
        const result = await run(root, argv, { secret: PAT, stdin: PAT })
        expect(result.code).toBe(1)
        expect(result.err).toContain('the console did not accept that token')
        expect(result.err).toContain('Nothing was saved')
        showsNoToken(result, PAT)
      }
      // Not the token, not the folder, not a .gitignore.
      expect(await exists(join(root, '.torq'))).toBe(false)
      expect(await exists(join(root, '.gitignore'))).toBe(false)
    })

    test('an empty or malformed entry is rejected before anything is sent', async () => {
      const root = await app()
      answer = () => me({ id: 'u1', name: 'Ada', role: 'viewer' })
      for (const secret of ['', '   ', 'two words', 'tab\there', 'é'.repeat(5), 'x'.repeat(513)]) {
        const result = await run(root, ['login'], { secret })
        expect(result.code, JSON.stringify(secret)).toBe(1)
        expect(result.err).toContain('Nothing was saved')
        expect(calls, JSON.stringify(secret)).toEqual([])
      }
      expect(await exists(tokenPath(root))).toBe(false)
    })

    test('an unreachable console or a server error saves nothing', async () => {
      const down = await app({ console: 'http://localhost:1' })
      const unreachable = await run(down, ['login'], { secret: PAT })
      expect(unreachable.code).toBe(1)
      expect(unreachable.err).toContain('could not reach http://localhost:1')
      expect(unreachable.err).toContain('Nothing was saved')
      expect(await exists(tokenPath(down))).toBe(false)

      const root = await app()
      answer = () => Response.json({ error: 'internal', message: 'try later' }, { status: 500 })
      const failed = await run(root, ['login'], { secret: PAT })
      expect(failed.code).toBe(1)
      expect(failed.err).toContain('server answered 500')
      expect(failed.err).toContain('Nothing was saved')
      expect(await exists(tokenPath(root))).toBe(false)
    })

    test('the admin token or a service token, which belong to no member, are refused', async () => {
      const root = await app()
      answer = () => me(null)
      for (const token of [ADMIN, 'torq_svc_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG']) {
        const result = await run(root, ['login', '--token-stdin'], { stdin: token })
        expect(result.code).toBe(1)
        expect(result.err).toContain('belongs to no member')
        expect(result.err).toContain('Nothing was saved')
        showsNoToken(result, token)
      }
      expect(await exists(tokenPath(root))).toBe(false)
    })

    test('replaces an older token file, even one with wider permissions, and leaves no temporary file', async () => {
      const root = await app()
      await mkdir(join(root, '.torq'))
      await writeFile(tokenPath(root), 'old-token\n')
      await chmod(tokenPath(root), 0o644)
      answer = () => me({ id: 'u1', name: 'Ada', role: 'viewer' })
      const result = await run(root, ['login', '--token-stdin'], { stdin: PAT })
      expect(result.code).toBe(0)
      expect(await Bun.file(tokenPath(root)).text()).toBe(`${PAT}\n`)
      expect((await stat(tokenPath(root))).mode & 0o777).toBe(0o600)
      expect(await readdir(join(root, '.torq'))).toEqual(['token'])
      expect(result.out).toContain('replaces the token saved before')
      showsNoToken(result, PAT, 'old-token')
    })

    test('makes sure .torq/ is git-ignored, and says so only when it had to add it', async () => {
      answer = () => me({ id: 'u1', name: 'Ada', role: 'viewer' })
      const missing = await app({ gitignore: 'node_modules' })
      const added = await run(missing, ['login', '--token-stdin'], { stdin: PAT })
      expect(await Bun.file(join(missing, '.gitignore')).text()).toBe('node_modules\n.torq/\n')
      expect(added.out).toContain('Added .torq/ to .gitignore')

      const present = await app({ gitignore: 'node_modules\n.torq\n' })
      const kept = await run(present, ['login', '--token-stdin'], { stdin: PAT })
      expect(await Bun.file(join(present, '.gitignore')).text()).toBe('node_modules\n.torq\n')
      expect(kept.out).not.toContain('.gitignore')
    })

    test('says that TORQ_TOKEN still wins over the saved token', async () => {
      const root = await app()
      answer = () => me({ id: 'u1', name: 'Ada', role: 'viewer' })
      const result = await run(root, ['login', '--token-stdin'], { stdin: PAT, env: { TORQ_TOKEN: 'ci-token' } })
      expect(result.out).toContain('TORQ_TOKEN is set in your environment')
      showsNoToken(result, 'ci-token')
    })

    test('needs a console in torq.json, and never takes the token as an argument', async () => {
      const root = await app({ console: null })
      const none = await run(root, ['login'], { secret: PAT })
      expect(none.code).toBe(1)
      expect(none.err).toContain('torq.json has no console yet')

      const typed = await run(root, ['login', PAT])
      expect(typed.code).toBe(1)
      expect(typed.err).toContain('--token-stdin')
      showsNoToken(typed, PAT)
      const flagged = await run(root, ['login', `--token=${PAT}`])
      expect(flagged.code).toBe(1)
      showsNoToken(flagged, PAT)
    })

    test('the token it saves is the one every command sends first, after TORQ_TOKEN', async () => {
      const root = await app()
      answer = () => me({ id: 'u1', name: 'Ada', role: 'viewer' })
      await mkdir(join(root, '.torq'), { recursive: true })
      await writeFile(join(root, '.torq/admin-token'), `${ADMIN}\n`)
      await run(root, ['login', '--token-stdin'], { stdin: PAT })
      const credential = (env: Record<string, string>) => readCredential(root, makeContext(root, env).ctx)
      expect(await credential({ TORQ_ADMIN_TOKEN: 'env-admin' })).toBe(PAT)
      expect(await credential({ TORQ_TOKEN: 'env-token' })).toBe('env-token')
    })
  })

  describe('logout', () => {
    async function signedIn(options: { console?: string | null } = {}): Promise<string> {
      const root = await app(options)
      await mkdir(join(root, '.torq'), { recursive: true })
      await writeFile(tokenPath(root), `${PAT}\n`, { mode: 0o600 })
      return root
    }

    test('revokes the saved token with DELETE /v1/dash/tokens/self and deletes the file', async () => {
      const root = await signedIn()
      answer = () => Response.json({ ok: true })
      const result = await run(root, ['logout'])
      expect(result.code).toBe(0)
      expect(calls).toEqual([{ method: 'DELETE', path: '/v1/dash/tokens/self', authorization: `Bearer ${PAT}` }])
      expect(await exists(tokenPath(root))).toBe(false)
      expect(result.out).toBe('Revoked the token and deleted .torq/token.')
      showsNoToken(result, PAT)
    })

    test('sends the saved token, not TORQ_TOKEN, and says the variable is left alone', async () => {
      const root = await signedIn()
      answer = () => Response.json({ ok: true })
      const result = await run(root, ['logout'], { env: { TORQ_TOKEN: 'ci-token', TORQ_ADMIN_TOKEN: ADMIN } })
      expect(calls[0]?.authorization).toBe(`Bearer ${PAT}`)
      expect(result.out).toContain('TORQ_TOKEN is set in your environment')
      showsNoToken(result, 'ci-token', ADMIN, PAT)
    })

    test('a token the console no longer accepts has nothing left to revoke: the file is deleted', async () => {
      const root = await signedIn()
      answer = unauthorized
      const result = await run(root, ['logout'])
      expect(result.code).toBe(0)
      expect(result.out).toContain('no longer accepts this token')
      expect(await exists(tokenPath(root))).toBe(false)
      showsNoToken(result, PAT)
    })

    test('an unreachable console keeps the file, because the token may still work', async () => {
      const root = await signedIn({ console: 'http://localhost:1' })
      const result = await run(root, ['logout'])
      expect(result.code).toBe(1)
      expect(result.err).toContain('could not reach http://localhost:1')
      expect(result.err).toContain('The token was not revoked, so .torq/token is kept')
      expect(await Bun.file(tokenPath(root)).text()).toBe(`${PAT}\n`)
      showsNoToken(result, PAT)
    })

    test('a server error or a refusal keeps the file too', async () => {
      for (const status of [403, 429, 500, 503]) {
        const root = await signedIn()
        answer = () => Response.json({ error: 'forbidden', message: 'no' }, { status })
        const result = await run(root, ['logout'])
        expect(result.code, String(status)).toBe(1)
        expect(result.err).toContain(`server answered ${status}`)
        expect(result.err).toContain('.torq/token is kept')
        expect(await exists(tokenPath(root)), String(status)).toBe(true)
        showsNoToken(result, PAT)
      }
    })

    test('with no saved token it says so, sends nothing, and leaves TORQ_TOKEN alone', async () => {
      const root = await app()
      const result = await run(root, ['logout'], { env: { TORQ_TOKEN: 'ci-token' } })
      expect(result.code).toBe(0)
      expect(calls).toEqual([])
      expect(result.out).toContain('Not signed in')
      expect(result.out).toContain('TORQ_TOKEN is set in your environment')

      await mkdir(join(root, '.torq'), { recursive: true })
      await writeFile(tokenPath(root), '  \n')
      expect((await run(root, ['logout'])).code).toBe(0)
      expect(calls).toEqual([])
      expect(await exists(tokenPath(root))).toBe(false)
    })

    test('needs a console in torq.json, and keeps the file without one', async () => {
      const root = await signedIn({ console: null })
      const result = await run(root, ['logout'])
      expect(result.code).toBe(1)
      expect(result.err).toContain('torq.json has no console yet')
      expect(await exists(tokenPath(root))).toBe(true)
    })

    test('login then logout leaves the folder as it was, and a second logout is harmless', async () => {
      const root = await app()
      answer = (call) =>
        call.path === '/v1/dash/me' ? me({ id: 'u1', name: 'Ada', role: 'viewer' }) : Response.json({ ok: true })
      expect((await run(root, ['login', '--token-stdin'], { stdin: PAT })).code).toBe(0)
      expect((await run(root, ['logout'])).code).toBe(0)
      expect(await exists(tokenPath(root))).toBe(false)
      const again = await run(root, ['logout'])
      expect(again.code).toBe(0)
      expect(calls).toEqual([])
    })
  })

  describe('in args', () => {
    test('are listed, and take only their own options', () => {
      const top = topLevelHelp()
      expect(top).toContain('login')
      expect(top).toContain('logout')
      expect(parseCommand(['login'])).toMatchObject({ command: 'login', subcommand: null, help: false })
      expect(parseCommand(['login', '--token-stdin'])).toMatchObject({ values: { 'token-stdin': true } })
      expect(parseCommand(['logout'])).toMatchObject({ command: 'logout', help: false })
      expect(() => parseCommand(['logout', '--token-stdin'])).toThrow(/Usage: torq logout/)
      expect(commandHelp('login')).toContain('torq login [--token-stdin]')
      expect(parseCommand(['login', '--help'])).toMatchObject({ help: true })
    })

    test('a token typed as an argument is refused without being repeated', () => {
      for (const argv of [
        ['login', PAT],
        ['login', `--token=${PAT}`],
        ['login', '--token-stdin', PAT],
      ]) {
        let message = ''
        try {
          parseCommand(argv)
        } catch (error) {
          message = error instanceof Error ? error.message : String(error)
        }
        expect(message).toContain('--token-stdin')
        expect(message).not.toContain(PAT)
      }
    })
  })
})
