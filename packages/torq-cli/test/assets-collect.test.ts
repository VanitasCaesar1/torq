import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { sha256Hex } from 'torq-protocol'
import {
  assetProblems,
  collectNitroAssets,
  collectRnAssets,
  FONTS_WARN_BYTES,
  readShipped,
} from '../src/assets/collect'
import { splitInChild } from '../src/bundle/split'
import { sampleAppCode } from './helpers'

const MiB = 1024 * 1024
const made: string[] = []

async function folder(files: Record<string, string | Uint8Array>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'torq-collect-'))
  made.push(dir)
  for (const [path, data] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), data)
  }
  return dir
}

afterAll(() => Promise.all(made.map((dir) => rm(dir, { recursive: true, force: true }))))

/** `size` bytes that differ from every other `byte`. */
const filled = (size: number, byte: number): Uint8Array => new Uint8Array(size).fill(byte)

describe('collectRnAssets', () => {
  test('lists every file by its path, sorted, as an update file', async () => {
    const dir = await folder({
      'assets/src/b.png': 'bee',
      'assets/src/a.png': 'ay',
      'drawable-mdpi/c.png': 'sea',
      'raw/data.xml': '<a/>',
    })
    const assets = await collectRnAssets(dir, 'ios')
    expect(assets?.list.files.map((f) => [f.key, f.from, f.size])).toEqual([
      ['assets/src/a.png', 'update', 2],
      ['assets/src/b.png', 'update', 3],
      ['drawable-mdpi/c.png', 'update', 3],
      ['raw/data.xml', 'update', 4],
    ])
    expect(assets?.shipped.map((f) => f.size)).toEqual([2, 3, 3, 4])
    expect(assets?.shippedBytes).toBe(12)
    expect(assets?.warnings).toEqual([])
  })

  test('an iOS asset of a pnpm or Bun isolated install passes the key rule', async () => {
    const pnpm =
      'assets/node_modules/.pnpm/@react-navigation+elements@2.3.1_@react-navigation+native@7.0.0_react-native@0.89.0/node_modules/@react-navigation/elements/lib/module/assets/back-icon@2x.png'
    const dir = await folder({ [pnpm]: 'back', 'assets/node_modules/.bun/pkg@1.0.0/node_modules/pkg/a.png': 'bun' })
    const assets = await collectRnAssets(dir, 'ios')
    expect(assets?.list.files.map((f) => f.key)).toContain(pnpm)
    expect(assetProblems(assets as never)).toEqual([])
  })

  test('an iOS asset of a dependency in a monorepo watch folder passes the key rule', async () => {
    const key = 'assets/[metro-watchFolders]/0/node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/lib/back-icon@2x.png'
    const dir = await folder({ [key]: 'back' })
    const assets = await collectRnAssets(dir, 'ios')
    expect(assets?.list.files.map((f) => f.key)).toEqual([key])
    expect(assetProblems(assets as never)).toEqual([])
  })

  test('an iOS asset of a patched pnpm dependency passes the key rule', async () => {
    const key = 'assets/node_modules/.pnpm/@x+y@2.0.0_patch_hash=abc123_peer@1.0.0/node_modules/@x/y/back-icon@2x.png'
    const dir = await folder({ [key]: 'back' })
    const assets = await collectRnAssets(dir, 'ios')
    expect(assets?.list.files.map((f) => f.key)).toEqual([key])
    expect(assetProblems(assets as never)).toEqual([])
  })

  test('an Android .xml file stays binary-only, and is not shipped', async () => {
    const dir = await folder({ 'drawable-mdpi/c.png': 'sea', 'drawable/icon.xml': '<vector/>' })
    const assets = await collectRnAssets(dir, 'android')
    expect(assets?.list.files.map((f) => [f.key, f.from])).toEqual([
      ['drawable-mdpi/c.png', 'update'],
      ['drawable/icon.xml', 'binary'],
    ])
    expect(assets?.shipped.map((f) => f.size)).toEqual([3])
    expect(assets?.totalBytes).toBe(3 + 9)
    expect(assets?.shippedBytes).toBe(3)
  })

  test('the files can be read back, and the same bytes under two keys ship once', async () => {
    const dir = await folder({ 'a/one.png': 'same', 'b/two.png': 'same', 'c/three.png': 'other' })
    const assets = await collectRnAssets(dir, 'ios')
    expect(assets?.list.files).toHaveLength(3)
    expect(assets?.shipped).toHaveLength(2)
    expect(assets?.shippedBytes).toBe(4 + 5)
    const first = assets?.shipped[0]
    expect(await sha256Hex(await readShipped(first as never))).toBe(first?.sha256 as string)
  })

  test('a file over 25 MiB is binary-only with a warning; one of exactly 25 MiB ships', async () => {
    const dir = await folder({ 'big/exact.png': filled(25 * MiB, 1), 'big/over.png': filled(25 * MiB + 1, 2) })
    const assets = await collectRnAssets(dir, 'ios')
    expect(assets?.list.files.map((f) => [f.key, f.from])).toEqual([
      ['big/exact.png', 'update'],
      ['big/over.png', 'binary'],
    ])
    expect(assets?.shipped).toHaveLength(1)
    expect(assets?.warnings).toHaveLength(1)
    expect(assets?.warnings[0]).toContain('big/over.png is 26214401 bytes, over the 25 MiB an update can ship')
    expect(assets?.warnings[0]).toContain('listed as binary-only')
  })

  test('a zero-byte file stops the publish and is named', async () => {
    const dir = await folder({ 'img/empty.png': '', 'img/a.png': 'a' })
    const assets = await collectRnAssets(dir, 'ios')
    expect(assetProblems(assets as never)).toEqual([expect.stringContaining('the asset img/empty.png is empty')])
  })

  test('a list over 2 MiB stops the publish before anything is uploaded', async () => {
    const assets = { list: { files: [] }, size: 2 * MiB + 1, shippedBytes: 0 }
    expect(assetProblems(assets as never)).toEqual([
      expect.stringContaining('asset list is 2097153 bytes; the limit is 2 MiB'),
    ])
    expect(assetProblems({ ...assets, size: 2 * MiB } as never)).toEqual([])
  })

  test('no files, or no folder, is no list', async () => {
    expect(await collectRnAssets(await folder({}), 'ios')).toBeNull()
    expect(await collectRnAssets(join(tmpdir(), 'torq-no-such-folder'), 'android')).toBeNull()
  })

  test('100 MiB of distinct shipped files passes; one more byte does not', async () => {
    const files: Record<string, Uint8Array> = {}
    for (let i = 0; i < 4; i++) files[`img/${i}.png`] = filled(25 * MiB, i + 1)
    const dir = await folder(files)
    const exact = await collectRnAssets(dir, 'ios')
    expect(exact?.shippedBytes).toBe(100 * MiB)
    expect(assetProblems(exact as never)).toEqual([])
    await writeFile(join(dir, 'img/extra.png'), 'x')
    const over = await collectRnAssets(dir, 'ios')
    expect(over?.shippedBytes).toBe(100 * MiB + 1)
    expect(assetProblems(over as never)).toEqual([
      'This release ships 101 MiB of assets; the limit is 100 MiB. Move some files into the store build.',
    ])
  }, 30_000)

  test('a copy of a file adds nothing to the 100 MiB', async () => {
    const files: Record<string, Uint8Array> = {}
    for (let i = 0; i < 4; i++) files[`img/${i}.png`] = filled(25 * MiB, i + 1)
    files['img/copy.png'] = filled(25 * MiB, 1)
    const assets = await collectRnAssets(await folder(files), 'ios')
    expect(assets?.list.files).toHaveLength(5)
    expect(assets?.shippedBytes).toBe(100 * MiB)
    expect(assetProblems(assets as never)).toEqual([])
  }, 30_000)
})

