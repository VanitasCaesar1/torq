// Publishing a release that ships files (update-assets.md, section 7): the gates, the warnings, the upload order and the
// report, for React Native and for NitroUI, against one fake server and console.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { generateKeyPair, parseManifest, sha256Hex } from 'torq-protocol'
import { ENGINE } from 'torq-rn-fingerprint'
import type { BuildDeps } from '../src/bundle/build'
import type { SplitFont } from '../src/bundle/split'
import { realCliDeps, runCli } from '../src/cli'
import { UPLOAD_WAIT } from '../src/upload-retry'
import { removeAll } from '../../torq-rn-fingerprint/test/repo.mjs'
import { FRAMEWORK_ID, makeApp, makeContext, sampleAppCode } from './helpers'
import {
  ADMIN_TOKEN,
  binaryRow,
  fakeRnDeps,
  frameworkEntry,
  installTorqPackage,
  makeRnApp,
  resetFakeConsole,
  RENDERS_PROVIDER_CODE,
  RN_ID,
  startFakeConsole,
  type FakeConsole,
} from './rn-helpers'

const MiB = 1024 * 1024

let fake: FakeConsole
beforeAll(() => {
  fake = startFakeConsole()
})
afterAll(() => {
  fake.stop()
  removeAll()
})
afterEach(() => resetFakeConsole(fake))

interface Ran {
  code: number
  out: string[]
  error: string
}

async function run(root: string, argv: string[], deps: Partial<typeof realCliDeps>): Promise<Ran> {
  const { ctx, lines } = makeContext(root, { TORQ_ADMIN_TOKEN: ADMIN_TOKEN })
  const errors = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const code = await runCli(argv, ctx, { ...realCliDeps, ...deps })
    return { code, out: lines, error: errors.mock.calls.flat().join('\n') }
  } finally {
    errors.mockRestore()
  }
}

/** Waits of 0 for the retries of an upload. */
async function withoutWaits<T>(body: () => Promise<T>): Promise<T> {
  const before = [...UPLOAD_WAIT.delaysMs]
  UPLOAD_WAIT.delaysMs = [0, 0]
  try {
    return await body()
  } finally {
    UPLOAD_WAIT.delaysMs = before
  }
}

const yesterday = (): string => new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
const hex = (text: string): Promise<string> => sha256Hex(new TextEncoder().encode(text))

// --- React Native ---

async function rnApp(torq: Record<string, unknown> = {}): Promise<string> {
  const root = await makeRnApp({ server: fake.url, console: fake.url, ...torq })
  const keys = await generateKeyPair()
  await Bun.write(join(root, '.torq/private-key.pem'), keys.privatePem)
  await Bun.write(join(root, '.torq/public-key.txt'), `${keys.keyId}:${keys.publicSpkiBase64}\n`)
  await installTorqPackage(root, ENGINE)
  return root
}

const MARKED = `globalThis.__torqClient = {}\nglobalThis.__torqAssets = 1\n${RENDERS_PROVIDER_CODE}console.log('app')\n`

/** A bundle step that writes `files` (path to bytes) where the bundle command is told to, as Metro does. */
function bundleWith(files: Record<string, string | Uint8Array>, code = MARKED) {
  return fakeRnDeps({
    bundleCode: code,
    bundle: async (command) => {
      const assetsDir = join(command.tmp, 'assets')
      for (const [path, data] of Object.entries(files)) {
        await mkdir(join(assetsDir, path, '..'), { recursive: true })
        await writeFile(join(assetsDir, path), data)
      }
      return {
        code,
        map: '{"version":3,"sources":[],"names":[],"mappings":""}',
        assetsDir,
      }
    },
  })
}

async function publishRn(
  files: Record<string, string | Uint8Array>,
  argv: string[] = ['publish', '--platform', 'ios'],
  options: { code?: string; torq?: Record<string, unknown> } = {},
): Promise<Ran & { root: string }> {
  fake.frameworks.push(frameworkEntry(RN_ID))
  const root = await rnApp(options.torq)
  const { deps } = bundleWith(files, options.code)
  return { ...(await run(root, argv, { rnBuild: deps })), root }
}

