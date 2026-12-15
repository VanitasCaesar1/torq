import { describe, expect, test } from 'bun:test'
import {
  ASSET_FILE_MAX_BYTES,
  ASSET_LIST_MAX_ENTRIES,
  AssetListError,
  assetKeyProblem,
  canonicalAssetList,
  distinctShipped,
  parseAssetList,
  type AssetListRule,
} from '../src'
import file from './vectors/asset-list.json'

const RULES: AssetListRule[] = [
  'list_too_large',
  'json',
  'v',
  'top_level_key',
  'files_count',
  'entry_fields',
  'key',
  'key_order',
  'sha256',
  'size',
  'from',
  'same_hash_size',
  'file_too_large',
  'shipped_too_large',
]

function outcome(list: string, strict: boolean): string {
  try {
    parseAssetList(list, { strict })
    return 'ok'
  } catch (error) {
    if (error instanceof AssetListError) return error.rule
    throw error
  }
}

describe('asset list vectors', () => {
  test('there is at least one vector per rule', () => {
    const served = new Set(file.vectors.map((v) => v.server))
    for (const rule of RULES) expect(served.has(rule)).toBe(true)
  })

  test('the generator covers the sizes the design names', () => {
    const names = file.vectors.map((v) => v.name)
    for (const name of [
      '10,000 entries',
      '10,001 entries',
      'exactly 100 MiB of distinct shipped files',
      '100 MiB + 1 byte of distinct shipped files',
      'a file shipped twice is counted once',
      'the same hash with a different size',
      'an extra top-level key',
    ]) {
      expect(names).toContain(name)
    }
  })

  for (const vector of file.vectors) {
    test(vector.name, () => {
      expect(outcome(vector.list, true)).toBe(vector.server)
      expect(outcome(vector.list, false) === 'ok' ? 'ok' : 'invalid').toBe(vector.device)
    })
  }
})

describe('asset list helpers', () => {
  const entry = (key: string, sha: string, size: number, from: 'update' | 'binary' = 'update') => ({
    key,
    sha256: sha.repeat(64),
    size,
    from,
  })

  test('the error names its rule', () => {
    expect(() => parseAssetList('{', { strict: true })).toThrow('asset list is invalid: json')
  })

  test('a canonical list parses back to itself, and keeps the bytes it was given', () => {
    const list = { v: 1 as const, files: [entry('a.png', 'a', 5), entry('b.png', 'b', 6, 'binary')] }
    const text = canonicalAssetList(list)
    expect(text).toBe(
      `{"files":[{"from":"update","key":"a.png","sha256":"${'a'.repeat(64)}","size":5},` +
        `{"from":"binary","key":"b.png","sha256":"${'b'.repeat(64)}","size":6}],"v":1}`,
    )
    expect(parseAssetList(text, { strict: true })).toEqual(list)
  })

  test('distinctShipped counts each hash once and skips binary-only entries', () => {
    const list = {
      v: 1 as const,
      files: [
        entry('a.png', 'a', 5),
        entry('b.png', 'a', 5),
        entry('c.png', 'b', 7),
        entry('d.png', 'c', 100, 'binary'),
      ],
    }
    expect(distinctShipped(list)).toEqual({ count: 2, bytes: 12 })
  })

  test('assetKeyProblem is null for a valid key and names the broken part otherwise', () => {
    expect(assetKeyProblem('assets/src/img/logo@3x.png')).toBeNull()
    expect(assetKeyProblem('')).toContain('empty')
    expect(assetKeyProblem('main.hbc')).toContain('bundle')
    expect(assetKeyProblem('a//b.png')).toContain('empty part')
    expect(assetKeyProblem('a/.b.png')).toBeNull()
    expect(assetKeyProblem('a/.pnpm/b.png')).toBeNull()
    expect(assetKeyProblem('a/../b.png')).toContain('..')
    expect(assetKeyProblem('a/./b.png')).toContain('a part is .')
    expect(assetKeyProblem('assets/[metro-watchFolders]/0/node_modules/.pnpm/p/a@2x.png')).toBeNull()
    expect(
      assetKeyProblem('assets/node_modules/.pnpm/@x+y@2.0.0_patch_hash=abc123_peer@1.0.0/node_modules/@x/y/a@2x.png'),
    ).toBeNull()
    expect(assetKeyProblem('a{b}.png')).toContain('character')
    expect(assetKeyProblem('a b.png')).toContain('character')
    expect(assetKeyProblem('logo')).toContain('extension')
    expect(assetKeyProblem(`${'a'.repeat(509)}.png`)).toContain('512')
  })

  test('the caps are the design’s', () => {
    expect(ASSET_LIST_MAX_ENTRIES).toBe(10_000)
    expect(ASSET_FILE_MAX_BYTES).toBe(25 * 1024 * 1024)
  })
})
