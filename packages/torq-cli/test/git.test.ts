import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { headCommit } from '../src/git'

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