const SIX = {
  'assets/a.png': 'a1',
  'assets/b.png': 'b22',
  'assets/c.png': 'c333',
  'drawable-mdpi/d.png': 'd4444',
  'drawable-mdpi/e.png': 'e55555',
  'drawable-mdpi/f.png': 'f666666',
}

describe('React Native: upload order and the report', () => {
  test('asks for the files and the list, sends each missing file, then the list, then the release', async () => {
    const { code, out } = await publishRn(SIX)
    expect(code).toBe(0)
    const list = fake.lists[0] as (typeof fake.lists)[number]
    const parsed = JSON.parse(list.text) as { files: { key: string; sha256: string; from: string }[] }
    const shipped = parsed.files.map((f) => f.sha256)
    expect(fake.missingAsked).toEqual([[...shipped, list.sha256]])
    expect(fake.files.map((f) => f.sha256).sort()).toEqual([...shipped].sort())
    // Every file arrived with the bytes its hash names.
    for (const file of fake.files) expect(await sha256Hex(file.bytes)).toBe(file.sha256)
    const kinds = fake.events.map((event) => event.split(' ')[0])
    expect(kinds).toEqual(['file', 'file', 'file', 'file', 'file', 'file', 'list', 'release'])
    expect(parseManifest((fake.posted[0] as (typeof fake.posted)[number]).manifest).assets?.sha256).toBe(list.sha256)
    expect(out).toContain('ios: Assets: 6 files, 27 B. Uploaded 6 files (27 B) and the list.')
  })

  test('a file the server already stores is not sent, and the report counts it', async () => {
    fake.stored.add(await hex('a1'))
    fake.stored.add(await hex('b22'))
    const { code, out } = await publishRn(SIX)
    expect(code).toBe(0)
    expect(fake.files).toHaveLength(4)
    expect(out).toContain('ios: Assets: 6 files, 27 B. Uploaded 4 files (22 B) and the list; 2 files already stored.')
  })

  test('nothing to send: the report says the list is all', async () => {
    for (const data of Object.values(SIX)) fake.stored.add(await hex(data as string))
    const { out } = await publishRn(SIX)
    expect(fake.files).toEqual([])
    expect(out).toContain('ios: Assets: 6 files, 27 B. Uploaded the list; 6 files already stored.')
  })

  test("--platform all stores both platforms' files and lists before the first release", async () => {
    const { code } = await publishRn({ 'assets/a.png': 'a1' }, ['publish', '--platform', 'all'])
    expect(code).toBe(0)
    const kinds = fake.events.map((event) => event.split(' ')[0])
    expect(kinds.filter((k) => k === 'release')).toHaveLength(2)
    expect(kinds.indexOf('release')).toBeGreaterThan(kinds.lastIndexOf('list'))
  })

  test('two keys with the same bytes count as two files in every number', async () => {
    const { out } = await publishRn({ 'assets/a.png': 'same', 'assets/b.png': 'same', 'assets/c.png': 'other' })
    expect(out).toContain('ios: Assets: 3 files, 13 B. Uploaded 3 files (9 B) and the list.')
    expect(fake.files).toHaveLength(2)
    const dry = await publishRn({ 'assets/a.png': 'same', 'assets/b.png': 'same' }, ['publish', '--dry-run'])
    expect(dry.out).toContain('ios: assets: 2 files, 8 B; 2 ship in the update (8 B)')
  })

  test('files go up four at a time', async () => {
    fake.fileDelayMs = 30
    const files: Record<string, string> = {}
    for (let i = 0; i < 12; i++) files[`assets/f${i}.png`] = `file ${i}`
    const { code } = await publishRn(files)
    expect(code).toBe(0)
    expect(fake.files).toHaveLength(12)
    expect(fake.fileMostAtOnce).toBe(4)
  })

  test('Android .xml files are not sent, and the report says so', async () => {
    const { code, out } = await publishRn({ 'drawable-mdpi/a.png': 'png', 'drawable/b.xml': '<vector/>' }, [
      'publish',
      '--platform',
      'android',
    ])
    expect(code).toBe(0)
    expect(fake.files).toHaveLength(1)
    expect(out).toContain(
      'android: Assets: 2 files, 12 B. Uploaded 1 file (3 B) and the list; 1 file from the app binary.',
    )
  })

  test('a file over 25 MiB is not sent and prints a warning for it', async () => {
    const big = new Uint8Array(25 * MiB + 1).fill(7)
    const { code, out } = await publishRn({ 'assets/a.png': 'a1', 'assets/big.bin': big })
    expect(code).toBe(0)
    expect(fake.files).toHaveLength(1)
    const warnings = out.filter((line) => line.includes('warning:'))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('ios: warning: assets/big.bin is 26214401 bytes')
    expect(warnings[0]).toContain('listed as binary-only')
  })
})

