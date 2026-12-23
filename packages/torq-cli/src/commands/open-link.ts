// Opens a link that gives whoever has it something, such as control over a sim. `open` and `xdg-open` take it as an
// argument, and every account on the machine can read a process's arguments. So macOS is asked with a script that comes
// on standard input. On Linux the browser gets a file that only this account can read, which leads to the link, as
// Jupyter does it.
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { release } from 'node:os'
import { join } from 'node:path'
import { ensureGitignored } from '../config'
import { CliError } from '../errors'
import { childEnv } from '../ship/env'
import { openInBrowser, startOpener } from './console'

/** For a browser that still has to start. */
const KEEP_SECONDS = 120
const FILE = /^open-[\da-f]{16}\.html$/

export interface OpenLinkDeps {
  platform: NodeJS.Platform
  /** The kernel's version, which names Microsoft in WSL. */
  release: string
  env: Record<string, string | undefined>
  /** Linux in a Chromebook. */
  chromebook: () => boolean
  /** Runs a program to its end. Not for one that starts a browser: that would hold standard output open. */
  run: (argv: string[], stdin: string) => Promise<{ code: number; stdout: string }>
  /** Starts an opener. Gives its exit code, or 0 when it still runs after a few seconds. */
  start: (argv: string[]) => Promise<number>
  /** Removes the file later, also when Torq has ended by then. */
  removeLater: (file: string) => void
  /** Opens the link itself. */
  direct: (link: string) => Promise<void>
}

export const realOpenLinkDeps: OpenLinkDeps = {
  platform: process.platform,
  release: release(),
  env: process.env,
  chromebook: () => existsSync('/dev/.cros_milestone'),
  run: async (argv, stdin) => {
    const child = Bun.spawn(argv, {
      env: childEnv(process.env),
      stdin: new Blob([stdin]),
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    return { code, stdout }
  },
  start: startOpener,
  removeLater: (file) =>
    Bun.spawn(['sh', '-c', `sleep ${KEEP_SECONDS}; rm -f -- "$0"`, file], {
      env: childEnv(process.env),
      cwd: '/',
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
      detached: true,
    }).unref(),
  direct: openInBrowser,
}

/**
 * Asks macOS to open the link, as `open` does. False when it does not. A file would not do: what is set for `.html` may
 * be an editor, and a default browser need not take files.
 */
async function openOnMac(link: string, deps: OpenLinkDeps): Promise<boolean> {
  const script = `ObjC.import('AppKit'); $.NSWorkspace.sharedWorkspace.openURL($.NSURL.URLWithString(${JSON.stringify(link)}))`
  const { code, stdout } = await deps.run(['osascript', '-l', 'JavaScript', '-'], script)
  return code === 0 && stdout.trim() === 'true'
}

/** Whether the browser sees this machine's files. It may run in Windows, in ChromeOS, or where VS Code shows this one. */
const seesFiles = (deps: OpenLinkDeps): boolean =>
  deps.platform === 'linux' &&
  !/microsoft/i.test(deps.release) &&
  !deps.chromebook() &&
  !/[\\/]helpers[\\/]browser/.test(deps.env.BROWSER ?? '')

const escaped = (text: string): string =>
  text.replace(/[&<>"']/g, (character) => `&#${character.codePointAt(0) as number};`)

/** The secret is after `#`, which no browser puts in a `Referer`. The page asks for none at all. */
const page = (link: string): string => `<!doctype html>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="refresh" content="0;url=${escaped(link)}">
<title>Torq</title>
<p><a rel="noreferrer" href="${escaped(link)}">Open the sim</a></p>
`

/**
 * Opens the link in the default browser. A file goes under the project and not into a temporary folder: a Firefox
 * from Snap can not read `/tmp`, nor what is hidden at the top of the home folder. It is removed after two minutes, and
 * by the next run when the machine was off by then.
 */
export async function openLink(link: string, root: string, deps: OpenLinkDeps = realOpenLinkDeps): Promise<void> {
  if (deps.platform === 'darwin' && (await openOnMac(link, deps).catch(() => false))) return
  if (!seesFiles(deps)) return deps.direct(link)
  const folder = join(root, '.torq', 'sim')
  await removeOld(folder)
  await ensureGitignored(root)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const file = join(folder, `open-${randomBytes(8).toString('hex')}.html`)
  try {
    await writeFile(file, page(link), { mode: 0o600, flag: 'wx' })
    deps.removeLater(file)
    const code = await deps.start(['xdg-open', file])
    if (code !== 0) throw new CliError(`xdg-open exited with ${code}`)
  } catch (error) {
    await rm(file, { force: true })
    throw error
  }
}

async function removeOld(folder: string): Promise<void> {
  for (const name of await readdir(folder).catch(() => [] as string[])) {
    if (!FILE.test(name)) continue
    const file = join(folder, name)
    const { mtimeMs } = await stat(file).catch(() => ({ mtimeMs: 0 }))
    if (Date.now() - mtimeMs > KEEP_SECONDS * 1000) await rm(file, { force: true })
  }
}
