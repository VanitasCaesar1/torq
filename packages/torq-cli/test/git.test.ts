import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { containsCommit, headCommit, type GitRunner } from '../src/git'

let dir: string
let counter = 0

const folder = async () => {
  const path = join(dir, String(counter++))
  await mkdir(path, { recursive: true })
  return path
}

// CI runners have no git identity, so every commit names one.
const git = (cwd: string, ...args: string[]) =>
  Bun.$`git -c user.name=torq-test -c user.email=test@torq.invalid ${args}`.cwd(cwd).quiet()

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'torq-git-'))
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('headCommit', () => {
  test('a clean repository gives its commit and dirty false', async () => {
    const root = await folder()
    await git(root, 'init', '-q')
    await writeFile(join(root, 'a.txt'), 'a')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-q', '-m', 'first')
    const head = (await git(root, 'rev-parse', 'HEAD').text()).trim()
    expect(head).toMatch(/^[0-9a-f]{40}$/)
    expect(await headCommit(root)).toEqual({ commit: head, dirty: false })
  })

  test('a changed or untracked file makes it dirty', async () => {
    const root = await folder()
    await git(root, 'init', '-q')
    await writeFile(join(root, 'a.txt'), 'a')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-q', '-m', 'first')
    await writeFile(join(root, 'b.txt'), 'b')
    expect((await headCommit(root))?.dirty).toBe(true)
  })

  test('a folder outside git, and a repository with no commit, give null', async () => {
    expect(await headCommit(await folder())).toBeNull()
    const empty = await folder()
    await git(empty, 'init', '-q')
    expect(await headCommit(empty)).toBeNull()
  })

  test('a missing git gives null', async () => {
    const root = await folder()
    const path = process.env.PATH
    process.env.PATH = await folder()
    try {
      expect(await headCommit(root)).toBeNull()
    } finally {
      process.env.PATH = path
    }
  })
})

describe('containsCommit', () => {
  const NOW = new Date().toISOString()

  /** An origin with `count` commits on main, each with its own file. Returns the path and the commit names. */
  async function origin(count: number, dates: (string | undefined)[] = []) {
    const root = await folder()
    await git(root, 'init', '-q', '-b', 'main')
    const commits: string[] = []
    for (let i = 0; i < count; i++) {
      await writeFile(join(root, `f${i}.txt`), String(i))
      await git(root, 'add', '-A')
      const date = dates[i]
      await Bun.$`git -c user.name=torq-test -c user.email=test@torq.invalid commit -q -m c${i}`
        .cwd(root)
        .env({ ...process.env, ...(date ? { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : {}) })
        .quiet()
      commits.push((await git(root, 'rev-parse', 'HEAD').text()).trim())
    }
    return { root, commits }
  }

  const clone = async (from: string, ...flags: string[]) => {
    const target = join(await folder(), 'clone')
    await Bun.$`git clone -q ${flags} file://${from} ${target}`.quiet()
    return target
  }

  test('a full clone needs no fetch', async () => {
    const { root, commits } = await origin(3)
    const copy = await clone(root)
    // An origin that does not exist would fail any fetch.
    await git(copy, 'remote', 'set-url', 'origin', join(dir, 'missing'))
    expect(await containsCommit(copy, commits[0] as string, NOW)).toBe('ok')
  })

  test('a depth-1 clone whose HEAD descends from the commit is deepened and passes', async () => {
    const { root, commits } = await origin(4)
    const copy = await clone(root, '--depth', '1')
    expect((await git(copy, 'rev-parse', '--is-shallow-repository').text()).trim()).toBe('true')
    expect(await containsCommit(copy, commits[0] as string, NOW)).toBe('ok')
  })

  test('a sibling branch is not contained, after the full fetch', async () => {
    const { root, commits } = await origin(2)
    await git(root, 'checkout', '-q', '-b', 'side', commits[0] as string)
    await writeFile(join(root, 'side.txt'), 's')
    await git(root, 'add', '-A')
    await git(root, 'commit', '-q', '-m', 'side')
    const side = (await git(root, 'rev-parse', 'HEAD').text()).trim()
    await git(root, 'checkout', '-q', 'main')
    const copy = await clone(root, '--depth', '1', '--branch', 'main')
    expect(await containsCommit(copy, side, NOW)).toBe('not_contained')
    // The full fetch ran: the history is no longer shallow.
    expect((await git(copy, 'rev-parse', '--is-shallow-repository').text()).trim()).toBe('false')
  })

  test('a path with an old-dated commit passes through the --unshallow step', async () => {
    const { root, commits } = await origin(3, [undefined, '2020-01-01T00:00:00Z', undefined])
    const copy = await clone(root, '--depth', '1')
    // `--shallow-since` stops at the old-dated second commit, so the first is only reachable from the full history.
    expect(await containsCommit(copy, commits[0] as string, NOW)).toBe('ok')
    expect((await git(copy, 'rev-parse', '--is-shallow-repository').text()).trim()).toBe('false')
  })

  test("an unreachable origin gives fetchFailed with git's message", async () => {
    const { root, commits } = await origin(2)
    const copy = await clone(root, '--depth', '1')
    await git(copy, 'remote', 'set-url', 'origin', join(dir, 'missing'))
    const result = await containsCommit(copy, commits[0] as string, NOW)
    expect(result).toEqual({ fetchFailed: expect.any(String) })
    expect((result as { fetchFailed: string }).fetchFailed.length).toBeGreaterThan(0)
  })

  test('a fetch that never answers gives fetchFailed once the time limit passes', async () => {
    const { root, commits } = await origin(2)
    const copy = await clone(root, '--depth', '1')
    const run: GitRunner = async (cwd, args) => {
      if (args[0] === 'fetch') return new Promise(() => {})
      const child = await Bun.$`git ${args}`.cwd(cwd).nothrow().quiet()
      return { code: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() }
    }
    const result = await containsCommit(copy, commits[0] as string, NOW, { run, fetchTimeoutMs: 50 })
    expect(result).toEqual({ fetchFailed: expect.stringContaining('timed out') })
  })

  test('a folder outside git is no_git, and so is a missing git', async () => {
    const outside = await folder()
    expect(await containsCommit(outside, 'a'.repeat(40), NOW)).toBe('no_git')
    const path = process.env.PATH
    process.env.PATH = await folder()
    try {
      expect(await containsCommit(outside, 'a'.repeat(40), NOW)).toBe('no_git')
    } finally {
      process.env.PATH = path
    }
  })
})
