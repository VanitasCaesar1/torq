// Generates vectors/asset-list.json for the TypeScript, Swift and Kotlin tests of the asset list rules
// (docs/designs/update-assets.md, section 1), and appends two manifests that name an asset list to vectors/signing.json.
// Run: bun packages/torq-protocol/test/generate-asset-list-vectors.ts
//
// The list vectors are deterministic: no keys and no random ids, so a second run writes the same bytes. The signing
// vectors keep every entry already in the file byte for byte; each of the two is appended only when it is absent, and
// `generate-vectors.ts` is not run.
import {
  ASSET_FILE_MAX_BYTES,
  ASSET_LIST_MAX_ENTRIES,
  ASSET_SHIPPED_MAX_BYTES,
  canonicalAssetList,
  canonicalManifest,
  generateKeyPair,
  sha256Hex,
  signManifest,
  verifyManifest,
  type AssetEntry,
  type AssetListRule,
} from '../src'
import { sampleManifest } from './helpers'

interface ListVector {
  name: string
  /** The exact bytes of the list. */
  list: string
  /** `parseAssetList(list, { strict: true })`: 'ok', or the rule it breaks. */
  server: 'ok' | AssetListRule
  /** `parseAssetList(list, { strict: false })`, which a device runs: 'ok' or 'invalid'. */
  device: 'ok' | 'invalid'
}

const MiB = 1024 * 1024
const hash = (n: number) => new Bun.CryptoHasher('sha256').update(`file ${n}`).digest('hex')
const entry = (key: string, n: number, size = 100 + n, from: 'update' | 'binary' = 'update'): AssetEntry => ({
  key,
  sha256: hash(n),
  size,
  from,
})
const listOf = (files: unknown[], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ v: 1, files, ...extra })
const canonical = (files: AssetEntry[]): string => canonicalAssetList({ v: 1, files })

const vectors: ListVector[] = []
const ok = (name: string, list: string, device: 'ok' = 'ok') => vectors.push({ name, list, server: 'ok', device })
const bad = (name: string, rule: AssetListRule, list: string) =>
  vectors.push({ name, list, server: rule, device: 'invalid' })

// Accepted: the keys Spike 2 lists.
ok('React Native iOS keys', canonical([entry('assets/src/img/logo@2x.png', 1), entry('assets/src/img/logo@3x.png', 2)]))
ok(
  'React Native Android keys',
  canonical([
    entry('drawable-mdpi/src_img_logo.png', 3),
    entry('drawable-xxhdpi/src_img_logo.png', 4),
    entry('raw/sound_ding.mp3', 5),
  ]),
)
ok('NitroUI font keys', canonical([entry('fonts/Inter-Bold.ttf', 6), entry('fonts/Inter-Regular.otf', 7)]))
ok('an uppercase extension', canonical([entry('assets/photo.JPG', 8)]))
ok('a binary-only entry', canonical([entry('assets/a.png', 9, 10, 'binary'), entry('assets/b.png', 10)]))
ok(
  'whitespace and key order in the text do not matter',
  `{ "files": [ {"from":"update","size":5,"sha256":"${hash(11)}","key":"a.png"} ], "v": 1 }`,
)
ok('a one-entry list', canonical([entry('a.png', 12)]))
ok('a key of exactly 200 characters', canonical([entry(`${'a'.repeat(196)}.png`, 13)]))
ok('a key of exactly 512 characters', canonical([entry(`${'a'.repeat(508)}.png`, 15)]))
ok('a part with dots, plus and at signs', canonical([entry('assets/a.b+c@2x.min.png', 14)]))
ok(
  'a pnpm virtual store path: parts that start with a dot',
  canonical([
    entry(
      'assets/node_modules/.pnpm/@react-navigation+elements@2.3.1_@react-navigation+native@7.0.0_react-native@0.89.0/node_modules/@react-navigation/elements/lib/module/assets/back-icon@2x.png',
      16,
    ),
  ]),
)
ok('a Bun isolated install path', canonical([entry('assets/node_modules/.bun/pkg@1.0.0/node_modules/pkg/a.png', 17)]))
ok(
  'a monorepo watch folder: square brackets in a part',
  canonical([
    entry('assets/[metro-watchFolders]/0/node_modules/.pnpm/pkg@1.0.0/node_modules/pkg/lib/back-icon@2x.png', 20),
  ]),
)
ok(
  'a patched pnpm dependency: = in a part',
  canonical([
    entry('assets/node_modules/.pnpm/@x+y@2.0.0_patch_hash=abc123_peer@1.0.0/node_modules/@x/y/back-icon@2x.png', 21),
  ]),
)
ok(
  'a part of three dots, and a file that starts with a dot',
  canonical([entry('a/.../.b.png', 18), entry('c/..png', 19)]),
)

