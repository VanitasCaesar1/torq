// The asset list a manifest's `assets` names (docs/designs/update-assets.md, section 1). The console Worker checks a
// list with `strict: true` when the CLI uploads it; a device checks it with `strict: false` when it downloads it.
import { HEX64, isRecord } from './guards'
import { canonicalJson } from './manifest'

export interface AssetEntry {
  /** Path relative to the bundle file's folder, '/' between parts. */
  key: string
  /** 64 lowercase hex, of the file's bytes. */
  sha256: string
  /** Bytes, a positive safe integer. */
  size: number
  /** `update`: the server stores it and a device may download it. `binary`: the binary must already have it. */
  from: 'update' | 'binary'
}

export interface AssetList {
  v: 1
  /** Sorted by key, 1 to `ASSET_LIST_MAX_ENTRIES`. */
  files: AssetEntry[]
}

export const ASSET_LIST_MAX_ENTRIES = 10_000
export const ASSET_LIST_MAX_BYTES = 2 * 1024 * 1024
export const ASSET_FILE_MAX_BYTES = 25 * 1024 * 1024
export const ASSET_SHIPPED_MAX_BYTES = 100 * 1024 * 1024
/** `POST /v1/dash/assets/missing` takes a full list's files and the list itself. */
export const ASSET_MISSING_MAX = ASSET_LIST_MAX_ENTRIES + 1

/** One value per rule, in the order they are checked. Each is the end of the 400 message the server sends. */
export type AssetListRule =
  | 'list_too_large'
  | 'json'
  | 'v'
  | 'top_level_key'
  | 'files_count'
  | 'entry_fields'
  | 'key'
  | 'key_order'
  | 'sha256'
  | 'size'
  | 'from'
  | 'same_hash_size'
  | 'file_too_large'
  | 'shipped_too_large'

export class AssetListError extends Error {
  override name = 'AssetListError'
  constructor(readonly rule: AssetListRule) {
    super(`asset list is invalid: ${rule}`)
  }
}

// A package manager's virtual store (`node_modules/.pnpm/<package>_<peers>/node_modules/...`) puts a long path and a
// part that starts with a dot into the key Metro gives an iOS asset, so both are allowed. Only `.` and `..` are not.
// A dependency outside the app folder (a monorepo's watch folder) gets `[metro-watchFolders]/<n>/` in its key, so `[`
// and `]` are allowed too. None of these characters is special in a store file name, which is a hash.
const KEY_MAX_LENGTH = 512
const KEY = /^(?!main\.hbc$)(?:(?!\.\.?\/)[\w.@+=[\]-]+\/)*[\w.@+=[\]-]*\.[A-Za-z0-9]{1,8}$/
const ENTRY_FIELDS = ['key', 'sha256', 'size', 'from']

/** What is wrong with `key`, in a few words, or null when it is a valid key. For the CLI's messages. */
export function assetKeyProblem(key: string): string | null {
  if (key.length === 0) return 'it is empty'
  if (key.length > KEY_MAX_LENGTH) return `it is longer than ${KEY_MAX_LENGTH} characters`
  if (key === 'main.hbc') return 'main.hbc is the bundle'
  const parts = key.split('/')
  for (const part of parts) {
    if (part.length === 0) return 'it has an empty part'
    if (part === '.' || part === '..') return `a part is ${part}`
    if (!/^[\w.@+=[\]-]+$/.test(part)) return 'it uses a character other than letters, digits and _ . @ + - = [ ]'
  }
  const last = parts[parts.length - 1] as string
  if (!/\.[A-Za-z0-9]{1,8}$/.test(last)) return 'it has no extension of 1 to 8 letters or digits'
  return KEY.test(key) ? null : 'it is not a valid path'
}

const isSize = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

/** The distinct shipped files: each SHA-256 counts once, and binary-only entries do not count. */
export function distinctShipped(list: AssetList): { count: number; bytes: number } {
  const seen = new Set<string>()
  let bytes = 0
  for (const entry of list.files) {
    if (entry.from !== 'update' || seen.has(entry.sha256)) continue
    seen.add(entry.sha256)
    bytes += entry.size
  }
  return { count: seen.size, bytes }
}

/**
 * Parses a list and checks every rule of section 1, the first broken one deciding the error. `strict` also refuses
 * top-level keys other than `v` and `files`; a device leaves it off so a later release can add one.
 */
export function parseAssetList(text: string, options: { strict: boolean }): AssetList {
  if (text.length > ASSET_LIST_MAX_BYTES || new TextEncoder().encode(text).byteLength > ASSET_LIST_MAX_BYTES) {
    throw new AssetListError('list_too_large')
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new AssetListError('json')
  }
  if (!isRecord(raw)) throw new AssetListError('json')
  if (raw.v !== 1) throw new AssetListError('v')
  if (options.strict && Object.keys(raw).some((key) => key !== 'v' && key !== 'files')) {
    throw new AssetListError('top_level_key')
  }
  const files = raw.files
  if (!Array.isArray(files) || files.length < 1 || files.length > ASSET_LIST_MAX_ENTRIES) {
    throw new AssetListError('files_count')
  }
  const entries: Record<string, unknown>[] = []
  for (const item of files) {
    if (!isRecord(item)) throw new AssetListError('entry_fields')
    const names = Object.keys(item)
    if (names.length !== ENTRY_FIELDS.length || !ENTRY_FIELDS.every((name) => names.includes(name))) {
      throw new AssetListError('entry_fields')
    }
    entries.push(item)
  }
  for (const entry of entries) {
    if (typeof entry.key !== 'string' || entry.key.length > KEY_MAX_LENGTH || !KEY.test(entry.key)) {
      throw new AssetListError('key')
    }
  }
  for (let i = 1; i < entries.length; i++) {
    if ((entries[i - 1]!.key as string) >= (entries[i]!.key as string)) throw new AssetListError('key_order')
  }
  for (const entry of entries) {
    if (typeof entry.sha256 !== 'string' || !HEX64.test(entry.sha256)) throw new AssetListError('sha256')
  }
  for (const entry of entries) if (!isSize(entry.size)) throw new AssetListError('size')
  for (const entry of entries) if (entry.from !== 'update' && entry.from !== 'binary') throw new AssetListError('from')

  const list = { v: 1, files: entries as unknown as AssetEntry[] } satisfies AssetList
  const sizes = new Map<string, number>()
  for (const entry of list.files) {
    const known = sizes.get(entry.sha256)
    if (known !== undefined && known !== entry.size) throw new AssetListError('same_hash_size')
    sizes.set(entry.sha256, entry.size)
  }
  for (const entry of list.files) {
    if (entry.from === 'update' && entry.size > ASSET_FILE_MAX_BYTES) throw new AssetListError('file_too_large')
  }
  if (distinctShipped(list).bytes > ASSET_SHIPPED_MAX_BYTES) throw new AssetListError('shipped_too_large')
  return list
}

/** The list as it is stored and hashed: canonical JSON, the same as the manifest's. */
export function canonicalAssetList(list: AssetList): string {
  return canonicalJson({
    v: list.v,
    files: list.files.map(({ key, sha256, size, from }) => ({ key, sha256, size, from })),
  })
}