describe('collectNitroAssets', () => {
  const font = (name: string, format: string, bytes: Uint8Array<ArrayBuffer>) => ({ name, format, bytes })
  const a = `nitro_font_${'a'.repeat(64)}`
  const b = `nitro_font_${'b'.repeat(64)}`

  test('lists each font as fonts/<name>.<format>, sorted, as an update file', async () => {
    const assets = await collectNitroAssets([
      font(b, 'ttf', new Uint8Array([2, 2])),
      font(a, 'otf', new Uint8Array([1, 1, 1])),
    ])
    expect(assets?.list.files.map((f) => [f.key, f.from, f.size])).toEqual([
      [`fonts/${a}.otf`, 'update', 3],
      [`fonts/${b}.ttf`, 'update', 2],
    ])
    expect(assets?.list.files[0]?.sha256).toBe(await sha256Hex(new Uint8Array([1, 1, 1])))
    expect(assets?.shipped).toHaveLength(2)
    expect(assets?.warnings).toEqual([])
    expect(Array.from(await readShipped(assets?.shipped[0] as never))).toEqual([1, 1, 1])
  })

  test('no fonts is no list', async () => {
    expect(await collectNitroAssets([])).toBeNull()
  })

  test('a NitroUI font over 25 MiB stops the publish and is named; exactly 25 MiB passes', async () => {
    const ok = await collectNitroAssets([font(a, 'otf', new Uint8Array(25 * MiB).fill(1))])
    expect(assetProblems(ok as never)).toEqual([])
    const over = await collectNitroAssets([font(a, 'otf', new Uint8Array(25 * MiB + 1).fill(1))])
    expect(assetProblems(over as never)).toEqual([
      `the asset fonts/${a}.otf is 26214401 bytes, over the 25 MiB an update can ship for one file. Use a smaller file, or keep it in the store build.`,
    ])
  })

  test('more than 4 MiB of fonts warns; exactly 4 MiB does not', async () => {
    const quiet = await collectNitroAssets([font(a, 'otf', new Uint8Array(FONTS_WARN_BYTES).fill(1))])
    expect(quiet?.warnings).toEqual([])
    const loud = await collectNitroAssets([
      font(a, 'otf', new Uint8Array(FONTS_WARN_BYTES).fill(1)),
      font(b, 'otf', new Uint8Array(1).fill(2)),
    ])
    expect(loud?.warnings).toEqual([expect.stringContaining('This release ships 4194305 bytes of fonts.')])
    expect(loud?.warnings[0]).toContain('more than 4 MiB can slow a launch')
  })
})