// Top-level keys: the server refuses, a device ignores.
vectors.push({
  name: 'an extra top-level key',
  list: listOf([entry('a.png', 15)], { packs: [] }),
  server: 'top_level_key',
  device: 'ok',
})

// One case per rule, in the order the rules are checked.
bad(
  'over 2 MiB of text',
  'list_too_large',
  JSON.stringify({ v: 1, files: [entry('a.png', 16)], pad: 'x'.repeat(2 * MiB) }),
)
bad('not JSON', 'json', '{"v":1,')
bad('JSON that is not an object', 'json', '[1]')
bad('v is 2', 'v', listOf([entry('a.png', 17)]).replace('"v":1', '"v":2'))
bad('v is missing', 'v', JSON.stringify({ files: [entry('a.png', 17)] }))
bad('no files', 'files_count', listOf([]))
bad('files is not an array', 'files_count', JSON.stringify({ v: 1, files: {} }))
bad('an entry with an extra field', 'entry_fields', listOf([{ ...entry('a.png', 18), ext: 'png' }]))
bad('an entry with a missing field', 'entry_fields', listOf([{ key: 'a.png', sha256: hash(19), size: 3 }]))
bad('an entry that is not an object', 'entry_fields', listOf(['a.png']))
for (const [name, key] of [
  ['a key with ../', '../a.png'],
  ['a key with a/../', 'a/../b.png'],
  ['a key with a leading slash', '/a.png'],
  ['a key with an empty part', 'a//b.png'],
  ['a key with ./', 'a/./b.png'],
  ['a key that starts with ./', './a.png'],
  ['a key that ends with a part of ..', 'a/b/..'],
  ['a key with only dots', '..'],
  ['main.hbc', 'main.hbc'],
  ['a key with no extension', 'assets/logo'],
  ['a key with a space', 'assets/my logo.png'],
  ['a key with a backslash', 'assets\\logo.png'],
  ['a key with a non-ASCII name', 'assets/logé.png'],
  ['an extension of 9 characters', 'a.abcdefghi'],
  ['a key of 513 characters', `${'a'.repeat(509)}.png`],
  ['an empty key', ''],
] as const) {
  bad(name, 'key', listOf([{ ...entry('a.png', 20), key }]))
}
bad('a key that is not a string', 'key', listOf([{ ...entry('a.png', 20), key: 5 }]))
bad('unsorted keys', 'key_order', listOf([entry('b.png', 21), entry('a.png', 22)]))
bad('a duplicate key', 'key_order', listOf([entry('a.png', 23), entry('a.png', 24)]))
bad('an uppercase key sorts before a lowercase one', 'key_order', listOf([entry('b.png', 25), entry('B.png', 26)]))
bad('an uppercase sha256', 'sha256', listOf([{ ...entry('a.png', 27), sha256: hash(27).toUpperCase() }]))
bad('a short sha256', 'sha256', listOf([{ ...entry('a.png', 28), sha256: 'abc' }]))
bad('a size of zero', 'size', listOf([entry('a.png', 29, 0)]))
bad('a fractional size', 'size', listOf([entry('a.png', 30, 1.5)]))
bad('a size past the safe integers', 'size', listOf([entry('a.png', 31, 2 ** 53)]))
bad('a size that is a string', 'size', listOf([{ ...entry('a.png', 32), size: '5' }]))
bad('an unknown from', 'from', listOf([{ ...entry('a.png', 33), from: 'cdn' }]))
bad(
  'the same hash with a different size',
  'same_hash_size',
  listOf([entry('a.png', 34, 10), { ...entry('b.png', 34, 11) }]),
)
bad('a shipped file of 25 MiB + 1 byte', 'file_too_large', listOf([entry('a.png', 35, ASSET_FILE_MAX_BYTES + 1)]))
ok('a shipped file of exactly 25 MiB', canonical([entry('a.png', 36, ASSET_FILE_MAX_BYTES)]))
ok('a binary-only file over 25 MiB', canonical([entry('a.png', 37, ASSET_FILE_MAX_BYTES + 1, 'binary')]))