describe('React Native: retries', () => {
  test('a file is retried twice on a 5xx and on a 400 hash_mismatch', async () => {
    await withoutWaits(async () => {
      fake.fileAnswer = (_sha, attempt) => (attempt === 1 ? 503 : attempt === 2 ? 400 : null)
      const { code } = await publishRn({ 'assets/a.png': 'a1' })
      expect(code).toBe(0)
      expect(fake.files).toHaveLength(3)
      expect(fake.posted).toHaveLength(1)
    })
  })

  test('a third failure stops the publish with nothing stored after it', async () => {
    await withoutWaits(async () => {
      fake.fileAnswer = () => 503
      const { code } = await publishRn({ 'assets/a.png': 'a1' })
      expect(code).toBe(1)
      expect(fake.files).toHaveLength(3)
      expect(fake.lists).toEqual([])
      expect(fake.posted).toEqual([])
    })
  })

  test('another 4xx is not retried', async () => {
    await withoutWaits(async () => {
      fake.fileAnswer = () => 403
      const { code } = await publishRn({ 'assets/a.png': 'a1' })
      expect(code).toBe(1)
      expect(fake.files).toHaveLength(1)
      expect(fake.posted).toEqual([])
    })
  })

  test('the first failed file stops new uploads from starting', async () => {
    await withoutWaits(async () => {
      fake.fileAnswer = () => 403
      const files: Record<string, string> = {}
      for (let i = 0; i < 20; i++) files[`assets/f${i}.png`] = `file ${i}`
      const { code } = await publishRn(files)
      expect(code).toBe(1)
      expect(fake.files.length).toBeLessThanOrEqual(4)
      expect(fake.posted).toEqual([])
    })
  })

  test('a 409 for the list publishes nothing', async () => {
    fake.listConflict = true
    const { code, error } = await publishRn(SIX)
    expect(code).toBe(1)
    expect(error).toContain('shipped file(s) are not stored; upload them first')
    expect(fake.events.at(-1)?.startsWith('list ')).toBe(true)
    expect(fake.posted).toEqual([])
  })
})

