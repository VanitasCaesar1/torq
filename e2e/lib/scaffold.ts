import { existsSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { CLI_BIN, LOGS, WORK } from './paths'
import type { LocalServer } from './server'
import { must, run } from './util'

export const NITRO_UI_VERSION = '0.3.0'

/** The identity every git command of the harness uses: a CI runner has none. */
export const GIT_IDENTITY = ['-c', 'user.name=torq-e2e', '-c', 'user.email=e2e@torq.invalid']

/**
 * Makes the app a git repository with one commit, when it is not one, so `torq binaries register` records a commit and
 * `publish` can check it. `torq.json` and `.torq/` are written after this, and `node_modules` is not committed.
 */
async function ensureGit(root: string): Promise<void> {
  if (existsSync(join(root, '.git'))) return
  const git = (...args: string[]) =>
    must(['git', ...GIT_IDENTITY, ...args], { cwd: root, env: { GIT_TERMINAL_PROMPT: '0' } })
  await git('init', '-q', '-b', 'main')
  await Bun.write(join(root, '.git/info/exclude'), 'node_modules/\n.torq/\ntorq.json\n')
  await git('add', '-A')
  await git('commit', '-q', '-m', 'e2e app')
}

export type AppSource = { kind: 'none'; reason: string } | { kind: 'app'; root: string; how: string }

/**
 * The NitroUI app the CLI publishes from, always a private copy under the work directory:
 *  - TORQ_E2E_APP=<path>: a copy of that app (APFS clone when possible), so the original is never touched;
 *  - unset: a fresh app from `create-nitro-ui@0.3.0` on the npm registry, unless CI is set;
 *  - CI set and TORQ_E2E_APP unset: no app, the CLI part is skipped.
 */
export async function prepareApp(): Promise<AppSource> {
  const root = join(WORK, 'app')
  const given = process.env.TORQ_E2E_APP
  if (!given && process.env.CI) {
    return {
      kind: 'none',
      reason:
        'TORQ_E2E_APP is not set and CI is set, so the NitroUI app part is skipped (synthetic releases are used instead)',
    }
  }
  await rm(root, { recursive: true, force: true })
  if (given) {
    if (!existsSync(join(given, 'app.json'))) throw new Error(`TORQ_E2E_APP=${given} has no app.json`)
    await mkdir(WORK, { recursive: true })
    const clone = await run(['cp', '-cR', given, root])
    if (clone.code !== 0) await must(['cp', '-R', given, root])
    await rm(join(root, 'torq.json'), { force: true })
    await rm(join(root, '.torq'), { recursive: true, force: true })
    await ensureGit(root)
    return { kind: 'app', root, how: `copy of ${given}` }
  }
  await mkdir(WORK, { recursive: true })
  await must(['bunx', `create-nitro-ui@${NITRO_UI_VERSION}`, 'app'], { cwd: WORK, log: join(LOGS, 'scaffold.log') })
  await ensureGit(root)
  return { kind: 'app', root, how: `bunx create-nitro-ui@${NITRO_UI_VERSION}` }
}

/**
 * `torq init`, then what `torq deploy` would do for a real server: points torq.json at the local one (`server`, and
 * `console`, which the router serves at the same origin), copies the server key's public half to
 * `.torq/server-key.pub`, and runs `torq keys certify`, so that `publish` and `doctor` find a statement for the app.
 */
export async function initTorq(root: string, server: LocalServer): Promise<string> {
  const out = await must(['bun', CLI_BIN, 'init', '--no-install'], { cwd: root })
  const path = join(root, 'torq.json')
  const config = JSON.parse(await Bun.file(path).text()) as Record<string, unknown>
  await Bun.write(path, `${JSON.stringify({ ...config, server: server.url, console: server.consoleUrl }, null, 2)}\n`)
  await Bun.write(join(root, '.torq/server-key.pub'), `${server.serverKey}\n`)
  await must(['bun', CLI_BIN, 'keys', 'certify'], { cwd: root, env: { TORQ_ADMIN_TOKEN: server.token } })
  return out.stdout
}