describe('splitInChild reads the fonts before it deletes its work folder', () => {
  const ios = `nitro_font_${'1'.repeat(64)}`
  const android = `nitro_font_${'2'.repeat(64)}`
  const unused = `nitro_font_${'3'.repeat(64)}`

  /** A NitroUI stand-in whose split writes the files NitroUI writes, and keeps where it put them. */
  async function bundler(): Promise<{ base: string; bundlerDir: string; seen: string }> {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'torq-split-fonts-')))
    made.push(base)
    const bundlerDir = join(base, 'bundler')
    await mkdir(join(bundlerDir, 'src'), { recursive: true })
    const seen = join(base, 'seen.txt')
    const code = sampleAppCode(`"${ios}"; "${android}"`)
    await Bun.write(
      join(bundlerDir, 'src/staticFramework.ts'),
      `import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
export async function splitStaticFramework(entry: string, options: any) {
  const catalog = options.assetCatalog
  const droid = options.androidAssetsDirectory
  if (catalog) {
    writeFileSync(${JSON.stringify(seen)}, catalog)
    mkdirSync(join(catalog, '${ios}.dataset'), { recursive: true })
    writeFileSync(join(catalog, '${ios}.dataset', 'font.otf'), new Uint8Array([9, 8, 7]))
    writeFileSync(join(catalog, '${ios}.dataset', 'Contents.json'), '{}')
    mkdirSync(join(catalog, '${unused}.dataset'), { recursive: true })
    writeFileSync(join(catalog, '${unused}.dataset', 'font.ttf'), new Uint8Array([5]))
  } else {
    writeFileSync(${JSON.stringify(seen)}, droid)
    mkdirSync(join(droid, 'font'), { recursive: true })
    writeFileSync(join(droid, 'font', '${android}.ttf'), new Uint8Array([4, 3]))
    writeFileSync(join(droid, 'font', '${unused}.ttf'), new Uint8Array([5]))
  }
  return { framework: '', app: ${JSON.stringify(code)} }
}
`,
    )
    return { base, bundlerDir, seen }
  }

  test('iOS: <name>.dataset/font.<format>, only the names the app code holds', async () => {
    const { base, bundlerDir, seen } = await bundler()
    const result = await splitInChild({
      bundlerDir,
      entry: '/app/src/index.tsx',
      platform: 'ios',
      reactCompiler: false,
      cwd: base,
      captureMaps: false,
      appRoot: '/app',
      appEntry: 'src/index.tsx',
    })
    expect(result.fonts.map((f) => [f.name, f.format, Array.from(f.bytes)])).toEqual([[ios, 'otf', [9, 8, 7]]])
    // The work folder is gone, so the bytes were read before it was deleted.
    expect(existsSync(await Bun.file(seen).text())).toBe(false)
  })

  test('Android: font/<name>.<format>', async () => {
    const { base, bundlerDir, seen } = await bundler()
    const result = await splitInChild({
      bundlerDir,
      entry: '/app/src/index.tsx',
      platform: 'android',
      reactCompiler: false,
      cwd: base,
      captureMaps: false,
      appRoot: '/app',
      appEntry: 'src/index.tsx',
    })
    expect(result.fonts.map((f) => [f.name, f.format, Array.from(f.bytes)])).toEqual([[android, 'ttf', [4, 3]]])
    expect(existsSync(dirname(await Bun.file(seen).text()))).toBe(false)
  })
})
