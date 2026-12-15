// Collects the files a bundle wrote and makes the asset list from them (update-assets.md, section 7): every React Native
// asset, and each font of a NitroUI release. An entry is `from: "update"`, so the CLI uploads the file, except an Android
// `.xml` file and a file over 25 MiB: those are `from: "binary"`, and the device checks that its build holds them.
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  assetKeyProblem,
  canonicalAssetList,
  distinctShipped,
  sha256Hex,
  ASSET_FILE_MAX_BYTES,
  ASSET_LIST_MAX_BYTES,
  ASSET_LIST_MAX_ENTRIES,
  ASSET_SHIPPED_MAX_BYTES,
  type AssetEntry,
  type AssetList,
} from 'torq-protocol'

/** NitroUI fonts are read on the main thread before the first render; past this much the CLI warns. */
export const FONTS_WARN_BYTES = 4 * 1024 * 1024

/** One distinct shipped file, with where its bytes are: a path on disk, or the bytes themselves. */
export interface ShippedFile {
  sha256: string
  size: number
  path?: string
  bytes?: Uint8Array<ArrayBuffer>
}

/** The bytes of a shipped file. */
export async function readShipped(file: ShippedFile): Promise<Uint8Array<ArrayBuffer>> {
  if (file.bytes !== undefined) return file.bytes
  return new Uint8Array(await readFile(file.path as string))
}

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
  /** The distinct files the release ships (each SHA-256 once), in the order of their first key. */
  shipped: ShippedFile[]
  /** The sum of `shipped` sizes. */
  shippedBytes: number
  /** What the CLI warns about while it collects; none of it stops a publish. */
  warnings: string[]
}

const MIB = 1024 * 1024

/** A limit, as a whole number of MiB: "25 MiB". */
function limitText(bytes: number): string {
  return `${bytes / MIB} MiB`
}

/** A size that is over a limit. Close to the limit it is in bytes, so the text never says "25.0 MiB, over 25 MiB". */
function overText(bytes: number, limit: number): string {
  return bytes - limit < MIB / 10 ? `${bytes} bytes` : `${(bytes / MIB).toFixed(1)} MiB`
}