describe('React Native: gates', () => {
  test('--check with --no-assets is refused too', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    const { deps, calls } = bundleWith(SIX)
    const { code, error } = await run(await rnApp(), ['publish', '--check', '--platform', 'ios', '--no-assets'], {
      rnBuild: deps,
    })
    expect(code).toBe(1)
    expect(error).toContain('--no-assets is for NitroUI')
    expect(calls.bundle).toEqual([])
  })

  test('--no-assets exits 1 before anything is built', async () => {
    fake.frameworks.push(frameworkEntry(RN_ID))
    const { deps, calls } = bundleWith(SIX)
    const { code, error } = await run(await rnApp(), ['publish', '--platform', 'ios', '--no-assets'], {
      rnBuild: deps,
    })
    expect(code).toBe(1)
    expect(error).toContain('--no-assets is for NitroUI; a React Native release always lists its assets.')
    expect(calls.bundle).toEqual([])
    expect(fake.missingAsked).toEqual([])
    expect(fake.posted).toEqual([])
  })

  test('more than 100 MiB of distinct shipped files exits 1 and names the limit', async () => {
    const files: Record<string, Uint8Array> = {}
    for (let i = 0; i < 4; i++) files[`img/${i}.png`] = new Uint8Array(25 * MiB).fill(i + 1)
    files['img/extra.png'] = new Uint8Array([1])
    const { code, error } = await publishRn(files)
    expect(code).toBe(1)
    expect(error).toContain(
      'ios: This release ships 101 MiB of assets; the limit is 100 MiB. Move some files into the store build.',
    )
    expect(fake.files).toEqual([])
    expect(fake.lists).toEqual([])
    expect(fake.posted).toEqual([])
  }, 30_000)

  test('a bundle without __torqAssets exits 1 and says to update react-native-torq', async () => {
    const { code, error } = await publishRn(SIX, undefined, {
      code: "globalThis.__torqClient = {}\nconsole.log('app')\n",
    })
    expect(code).toBe(1)
    expect(error).toContain('does not contain __torqAssets')
    expect(error).toContain('Update react-native-torq.')
    expect(fake.files).toEqual([])
    expect(fake.posted).toEqual([])
  })

  test('a release that ships nothing needs no __torqAssets', async () => {
    const { code } = await publishRn({ 'drawable/a.xml': '<a/>' }, ['publish', '--platform', 'android'], {
      code: "globalThis.__torqClient = {}\nconsole.log('app')\n",
    })
    expect(code).toBe(0)
    expect(fake.files).toEqual([])
    expect(fake.lists).toHaveLength(1)
  })

  test('a server that predates assets exits 1 before any upload', async () => {
    fake.schema = 16
    const { code, error } = await publishRn(SIX)
    expect(code).toBe(1)
    expect(error).toContain('This server is too old for update assets. Run `torq deploy`')
    expect(error).not.toContain('--no-assets')
    expect(fake.files).toEqual([])
    expect(fake.posted).toEqual([])
  })
})

