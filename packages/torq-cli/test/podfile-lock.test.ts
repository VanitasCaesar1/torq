import { afterAll, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { podfileLockWarning } from '../src/bundle/rn/setup'

const made: string[] = []
afterAll(async () => {
  for (const dir of made) await rm(dir, { recursive: true, force: true })
})

test('without git on the PATH, the Podfile.lock check falls back to whether the file exists', async () => {
  const root = await mkdtemp(join(tmpdir(), 'torq-podfile-'))
  made.push(root)
  await mkdir(join(root, 'ios'))
  await writeFile(join(root, 'ios/Podfile'), '')
  const path = process.env.PATH
  process.env.PATH = join(root, 'no-such-bin')
  try {
    expect(await podfileLockWarning(root)).toHaveLength(1)
    await writeFile(join(root, 'ios/Podfile.lock'), '')
    expect(await podfileLockWarning(root)).toEqual([])
  } finally {
    process.env.PATH = path
  }
})