/** Makes the list and its hash from entries and the files behind them. */
async function finish(
  files: AssetEntry[],
  sources: Map<string, ShippedFile>,
  warnings: string[],
): Promise<CollectedAssets> {
  const list: AssetList = { v: 1, files }
  const text = canonicalAssetList(list)
  const bytes = new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>
  const shipped: ShippedFile[] = []
  for (const entry of files) {
    const file = sources.get(entry.sha256)
    if (entry.from === 'update' && file !== undefined && !shipped.includes(file)) shipped.push(file)
  }
  return {
    list,
    text,
    bytes,
    sha256: await sha256Hex(bytes),
    size: bytes.byteLength,
    totalBytes: files.reduce((sum, entry) => sum + entry.size, 0),
    shipped,
    shippedBytes: distinctShipped(list).bytes,
    warnings,
  }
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

/**
 * The entries of every file under `assetsDir`, sorted by key. Null when the bundle command wrote none. Android `.xml`
 * files and files over 25 MiB are `binary`; each file over 25 MiB adds a warning.
 */
export async function collectRnAssets(assetsDir: string, platform: 'ios' | 'android'): Promise<CollectedAssets | null> {
  const keys = (await walk(assetsDir)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  if (keys.length === 0) return null
  const files: AssetEntry[] = []
  const sources = new Map<string, ShippedFile>()
  const warnings: string[] = []
  for (const key of keys) {
    const path = join(assetsDir, key)
    const data = new Uint8Array(await readFile(path))
    const sha256 = await sha256Hex(data)
    const tooLarge = data.byteLength > ASSET_FILE_MAX_BYTES
    const binaryOnly = tooLarge || (platform === 'android' && key.toLowerCase().endsWith('.xml'))
    if (tooLarge) {
      warnings.push(
        `${key} is ${overText(data.byteLength, ASSET_FILE_MAX_BYTES)}, over the ${limitText(ASSET_FILE_MAX_BYTES)} an update can ship for one file. It is listed as binary-only: a device runs this release only if its store build holds the file.`,
      )
    }
    files.push({ key, sha256, size: data.byteLength, from: binaryOnly ? 'binary' : 'update' })
    if (!binaryOnly && !sources.has(sha256)) sources.set(sha256, { sha256, size: data.byteLength, path })
  }
  return finish(files, sources, warnings)
}

/** The entries of a NitroUI release: each font, as `fonts/<name>.<format>`. Null when the app code names none. */
export async function collectNitroAssets(
  fonts: { name: string; format: string; bytes: Uint8Array<ArrayBuffer> }[],
): Promise<CollectedAssets | null> {
  if (fonts.length === 0) return null
  const files: AssetEntry[] = []
  const sources = new Map<string, ShippedFile>()
  const seen = new Set<string>()
  let fontBytes = 0
  for (const font of fonts) {
    const key = `fonts/${font.name}.${font.format}`
    if (seen.has(key)) continue
    seen.add(key)
    const sha256 = await sha256Hex(font.bytes)
    files.push({ key, sha256, size: font.bytes.byteLength, from: 'update' })
    if (!sources.has(sha256)) sources.set(sha256, { sha256, size: font.bytes.byteLength, bytes: font.bytes })
    fontBytes += font.bytes.byteLength
  }
  files.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  const warnings =
    fontBytes > FONTS_WARN_BYTES
      ? [
          `This release ships ${overText(fontBytes, FONTS_WARN_BYTES)} of fonts. A device reads them from flash on the main thread before the first screen draws, so more than ${limitText(FONTS_WARN_BYTES)} can slow a launch.`,
        ]
      : []
  return finish(files, sources, warnings)
}

/**
 * What stops a publish before anything is uploaded or signed (section 7, gate 4): a key that breaks the key rule, a
 * zero-byte file (the list's sizes are positive) or a shipped file over 25 MiB, each with the file named, more entries
 * than a list may hold, a list over 2 MiB, and more than 100 MiB of distinct shipped files. React Native marks a file
 * over 25 MiB as binary-only, so only a NitroUI font can reach the 25 MiB gate.
 */
export function assetProblems(assets: CollectedAssets): string[] {
  const problems: string[] = []
  for (const entry of assets.list.files) {
    const problem = assetKeyProblem(entry.key)
    if (problem !== null) {
      problems.push(`the asset ${entry.key} cannot be listed: ${problem}. Rename the file, or move it out of the app.`)
    }
  }
  for (const entry of assets.list.files) {
    if (entry.size === 0) {
      problems.push(`the asset ${entry.key} is empty, and a list holds only files with bytes. Remove it from the app.`)
    } else if (entry.from === 'update' && entry.size > ASSET_FILE_MAX_BYTES) {
      problems.push(
        `the asset ${entry.key} is ${overText(entry.size, ASSET_FILE_MAX_BYTES)}, over the ${limitText(ASSET_FILE_MAX_BYTES)} an update can ship for one file. Use a smaller file, or keep it in the store build.`,
      )
    }
  }
  if (assets.list.files.length > ASSET_LIST_MAX_ENTRIES) {
    problems.push(
      `This release lists ${assets.list.files.length} asset files; the limit is ${ASSET_LIST_MAX_ENTRIES}. Remove files from the app, or bundle them into fewer files.`,
    )
  }
  if (assets.size > ASSET_LIST_MAX_BYTES) {
    problems.push(
      `This release's asset list is ${assets.size} bytes; the limit is ${limitText(ASSET_LIST_MAX_BYTES)}. Remove files from the app, or bundle them into fewer files.`,
    )
  }
  if (assets.shippedBytes > ASSET_SHIPPED_MAX_BYTES) {
    problems.push(
      `This release ships ${Math.ceil(assets.shippedBytes / (1024 * 1024))} MiB of assets; the limit is ${ASSET_SHIPPED_MAX_BYTES / (1024 * 1024)} MiB. Move some files into the store build.`,
    )
  }
  return problems
}