describe('React Native: warnings', () => {
  /** `n` distinct files. */
  const many = (n: number): Record<string, string> =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`assets/f${i}.png`, `file ${i}`]))

  const activeYesterday = (count: number) => [
    { releaseId: 'old', day: yesterday(), event: 'active', reason: '', count },
    { releaseId: 'old', day: yesterday(), event: 'downloaded', reason: '', count: 900_000 },
    { releaseId: 'old', day: new Date().toISOString().slice(0, 10), event: 'active', reason: '', count: 900_000 },
  ]

  test('the free-plan warning has its numbers and its lower-bound wording', async () => {
    fake.insightRows.push(...activeYesterday(5_001))
    // 5 files: 4 for every release, 1 for the list, 5 for the files = 10 each; 5,001 devices make 50,010.
    const { out } = await publishRn(many(5))
    const warning = out.find((line) => line.includes('devices were active yesterday')) as string
    expect(warning).toBe(
      'ios: warning: 5,001 iOS devices were active yesterday. Each makes at least 10 requests for this release (4 for every release, 6 for its assets): at least 50,010 on its first day, before other apps, channels and platforms on this account. The Workers Free plan allows 100,000 a day; above that, devices keep their current release until 00:00 UTC. Workers Paid lifts the limit.',
    )
  })

  test('no free-plan warning at or below 50,000 estimated requests', async () => {
    fake.insightRows.push(...activeYesterday(5_000))
    const { out } = await publishRn(many(5))
    expect(out.join('\n')).not.toContain('devices were active yesterday')
  })

  test('no free-plan warning without insights', async () => {
    const { code, out } = await publishRn(many(5))
    expect(code).toBe(0)
    expect(out.join('\n')).not.toContain('devices were active yesterday')
  })

  test('files the newest release already shipped are not counted', async () => {
    const first = await publishRn(many(10))
    expect(first.code).toBe(0)
    const list = fake.lists[0] as (typeof fake.lists)[number]
    fake.bundles.set(list.sha256, list.text)
    fake.releases.push({ manifest: (fake.posted[0] as (typeof fake.posted)[number]).manifest })
    fake.insightRows.push(...activeYesterday(10_000))
    fake.posted.length = 0
    // One file changes: 4 + 1 + 1 = 6 each, 60,000 in all. Counting every file it would be 15 each.
    const changed = { ...many(10), 'assets/f0.png': 'a new f0' }
    const { out } = await publishRn(changed)
    const warning = out.find((line) => line.includes('devices were active yesterday')) as string
    expect(warning).toContain('10,000 iOS devices were active yesterday. Each makes at least 6 requests')
    expect(warning).toContain('(4 for every release, 2 for its assets): at least 60,000')
  })

  test('a release with the same list as the newest still costs 4 + 1 requests a device', async () => {
    await publishRn(many(10))
    const list = fake.lists[0] as (typeof fake.lists)[number]
    fake.bundles.set(list.sha256, list.text)
    fake.releases.push({ manifest: (fake.posted[0] as (typeof fake.posted)[number]).manifest })
    fake.insightRows.push(...activeYesterday(20_000))
    const { out } = await publishRn(many(10))
    const warning = out.find((line) => line.includes('devices were active yesterday')) as string
    expect(warning).toContain('20,000 iOS devices were active yesterday. Each makes at least 5 requests')
    expect(warning).toContain('(4 for every release, 1 for its assets): at least 100,000')
  })

  test('more than 50 shipped files add the line about a device that has none of them', async () => {
    const { out } = await publishRn(many(51))
    expect(out).toContain(
      'ios: warning: A device that has none of the shipped files makes 56 requests for this release: a new install of an old store build, an iOS app with RCTUseAssetCatalog on its first release with files, or an Android build without the asset index.',
    )
  })

  test('50 shipped files do not', async () => {
    const { out } = await publishRn(many(50))
    expect(out.join('\n')).not.toContain('A device that has none of the shipped files')
  })

  test('--dry-run prints the warnings and uploads nothing', async () => {
    fake.insightRows.push(...activeYesterday(20_000))
    fake.frameworks.push(frameworkEntry(RN_ID))
    const { deps } = bundleWith(many(51))
    const { code, out } = await run(await rnApp(), ['publish', '--dry-run', '--platform', 'ios'], { rnBuild: deps })
    expect(code).toBe(0)
    const text = out.join('\n')
    expect(text).toContain('ios: assets: 51 files, ')
    expect(text).toContain('51 ship in the update')
    expect(text).toContain('20,000 iOS devices were active yesterday')
    expect(text).toContain('A device that has none of the shipped files makes 56 requests')
    expect(fake.missingAsked).toEqual([])
    expect(fake.files).toEqual([])
    expect(fake.lists).toEqual([])
    expect(fake.posted).toEqual([])
  })
})

// --- NitroUI ---

const FONT_A = `nitro_font_${'a'.repeat(64)}`
const FONT_B = `nitro_font_${'b'.repeat(64)}`

const font = (name: string, format: string, bytes: number[] | Uint8Array): SplitFont => ({
  name,
  format,
  bytes: new Uint8Array(bytes) as Uint8Array<ArrayBuffer>,
})

const fakeBytecode = new Uint8Array([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f, 96, 0, 0, 0, 1, 2, 3])

/** NitroUI's steps, faked: the split reports `fonts`, and the app code holds the marker unless told not to. */
function nitroDeps(fonts: SplitFont[], options: { marker?: boolean } = {}): BuildDeps {
  const extra = `${options.marker === false ? '' : 'globalThis.__torqAssets = 1;'} ${fonts.map((f) => `"${f.name}"`).join(';')}`
  return {
    resolve: async () => ({ cliDir: '/cli', bundlerDir: '/bundler', hermesDir: '/hermes', cliVersion: '0.3.0' }),
    split: async () => ({ app: sampleAppCode(extra), fonts }),
    compile: async () => ({ bytecode: new Uint8Array(fakeBytecode) }),
  }
}