// Counts and totals.
const many = (count: number) =>
  Array.from({ length: count }, (_, i) => entry(`assets/img/${String(i).padStart(5, '0')}.png`, 1000 + i))
ok('10,000 entries', canonical(many(ASSET_LIST_MAX_ENTRIES)))
bad('10,001 entries', 'files_count', canonical(many(ASSET_LIST_MAX_ENTRIES + 1)))
const four = [0, 1, 2, 3].map((i) => entry(`big/${i}.bin`, 2000 + i, ASSET_FILE_MAX_BYTES))
ok('exactly 100 MiB of distinct shipped files', canonical(four))
bad(
  '100 MiB + 1 byte of distinct shipped files',
  'shipped_too_large',
  canonical([...four, entry('big/small.bin', 2004, 1)]),
)
ok(
  'a file shipped twice is counted once',
  canonical(
    [...four, { ...entry('big/copy.bin', 2000, ASSET_FILE_MAX_BYTES) }].sort((a, b) => (a.key < b.key ? -1 : 1)),
  ),
)
ok(
  'binary-only entries do not count toward the total',
  canonical([...four, entry('big/binary.bin', 2005, ASSET_FILE_MAX_BYTES, 'binary')]),
)
if (ASSET_SHIPPED_MAX_BYTES !== 100 * MiB) throw new Error('the vectors assume a 100 MiB cap')

await Bun.write(new URL('./vectors/asset-list.json', import.meta.url), JSON.stringify({ vectors }, null, 1) + '\n')
console.log(`wrote ${vectors.length} asset list vectors`)

// Two signed manifests that name a list, appended to signing.json only when they are absent.
interface SigningVector {
  name: string
  valid: boolean
  publicSpkiBase64: string
  manifest: string
  signature: string
}
const signingFile = new URL('./vectors/signing.json', import.meta.url)
const existing = (await Bun.file(signingFile).json()) as SigningVector[]
const appended: SigningVector[] = []

async function append(name: string, files: AssetEntry[], overrides: Parameters<typeof sampleManifest>[0]) {
  if (existing.some((v) => v.name === name)) return
  const list = canonicalAssetList({ v: 1, files })
  const key = await generateKeyPair()
  const manifest = canonicalManifest(
    sampleManifest({
      id: Bun.randomUUIDv7(),
      keyId: key.keyId,
      assets: { sha256: await sha256Hex(list), size: new TextEncoder().encode(list).byteLength },
      ...overrides,
    }),
  )
  const signature = await signManifest(manifest, key.privatePem)
  if (!(await verifyManifest(manifest, signature, key.publicSpkiBase64))) throw new Error(`self-check failed: ${name}`)
  appended.push({ name, valid: true, publicSpkiBase64: key.publicSpkiBase64, manifest, signature })
}

await append(
  'valid: react-native manifest with assets',
  [entry('assets/src/img/logo@2x.png', 1), entry('assets/src/img/logo@3x.png', 2, 300, 'binary')],
  { framework: 'react-native', requires: { classes: [], images: [], fonts: [] } },
)
const font = `nitro_font_${hash(6)}`
await append(
  'valid: nitro-ui manifest with assets and a font',
  [{ ...entry('fonts/Inter-Bold.ttf', 6), from: 'update' }],
  {
    requires: { classes: [], images: [], fonts: [font] },
  },
)
if (appended.length > 0) {
  await Bun.write(signingFile, JSON.stringify([...existing, ...appended], null, 2) + '\n')
  console.log(`appended ${appended.map((v) => `"${v.name}"`).join(', ')} to signing.json`)
}
