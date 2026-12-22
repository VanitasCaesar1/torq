import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { MeResponse } from 'torq-protocol'
import { ConsoleApi } from '../api'
import type { ParsedCommand } from '../args'
import { ensureGitignored, findAppRoot } from '../config'
import type { Context } from '../context'
import { CliError, HttpError } from '../errors'
import { consoleUrl } from './console'

export interface LoginDeps {
  /** Opens a URL in the default browser. */
  open: (url: string) => Promise<void>
}

/** The token `torq login` saves, in the app's `.torq/` folder. It is read after `TORQ_TOKEN` and before the admin token. */
const TOKEN_FILE = '.torq/token'

/** A token is one line of printable characters, and goes into a header. Nothing else is worth sending to the console. */
const TOKEN_SHAPE = /^[\x21-\x7e]{1,512}$/

/**
 * Writes the token with mode 0600 from the first byte: the file is made owner-only under a temporary name and then
 * moved over `.torq/token`, so an older file with wider permissions is replaced, not reused.
 */
async function saveToken(root: string, token: string): Promise<void> {
  const dir = join(root, '.torq')
  await mkdir(dir, { recursive: true })
  const temporary = join(dir, `token.${process.pid}.tmp`)
  try {
    await writeFile(temporary, `${token}\n`, { mode: 0o600 })
    await rename(temporary, join(root, TOKEN_FILE))
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

const envNote = (ctx: Context): string | null =>
  ctx.env.TORQ_TOKEN?.trim() ? 'TORQ_TOKEN is set in your environment. The CLI uses it before .torq/token.' : null

/**
 * `torq login`: opens the console's token page, reads a personal token from a hidden prompt (or from standard input
 * with `--token-stdin`), asks the console who it belongs to, and only then saves it in `.torq/token`. A token the
 * console does not accept, or one that is not a member's personal token, writes nothing. The token is never printed.
 */
export async function runLogin(ctx: Context, parsed: ParsedCommand, deps: LoginDeps): Promise<void> {
  const { root, url } = await consoleUrl(ctx)

  let entered: string
  if (parsed.values['token-stdin'] === true) {
    entered = await ctx.readStdin()
  } else {
    const page = `${url}/settings/tokens`
    try {
      await deps.open(page)
      ctx.out(`Opened ${page}`)
    } catch {
      ctx.out(`Could not open a browser. Open ${page} yourself.`)
    }
    ctx.out('Make a personal token there, copy it, and paste it below. What you type is not shown.')
    entered = await ctx.readSecret(
      'Token: ',
      'Pipe the token in instead, for example: pbpaste | torq login --token-stdin',
    )
  }
  const token = entered.trim()
  if (token === '') throw new CliError('no token entered. Nothing was saved')
  if (!TOKEN_SHAPE.test(token)) {
    throw new CliError('that is not a token: a token is one line with no spaces. Nothing was saved')
  }

  let me: MeResponse
  try {
    me = await new ConsoleApi(url, token, ctx.fetch).me()
  } catch (error) {
    if (error instanceof HttpError && error.status === 401) {
      throw new CliError(
        'the console did not accept that token. Check that you copied all of it and that it was not revoked. Nothing was saved',
      )
    }
    throw new CliError(`${error instanceof Error ? error.message : String(error)}. Nothing was saved`)
  }
  if (me.member === null) {
    throw new CliError(
      'that token belongs to no member. `torq login` takes a personal token; a service token goes in TORQ_TOKEN in your CI. Nothing was saved',
    )
  }

  const replaced = await Bun.file(join(root, TOKEN_FILE)).exists()
  const added = await ensureGitignored(root)
  await saveToken(root, token)
  ctx.out(`Signed in as ${me.member.name} (${me.member.role}). Saved the token in ${TOKEN_FILE}.`)
  if (added) ctx.out('Added .torq/ to .gitignore, so the token is never committed.')
  if (replaced)
    ctx.out('It replaces the token saved before, which still works until you revoke it in Settings → Tokens.')
  const note = envNote(ctx)
  if (note) ctx.out(note)
}

/**
 * `torq logout`: revokes the token in `.torq/token` with `DELETE /v1/dash/tokens/self`, then deletes the file.
 *
 * - The console says it no longer accepts the token (401: already revoked, or its member was removed): there is
 *   nothing left to revoke, so the file is deleted.
 * - Any other failure (the console is unreachable, or answers 5xx, 403 or 429): the token may still be valid, so the
 *   file is kept and the command fails. Running it again later finishes the job, and Settings → Tokens revokes it too.
 * - No `.torq/token`: nothing is done. `TORQ_TOKEN` is the environment's, and `torq logout` does not touch it.
 */
export async function runLogout(ctx: Context): Promise<void> {
  const root = findAppRoot(ctx.cwd)
  const file = join(root, TOKEN_FILE)
  const saved = Bun.file(file)
  const token = (await saved.exists()) ? (await saved.text()).trim() : ''
  const note = envNote(ctx)
  if (token === '') {
    await rm(file, { force: true })
    ctx.out('Not signed in: there is no token in .torq/token.')
    if (note) ctx.out(note)
    return
  }

  const { url } = await consoleUrl(ctx)
  try {
    await new ConsoleApi(url, token, ctx.fetch).revokeSelf()
  } catch (error) {
    if (error instanceof HttpError && error.status === 401) {
      await rm(file, { force: true })
      ctx.out(
        'The console no longer accepts this token (it was already revoked, or its member was removed). Deleted .torq/token.',
      )
      if (note) ctx.out(note)
      return
    }
    throw new CliError(
      `${error instanceof Error ? error.message : String(error)}. The token was not revoked, so .torq/token is kept. Run \`torq logout\` again, or revoke it in Settings → Tokens`,
    )
  }
  await rm(file, { force: true })
  ctx.out('Revoked the token and deleted .torq/token.')
  if (note) ctx.out(note)
}
