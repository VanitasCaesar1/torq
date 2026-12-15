// Collects the files a React Native bundle command wrote and makes the asset list from them (update-assets.md,
// section 7). Until UA PR 6 every entry is `from: "binary"`: the device checks that its build holds the file, and
// nothing is uploaded but the list.
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  assetKeyProblem,
  canonicalAssetList,
  sha256Hex,
  ASSET_LIST_MAX_ENTRIES,
  type AssetEntry,
  type AssetList,
} from 'torq-protocol'

export interface CollectedAssets {
  list: AssetList
  /** The list as it is stored and hashed. */
  text: string
  bytes: Uint8Array<ArrayBuffer>
  /** The SHA-256 and size of `bytes`: what the manifest's `assets` field holds. */
  sha256: string
  size: number
  /** The sum of the listed files' sizes. */
  totalBytes: number
}

/** Every file under `dir`, as a path relative to it with `/` between parts. A missing folder holds none. */
async function walk(dir: string, prefix = ''): Promise<string[]> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return []
    throw error
  }
  const found: string[] = []
  for (const entry of entries) {
    const key = `${prefix}${entry.name}`
    if (entry.isDirectory()) found.push(...(await walk(join(dir, entry.name), `${key}/`)))
    else if (entry.isFile()) found.push(key)
  }
  return found
}

/** The entries of every file under `assetsDir`, sorted by key. Null when the bundle command wrote none. */
export async function collectRnAssets(assetsDir: string): Promise<CollectedAssets | null> {
  const keys = (await walk(assetsDir)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  if (keys.length === 0) return null
  const files: AssetEntry[] = []
  let totalBytes = 0
  for (const key of keys) {
    const data = new Uint8Array(await readFile(join(assetsDir, key)))
    files.push({ key, sha256: await sha256Hex(data), size: data.byteLength, from: 'binary' })
    totalBytes += data.byteLength
  }
  const list: AssetList = { v: 1, files }
  const text = canonicalAssetList(list)
  const bytes = new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>
  return { list, text, bytes, sha256: await sha256Hex(bytes), size: bytes.byteLength, totalBytes }
}

/**
 * What stops a publish before anything is uploaded or signed (section 7, gate 4): a key that breaks the key rule, with
 * the file named, and more entries than a list may hold. A zero-byte file is also refused, as the list's sizes are
 * positive.
 */
export function assetProblems(assets: CollectedAssets): string[] {
  const problems: string[] = []
  for (const entry of assets.list.files) {
    const problem = assetKeyProblem(entry.key)
    if (problem !== null) {
      problems.push(`the asset ${entry.key} cannot be listed: ${problem}. Rename the file, or move it out of the app.`)
    }
  }
  if (assets.list.files.length > ASSET_LIST_MAX_ENTRIES) {
    problems.push(
      `This release lists ${assets.list.files.length} asset files; the limit is ${ASSET_LIST_MAX_ENTRIES}. Remove files from the app, or bundle them into fewer files.`,
    )
  }
  return problems
}
