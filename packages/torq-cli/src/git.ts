// What the CLI asks git. Every command runs without a prompt and with a time limit, so a CI job never hangs on
// credentials or a stuck repository.
import { childEnv } from './ship/env'

const GIT_TIMEOUT_MS = 10_000

/** A commit name: 40 hex characters, or 64 in a repository that uses SHA-256 object names. */
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/** What one git command did. `code` is null when it was killed for taking too long. */
interface GitResult {
  code: number | null
  stdout: string
  stderr: string
}

/** Runs git in `root`. Tests give their own, to see what is asked or to make a command never answer. */
export type GitRunner = (root: string, args: string[], timeoutMs: number) => Promise<GitResult>

const runGit: GitRunner = async (root, args, timeoutMs) => {
  const child = Bun.spawn(['git', ...args], {
    cwd: root,
    env: { ...childEnv(process.env), GIT_TERMINAL_PROMPT: '0' },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: timeoutMs,
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { code: child.signalCode ? null : code, stdout, stderr }
}

async function git(root: string, args: string[]): Promise<{ ok: boolean; stdout: string }> {
  const result = await runGit(root, args, GIT_TIMEOUT_MS)
  return { ok: result.code === 0, stdout: result.stdout }
}

/**
 * The commit `root` is at, and whether the working tree has uncommitted changes. Null when `git` is not installed, the
 * folder is not in a work tree, the repository has no commit yet, or git does not answer in time.
 */
export async function headCommit(root: string): Promise<{ commit: string; dirty: boolean } | null> {
  try {
    const head = await git(root, ['rev-parse', 'HEAD'])
    const commit = head.stdout.trim()
    if (!head.ok || !COMMIT.test(commit)) return null
    const status = await git(root, ['status', '--porcelain'])
    if (!status.ok) return null
    return { commit, dirty: status.stdout.trim() !== '' }
  } catch {
    // `git` is not on the PATH.
    return null
  }
}

const FETCH_TIMEOUT_MS = 120_000
const DAY_MS = 24 * 60 * 60 * 1000

export type Containment = 'ok' | 'not_contained' | 'no_git' | { fetchFailed: string }

/** Test hooks: a git runner and a shorter fetch time limit. */
export interface ContainsDeps {
  run?: GitRunner
  fetchTimeoutMs?: number
}

/**
 * Whether the checkout's HEAD contains `commit` (the ancestry guard, binary-registration.md section 4). `since` is the
 * earliest time a build was registered; a shallow clone fetches HEAD's history back to one day before it, then the
 * whole history if that is not enough. Fetches only add history to `.git`; the working tree never changes. Every
 * command runs without a prompt and with a time limit, so a fetch that gets stuck counts as a failed one.
 */
export async function containsCommit(
  root: string,
  commit: string,
  since: string,
  deps: ContainsDeps = {},
): Promise<Containment> {
  const run = deps.run ?? runGit
  const fetchTimeout = deps.fetchTimeoutMs ?? FETCH_TIMEOUT_MS
  try {
    const inside = await run(root, ['rev-parse', '--is-inside-work-tree'], GIT_TIMEOUT_MS)
    if (inside.code !== 0 || inside.stdout.trim() !== 'true') return 'no_git'

    const fetchHistory = async (flag: string): Promise<string | null> => {
      const head = await run(root, ['rev-parse', 'HEAD'], GIT_TIMEOUT_MS)
      const tip = head.stdout.trim()
      if (head.code !== 0 || !COMMIT.test(tip)) return 'HEAD names no commit'
      let timer: ReturnType<typeof setTimeout> | undefined
      const timedOut = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), fetchTimeout)
      })
      try {
        const result = await Promise.race([
          run(root, ['fetch', '--no-tags', flag, 'origin', tip], fetchTimeout),
          timedOut,
        ])
        if (result === null || result.code === null) return `timed out after ${Math.ceil(fetchTimeout / 1000)} seconds`
        if (result.code === 0) return null
        return result.stderr.trim().split('\n').slice(-2).join(' ').slice(0, 200) || `git exited with ${result.code}`
      } finally {
        clearTimeout(timer)
      }
    }
    const isAncestor = async () =>
      (await run(root, ['merge-base', '--is-ancestor', commit, 'HEAD'], GIT_TIMEOUT_MS)).code === 0

    const isShallow = async () =>
      (await run(root, ['rev-parse', '--is-shallow-repository'], GIT_TIMEOUT_MS)).stdout.trim() === 'true'
    const shallow = await isShallow()
    if (shallow) {
      const registered = Date.parse(since)
      const from = new Date((Number.isNaN(registered) ? Date.now() : registered) - DAY_MS).toISOString()
      const failed = await fetchHistory(`--shallow-since=${from}`)
      if (failed !== null) return { fetchFailed: failed }
    }
    if (await isAncestor()) return 'ok'
    // The first fetch may have reached the root commit, and `--unshallow` refuses a complete repository.
    if (shallow && (await isShallow())) {
      const failed = await fetchHistory('--unshallow')
      if (failed !== null) return { fetchFailed: failed }
      if (await isAncestor()) return 'ok'
    }
    // In a full history `is-ancestor` exits 1, or 128 when the commit is not in the clone at all.
    return 'not_contained'
  } catch {
    // `git` is not on the PATH.
    return 'no_git'
  }
}