async function nitroApp(torq: Record<string, unknown> = {}): Promise<string> {
  const root = await makeApp({ name: 'MyApp', ios: { project: 'ios/Native.xcodeproj' } })
  const keys = await generateKeyPair()
  await Bun.write(join(root, '.torq/private-key.pem'), keys.privatePem)
  await Bun.write(join(root, '.torq/public-key.txt'), `${keys.keyId}:${keys.publicSpkiBase64}\n`)
  await Bun.write(
    join(root, 'torq.json'),
    JSON.stringify({
      appId: 'myapp',
      channel: 'production',
      server: fake.url,
      console: fake.url,
      workerName: 'torq',
      ...torq,
    }),
  )
  return root
}

async function publishNitro(
  fonts: SplitFont[],
  argv: string[] = ['publish', '--platform', 'ios'],
  options: { marker?: boolean; torq?: Record<string, unknown> } = {},
): Promise<Ran> {
  fake.frameworks.push(frameworkEntry(FRAMEWORK_ID))
  return run(await nitroApp(options.torq), argv, { build: nitroDeps(fonts, options) })
}

describe('NitroUI', () => {
  const fonts = [font(FONT_B, 'ttf', [2, 2]), font(FONT_A, 'otf', [1, 1, 1])]

  test('lists each font, sends it, then the list, then the release', async () => {
    const { code, out } = await publishNitro(fonts)
    expect(code).toBe(0)
    const list = fake.lists[0] as (typeof fake.lists)[number]
    const parsed = JSON.parse(list.text) as { files: { key: string; from: string; size: number }[] }
    expect(parsed.files.map((f) => [f.key, f.from, f.size])).toEqual([
      [`fonts/${FONT_A}.otf`, 'update', 3],
      [`fonts/${FONT_B}.ttf`, 'update', 2],
    ])
    expect(fake.files.map((f) => Array.from(f.bytes)).sort()).toEqual([
      [1, 1, 1],
      [2, 2],
    ])
    expect(fake.events.map((e) => e.split(' ')[0])).toEqual(['file', 'file', 'list', 'release'])
    expect(parseManifest((fake.posted[0] as (typeof fake.posted)[number]).manifest).assets?.sha256).toBe(list.sha256)
    expect(out).toContain('ios: Assets: 2 files, 5 B. Uploaded 2 files (5 B) and the list.')
  })

  test('the manifest still names every font the app code holds, as in 0.4', async () => {
    await publishNitro(fonts)
    const manifest = parseManifest((fake.posted[0] as (typeof fake.posted)[number]).manifest)
    expect(manifest.requires.fonts).toEqual([FONT_A, FONT_B])
  })

  test('--no-assets names no list and sends nothing, even to a server that predates assets', async () => {
    fake.schema = 16
    const { code } = await publishNitro(fonts, ['publish', '--platform', 'ios', '--no-assets'])
    expect(code).toBe(0)
    expect(fake.missingAsked).toEqual([])
    expect(fake.files).toEqual([])
    expect(fake.lists).toEqual([])
    expect(parseManifest((fake.posted[0] as (typeof fake.posted)[number]).manifest)).not.toHaveProperty('assets')
  })

  test('an app that imports no fonts has no list and needs no new server', async () => {
    fake.schema = 16
    const { code } = await publishNitro([])
    expect(code).toBe(0)
    expect(fake.missingAsked).toEqual([])
    expect(parseManifest((fake.posted[0] as (typeof fake.posted)[number]).manifest)).not.toHaveProperty('assets')
  })

  test('a server that predates assets exits 1 and names --no-assets', async () => {
    fake.schema = 16
    const { code, error } = await publishNitro(fonts)
    expect(code).toBe(1)
    expect(error).toContain('This server is too old for update assets. Run `torq deploy`')
    expect(error).toContain('--no-assets')
    expect(fake.files).toEqual([])
    expect(fake.posted).toEqual([])
  })

  test('app code without __torqAssets exits 1 and says to update nitro-ui-torq to 0.5', async () => {
    const { code, error } = await publishNitro(fonts, undefined, { marker: false })
    expect(code).toBe(1)
    expect(error).toContain('does not contain __torqAssets')
    expect(error).toContain('Update nitro-ui-torq to 0.5, or publish with --no-assets.')
    expect(fake.files).toEqual([])
    expect(fake.posted).toEqual([])
  })

  test('no console in torq.json exits 1', async () => {
    fake.rows.push(binaryRow(FRAMEWORK_ID, { framework: 'nitro-ui' }))
    const { code, error } = await publishNitro(fonts, undefined, { torq: { console: null } })
    expect(code).toBe(1)
    expect(error).toContain('torq.json has no console, which stores the asset list.')
    expect(fake.posted).toEqual([])
  })

  test('more than 4 MiB of fonts warns and still ships', async () => {
    const { code, out } = await publishNitro([font(FONT_A, 'otf', new Uint8Array(4 * MiB + 1).fill(3))])
    expect(code).toBe(0)
    const warning = out.find((line) => line.includes('of fonts.')) as string
    expect(warning).toContain('ios: warning: This release ships 4194305 bytes of fonts.')
    expect(fake.files).toHaveLength(1)
  })

  test('a 409 for the list publishes nothing', async () => {
    fake.listConflict = true
    const { code, error } = await publishNitro(fonts)
    expect(code).toBe(1)
    expect(error).toContain('shipped file(s) are not stored')
    expect(fake.posted).toEqual([])
  })

  test('--dry-run reads the fonts, prints the line, and uploads nothing', async () => {
    const { code, out } = await publishNitro(fonts, ['publish', '--dry-run', '--platform', 'ios'])
    expect(code).toBe(0)
    expect(out).toContain('ios: assets: 2 files, 5 B; 2 ship in the update (5 B)')
    expect(out).toContain('server: takes update assets (schema 17)')
    expect(fake.missingAsked).toEqual([])
    expect(fake.files).toEqual([])
    expect(fake.lists).toEqual([])
    expect(fake.posted).toEqual([])
  })

  test('--dry-run fails on a gate, with nothing uploaded', async () => {
    const { code, error, out } = await publishNitro(fonts, ['publish', '--dry-run', '--platform', 'ios'], {
      torq: { console: null },
    })
    expect(code).toBe(1)
    expect(out.join('\n')).toContain('ios: problem: torq.json has no console')
    expect(error).toContain('1 problem(s) with update assets; see above')
    expect(fake.files).toEqual([])
  })

  test('--dry-run only warns when the SDK lacks __torqAssets, and names --no-assets', async () => {
    const { code, out } = await publishNitro(fonts, ['publish', '--dry-run', '--platform', 'ios'], { marker: false })
    expect(code).toBe(0)
    const line = out.find((l) => l.includes('does not contain __torqAssets')) as string
    expect(line).toStartWith('ios: warning: ')
    expect(line).toContain('or publish with --no-assets')
    expect(fake.files).toEqual([])
  })

  test('--dry-run only warns about a server that predates assets, and names --no-assets', async () => {
    fake.schema = 16
    const { code, out } = await publishNitro(fonts, ['publish', '--dry-run', '--platform', 'ios'])
    expect(code).toBe(0)
    const line = out.find((l) => l.includes('is too old for update assets')) as string
    expect(line).toStartWith('warning: server: schema 16')
    expect(line).toContain('A NitroUI release can also publish with --no-assets.')
  })

  test('a font over 25 MiB exits 1 before anything is uploaded', async () => {
    const big = { ...font(FONT_A, 'otf', [1]), bytes: new Uint8Array(25 * MiB + 1).fill(1) }
    const { code, error } = await publishNitro([big])
    expect(code).toBe(1)
    expect(error).toContain(`the asset fonts/${FONT_A}.otf is 26214401 bytes, over the 25 MiB`)
    expect(fake.files).toEqual([])
    expect(fake.posted).toEqual([])
  })
})
