import { join } from 'node:path'
import { ConsoleApi } from '../api'
import type { ParsedCommand } from '../args'
import { findAppRoot, readAdminTokenOnly, readTorqConfig, torqJsonPath } from '../config'
import type { Context } from '../context'
import { CliError, HttpError } from '../errors'
import type { WranglerRunner } from './deploy'
import { childEnv } from '../ship/env'

export interface ConsoleDeps {
  /** Opens a URL in the default browser. */
  open: (url: string) => Promise<void>
  /** Runs wrangler. */
  wrangler: WranglerRunner
}

/** How long an opener is waited for. One that finds no browser says so within a second or two. */
const OPENER_MS = 3000

/**
 * Starts the system's opener and gives its exit code. Some become the browser, or wait for it: `xdg-open` does where it
 * knows no desktop. So one that still runs after a few seconds has opened it. It is in a session of its own, or a
 * Ctrl+C or a terminal that closes would end the browser too, and holds no pipe of Torq's, which the browser would
 * inherit and hold until it is closed.
 */
export async function startOpener(argv: string[]): Promise<number> {
  const child = Bun.spawn(argv, {
    env: childEnv(process.env),
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
    detached: process.platform !== 'win32',
  })
  child.unref()
  return Promise.race([child.exited, Bun.sleep(OPENER_MS).then(() => 0)])
}

/** Opens a URL with the system's own opener. */
export async function openInBrowser(url: string): Promise<void> {
  const command =
    process.platform === 'darwin'
      ? ['open', url]
      : process.platform === 'win32'
        ? ['cmd', '/c', 'start', '', url]
        : ['xdg-open', url]
  try {
    const code = await startOpener(command)
    if (code !== 0) throw new Error(`${command[0]} exited with ${code}`)
  } catch (error) {
    throw new CliError(
      `could not open a browser (${error instanceof Error ? error.message : String(error)}). The address is ${url}`,
    )
  }
}

/** The console's address from torq.json, which `torq deploy` writes. */
export async function consoleUrl(ctx: Context): Promise<{ root: string; url: string }> {
  const root = findAppRoot(ctx.cwd)
  const config = await readTorqConfig(root)
  if (!config.console) throw new CliError('torq.json has no console yet. Run `torq deploy` first')
  return { root, url: config.console }
}

async function ownerLink(ctx: Context, kind: 'claim' | 'recover'): Promise<void> {
  const { root, url } = await consoleUrl(ctx)
  const api = new ConsoleApi(url, await readAdminTokenOnly(root, ctx), ctx.fetch)
  let link: string
  try {
    link = await api.ownerLink(kind)
  } catch (error) {
    if (kind === 'claim' && error instanceof HttpError && error.status === 409) {
      throw new CliError(
        'this deployment already has an owner. If they lost their passkey, run `torq console recover` to replace them',
      )
    }
    throw error
  }
  ctx.out(
    kind === 'claim'
      ? 'Open this link to become the owner. It works once and expires in 15 minutes:'
      : 'Open this link to replace the owner. It works once and expires in 15 minutes:',
  )
  ctx.out('')
  ctx.out(link)
}

const MAX_KEY_LENGTH = 512

/**
 * `torq console email`: reads the Resend key from standard input and stores it as the console Worker's secret
 * `RESEND_API_KEY`. The key is never an argument, is passed to wrangler on its standard input, and is never printed:
 * if wrangler fails, its text is shown with the key blanked out.
 */
async function storeResendKey(ctx: Context, deps: ConsoleDeps): Promise<void> {
  const key = (await ctx.readStdin()).trim()
  if (key === '')
    throw new CliError('no key on standard input. Pipe the Resend API key in: pbpaste | torq console email')
  if (/\s/.test(key) || key.length > MAX_KEY_LENGTH) {
    throw new CliError('standard input holds more than a key. Pipe in the Resend API key alone')
  }
  const root = findAppRoot(ctx.cwd)
  if ((await Bun.file(torqJsonPath(root)).exists()) && (await readTorqConfig(root)).target === 'docker') {
    throw new CliError(
      'this app runs on Docker, where the key is a setting, not a Worker secret. Set RESEND_API_KEY in .torq/docker/.env ' +
        '(`torq deploy` keeps it), copy the folder to the host and run `docker compose up -d`',
    )
  }
  const consoleDir = join(root, '.torq/console')
  if (!(await Bun.file(join(consoleDir, 'wrangler.jsonc')).exists())) {
    throw new CliError('the console Worker is not deployed from this folder yet. Run `torq deploy` first')
  }
  const result = await deps.wrangler(['secret', 'put', 'RESEND_API_KEY'], { cwd: consoleDir, stdin: key })
  if (result.code !== 0) {
    const text = (result.stderr || result.stdout).trim().split(key).join('[key]')
    throw new CliError(`secret put RESEND_API_KEY failed:\n${text}`)
  }
  ctx.out('Stored RESEND_API_KEY on the console Worker. It is not shown again.')
  ctx.out('Next, set the From address (one you verified in Resend) under Settings → Alerts in the console.')
}

export async function runConsole(ctx: Context, parsed: ParsedCommand, deps: ConsoleDeps): Promise<void> {
  switch (parsed.subcommand) {
    case 'claim':
    case 'recover':
      return ownerLink(ctx, parsed.subcommand)
    case 'open': {
      const { url } = await consoleUrl(ctx)
      ctx.out(url)
      if (parsed.values.print !== true) await deps.open(url)
      return
    }
    case 'email':
      return storeResendKey(ctx, deps)
    default:
      throw new CliError('expected a subcommand. Usage: torq console <claim|recover|open|email>')
  }
}
