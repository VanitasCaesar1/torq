import { describe, expect, spyOn, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { commandHelp, parseCommand } from '../src/args'
import { realCliDeps, runCli, type CliDeps } from '../src/cli'
import type { RunResult, WranglerRunner } from '../src/commands/deploy'
import { makeApp, makeContext } from './helpers'

const KEY = 're_test_0123456789abcdefghijklmnopqrstuv'

interface Call {
  args: string[]
  cwd: string
  stdin: string | undefined
}

/** An app that `torq deploy` has been run in, as far as this command can tell: the console Worker's config exists. */
async function deployedApp(): Promise<string> {
  const root = await makeApp({ name: 'MyApp' })
  await mkdir(join(root, '.torq/console'), { recursive: true })
  await writeFile(join(root, '.torq/console/wrangler.jsonc'), '{}')
  return root
}

function setup(answer: RunResult = { code: 0, stdout: '', stderr: '' }) {
  const calls: Call[] = []
  const wrangler: WranglerRunner = async (args, options) => {
    calls.push({ args, cwd: options.cwd, stdin: options.stdin })
    return answer
  }
  const deps: CliDeps = { ...realCliDeps, wrangler }
  /** Runs the command, and returns its exit code, standard output and standard error. */
  async function run(argv: string[], root: string, stdin?: string) {
    const { ctx, lines } = makeContext(root, {}, stdin)
    const errors: string[] = []
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')))
    try {
      const code = await runCli(argv, ctx, deps)
      return { code, out: lines.join('\n'), err: errors.join('\n') }
    } finally {
      spy.mockRestore()
    }
  }
  return { calls, run }
}

describe('torq console email', () => {
  test('reads the key from standard input and stores it with wrangler secret put on the console Worker', async () => {
    const root = await deployedApp()
    const { calls, run } = setup()
    const result = await run(['console', 'email'], root, `${KEY}\n`)
    expect(result.code).toBe(0)
    expect(calls).toEqual([{ args: ['secret', 'put', 'RESEND_API_KEY'], cwd: join(root, '.torq/console'), stdin: KEY }])
    expect(result.out).toContain('Stored RESEND_API_KEY on the console Worker')
    expect(result.out).toContain('From address')
    expect(result.out + result.err).not.toContain(KEY)
  })

  test('refuses a key given as an argument or an option, without printing it, and calls nothing', async () => {
    const root = await deployedApp()
    const { calls, run } = setup()
    for (const argv of [
      ['console', 'email', KEY],
      ['console', 'email', '--key', KEY],
      ['console', 'email', `--key=${KEY}`],
      ['console', 'email', '--', KEY],
    ]) {
      const result = await run(argv, root, KEY)
      expect(result.code).toBe(1)
      expect(result.err).toContain('torq console email takes no arguments')
      expect(result.err).toContain('standard input')
      expect(result.out + result.err).not.toContain(KEY)
    }
    expect(calls).toEqual([])
    expect(() => parseCommand(['console', 'email', KEY])).toThrow(/takes no arguments/)
  })

  test('still answers --help, and the help says the key comes from standard input', async () => {
    expect(parseCommand(['console', 'email', '--help'])).toMatchObject({ subcommand: 'email', help: true })
    expect(parseCommand(['help', 'console', 'email'])).toMatchObject({ subcommand: 'email', help: true })
    const help = commandHelp('console', 'email')
    expect(help).toContain('torq console email < key-file')
    expect(help).toContain('standard input')
    expect(commandHelp('console')).toContain('email')
  })

  test('refuses empty input, and input that is more than a key', async () => {
    const root = await deployedApp()
    const { calls, run } = setup()
    for (const input of ['', '  \n', `${KEY}\nsecond line`, `${KEY} extra`, 'x'.repeat(600)]) {
      const result = await run(['console', 'email'], root, input)
      expect(result.code).toBe(1)
      expect(result.err).toMatch(/no key on standard input|more than a key/)
      expect(result.out + result.err).not.toContain(KEY)
    }
    expect(calls).toEqual([])
  })

  test('fails when standard input is a terminal, and says to pipe the key', async () => {
    const root = await deployedApp()
    const { ctx } = makeContext(root)
    ctx.readStdin = () => Promise.reject(new Error('standard input is a terminal. Pipe the value in'))
    const errors: string[] = []
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.join(' ')))
    try {
      expect(
        await runCli(['console', 'email'], ctx, {
          ...realCliDeps,
          wrangler: async () => ({ code: 0, stdout: '', stderr: '' }),
        }),
      ).toBe(1)
    } finally {
      spy.mockRestore()
    }
    expect(errors.join('\n')).toContain('Pipe the value in')
  })

  test('needs the console Worker to be deployed from this folder first', async () => {
    const root = await makeApp({ name: 'MyApp' })
    const { calls, run } = setup()
    const result = await run(['console', 'email'], root, KEY)
    expect(result.code).toBe(1)
    expect(result.err).toContain('Run `torq deploy` first')
    expect(calls).toEqual([])
  })

  test('shows wrangler’s failure with the key blanked out, if wrangler repeats it', async () => {
    const root = await deployedApp()
    const { run } = setup({ code: 1, stdout: '', stderr: `A request failed for value ${KEY}: not authorised` })
    const result = await run(['console', 'email'], root, KEY)
    expect(result.code).toBe(1)
    expect(result.err).toContain('secret put RESEND_API_KEY failed')
    expect(result.err).toContain('[key]: not authorised')
    expect(result.err).not.toContain(KEY)
    expect(result.out).not.toContain('Stored')
  })
})
