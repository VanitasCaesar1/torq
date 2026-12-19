import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createR2 } from '../../torq-server/src/adapters/r2-disk'
import { diskKeyProblem, listStaged, stageObjects, type ObjectStore } from '../src/commands/move-objects'

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const bytes = (text: string) => new TextEncoder().encode(text)
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2])

/** A bucket in memory; `types` are what R2's stat would report. */
function bucket(
  objects: Record<string, Uint8Array>,
  types: Record<string, string> = {},
): ObjectStore & { gets: string[] } {
  const gets: string[] = []
  return {
    gets,
    list: async (prefix) => Object.keys(objects).filter((key) => key.startsWith(prefix)),
    get: async (key) => {
      gets.push(key)
      const found = objects[key]
      return found ? { bytes: found, contentType: types[key] ?? null } : null
    },
  }
}

/** Every file under a folder with its bytes, by relative path. */
async function tree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const name of await readdir(root, { recursive: true })) {
    try {
      out[name] = await readFile(join(root, name), 'utf8')
    } catch {
      // A folder.
    }
  }
  return out
}

const bundle = bytes('bundle bytes')
const map = bytes('gzip bytes')
const keys = {
  [sha(bundle)]: bundle,
  [`maps/rel-1/${sha(map)}`]: map,
  'feedback/7f3a9c4e-1111-4222-8333-444455556666': PNG,
}

test('staging writes the same folder as the disk adapter does for the same keys', async () => {
  const staged = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  const result = await stageObjects(bucket(keys, { 'feedback/7f3a9c4e-1111-4222-8333-444455556666': '' }), staged)
  expect(result).toEqual({ downloaded: 3, present: 0, skipped: [], removed: 0 })

  const adapted = await mkdtemp(join(tmpdir(), 'torq-adapter-'))
  const r2 = createR2(adapted)
  await r2.put(sha(bundle), bundle)
  await r2.put(`maps/rel-1/${sha(map)}`, map, { httpMetadata: { contentType: 'application/gzip' } })
  await r2.put('feedback/7f3a9c4e-1111-4222-8333-444455556666', PNG, { httpMetadata: { contentType: 'image/png' } })
  expect(await tree(staged)).toEqual(await tree(adapted))
  expect(Object.keys(await tree(staged))).toContain(`maps/rel-1/${sha(map)}.meta.json`)
})

test('a second run downloads nothing that is already staged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  await stageObjects(bucket(keys), dir)
  const again = bucket(keys)
  expect(await stageObjects(again, dir)).toEqual({ downloaded: 0, present: 3, skipped: [], removed: 0 })
  expect(again.gets).toEqual([])
})

test('a bundle or map whose bytes do not match its name stops the command', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  await expect(stageObjects(bucket({ [sha(bundle)]: bytes('tampered') }), dir)).rejects.toThrow(
    /does not match its SHA-256/,
  )
  await expect(stageObjects(bucket({ [`maps/r/${sha(map)}`]: bytes('tampered') }), dir)).rejects.toThrow(
    /does not match its SHA-256/,
  )
  expect(await readdir(dir)).toEqual([])
})

test("a feedback key takes R2's type, then the bytes, and is skipped when neither knows it", async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  const result = await stageObjects(
    bucket(
      { 'feedback/a': bytes('not an image'), 'feedback/b': PNG, 'feedback/c': bytes('also not') },
      { 'feedback/c': 'image/webp' },
    ),
    dir,
  )
  expect(result.skipped.map((s) => s.key)).toEqual(['feedback/a'])
  expect(JSON.parse(await readFile(join(dir, 'feedback/b.meta.json'), 'utf8'))).toEqual({ contentType: 'image/png' })
  expect(JSON.parse(await readFile(join(dir, 'feedback/c.meta.json'), 'utf8'))).toEqual({ contentType: 'image/webp' })
})

test('keys the disk adapter would refuse are left out with the reason', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  const result = await stageObjects(
    bucket({ '.hidden': bytes('x'), 'a\\b': bytes('x'), 'x.meta.json': bytes('x') }),
    dir,
  )
  expect(result.downloaded).toBe(0)
  expect(result.skipped.map((s) => s.key).sort()).toEqual(['.hidden', 'a\\b', 'x.meta.json'])
  expect(diskKeyProblem('a//b')).not.toBeNull()
  expect(diskKeyProblem('x'.repeat(1025))).not.toBeNull()
  expect(diskKeyProblem('maps/1/abc')).toBeNull()
})

test('an object deleted from R2 since the last run is removed from the folder with its sidecar', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'torq-stage-'))
  await stageObjects(bucket(keys), dir)
  const files = await listStaged(dir)
  expect(files).toContain(`maps/rel-1/${sha(map)}.meta.json`)
  const { [`maps/rel-1/${sha(map)}`]: _gone, ...left } = keys
  const result = await stageObjects(bucket(left), dir)
  expect(result.removed).toBe(1)
  expect(await listStaged(dir)).toEqual([...files].filter((name) => !name.startsWith(`maps/rel-1/${sha(map)}`)))
  expect(result.present).toBe(2)
})
