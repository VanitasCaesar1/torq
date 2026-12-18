import { execFileSync } from 'node:child_process'

/** The process environment without Torq's own secrets (every `TORQ_*` variable but `TORQ_EXPERIMENTAL_SHIP`). */
function cleanEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('TORQ_') || name === 'TORQ_EXPERIMENTAL_SHIP'),
  )
}

/** The output of `git -C <root> <args>`, or null when git is missing, or `root` is not in a repository, or it fails. */
export function git(root: string, args: string[]): string | null {
  try {
    return execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      env: cleanEnv(),
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return null
  }
}
