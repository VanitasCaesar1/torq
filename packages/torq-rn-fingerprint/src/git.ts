import { execFileSync } from 'node:child_process'

/** The output of `git -C <root> <args>`, or null when git is missing, or `root` is not in a repository, or it fails. */
export function git(root: string, args: string[]): string | null {
  try {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return null
  }
}
