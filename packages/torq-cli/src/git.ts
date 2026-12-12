// What the CLI asks git. Every command runs without a prompt and with a time limit, so a CI job never hangs on
// credentials or a stuck repository.

const GIT_TIMEOUT_MS = 10_000

/** A commit name: 40 hex characters, or 64 in a repository that uses SHA-256 object names. */
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

async function git(root: string, args: string[]): Promise<{ ok: boolean; stdout: string }> {
  const child = Bun.spawn(['git', ...args], {
    cwd: root,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
    timeout: GIT_TIMEOUT_MS,
  })
  const [stdout, exit] = await Promise.all([new Response(child.stdout).text(), child.exited])
  return { ok: exit === 0, stdout }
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
