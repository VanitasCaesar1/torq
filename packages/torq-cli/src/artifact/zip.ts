// A reader for the zip files that hold store builds (.ipa, .apk, .aab). It reads the central directory, then one entry
// at a time, from a file or from memory, with no dependency. Stored and deflate entries are supported.
//
// Written for Torq from the file format. It follows the approach of hot-updater's
// `packages/protocol/src/nativeArtifact/zip.ts` at 332f131 (MIT, https://github.com/gronxb/hot-updater, Copyright (c)
// 2025 gronxb); no code was copied. What Torq adds: a byte source instead of a whole buffer,
// `DecompressionStream('deflate-raw')` in place of a zlib dependency, and three limits on inflating (the budget, the
// per-entry cap and the declared-size check), because the file comes from a build server and a hostile archive must not
// fill memory.

import { open } from 'node:fs/promises'
import { CliError } from '../errors'

const EOCD = 0x06054b50
const EOCD64 = 0x06064b50
const EOCD64_LOCATOR = 0x07064b50
const CENTRAL = 0x02014b50
const LOCAL = 0x04034b50
const MAX_COMMENT = 0xffff

export interface ZipLimits {
  /** Bytes all `read` calls on one archive may inflate, in total. */
  budget: number
  /** The most one entry may hold, declared or real. */
  entryCap: number
  /** The most entries the central directory may list. */
  maxEntries: number
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  budget: 512 * 1024 * 1024,
  entryCap: 256 * 1024 * 1024,
  maxEntries: 100_000,
}

/** Where the archive's bytes come from. `read` returns fewer bytes than asked only at the end of the source. */
export interface ZipSource {
  size: number
  read(offset: number, length: number): Promise<Uint8Array>
  close?(): Promise<void>
}

export interface ZipEntry {
  name: string
  /** 0 is stored and 8 is deflate. Any other method is refused when the entry is read. */
  method: number
  compressedSize: number
  size: number
  headerOffset: number
}

export interface ZipArchive {
  entries: ZipEntry[]
  find(name: string): ZipEntry | undefined
  /** The entry's bytes. Throws a `CliError` for an entry that is larger than it declares or than a limit allows. */
  read(entry: ZipEntry): Promise<Uint8Array>
  close(): Promise<void>
}

export function bytesSource(bytes: Uint8Array): ZipSource {
  return { size: bytes.byteLength, read: async (offset, length) => bytes.subarray(offset, offset + length) }
}

export async function fileSource(path: string): Promise<ZipSource> {
  const handle = await open(path, 'r')
  const { size } = await handle.stat()
  return {
    size,
    async read(offset, length) {
      const buffer = new Uint8Array(Math.min(length, Math.max(0, size - offset)))
      let have = 0
      while (have < buffer.length) {
        const { bytesRead } = await handle.read(buffer, have, buffer.length - have, offset + have)
        if (bytesRead === 0) break
        have += bytesRead
      }
      return buffer.subarray(0, have)
    },
    close: () => handle.close(),
  }
}

const u16 = (view: DataView, at: number) => view.getUint16(at, true)
const u32 = (view: DataView, at: number) => view.getUint32(at, true)
const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

function broken(why: string): CliError {
  return new CliError(
    `the file is not a readable zip archive (${why}); it may be cut short, so build and copy it again`,
  )
}

/** A 64-bit zip field as a number. Anything past 2^53 cannot be a real archive on this machine. */
function u64(view: DataView, at: number): number {
  const value = view.getBigUint64(at, true)
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw broken('a size is too large')
  return Number(value)
}

export async function openZip(source: ZipSource, limits: ZipLimits = DEFAULT_ZIP_LIMITS): Promise<ZipArchive> {
  try {
    const entries = await readDirectory(source, limits)
    return archive(source, entries, limits)
  } catch (error) {
    await source.close?.()
    throw error
  }
}

async function readDirectory(source: ZipSource, limits: ZipLimits): Promise<ZipEntry[]> {
  const tailLength = Math.min(source.size, 22 + MAX_COMMENT)
  const tailStart = source.size - tailLength
  const tail = await source.read(tailStart, tailLength)
  const tailView = viewOf(tail)
  let eocd = -1
  for (let at = tail.length - 22; at >= 0; at--) {
    // The comment length in the record must reach the end of the file, so a stray signature in a comment is skipped.
    if (u32(tailView, at) === EOCD && at + 22 + u16(tailView, at + 20) === tail.length) {
      eocd = at
      break
    }
  }
  if (eocd < 0) throw broken('no end of central directory')

  let count = u16(tailView, eocd + 10)
  let size = u32(tailView, eocd + 12)
  let offset = u32(tailView, eocd + 16)
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    const locatorAt = tailStart + eocd - 20
    const locator = locatorAt >= 0 ? await source.read(locatorAt, 20) : new Uint8Array(0)
    if (locator.length < 20 || u32(viewOf(locator), 0) !== EOCD64_LOCATOR) throw broken('a zip64 record is missing')
    const record = await source.read(u64(viewOf(locator), 8), 56)
    const recordView = viewOf(record)
    if (record.length < 56 || u32(recordView, 0) !== EOCD64) throw broken('a zip64 record is missing')
    count = u64(recordView, 32)
    size = u64(recordView, 40)
    offset = u64(recordView, 48)
  }
  if (count > limits.maxEntries) throw new CliError(`the zip lists ${count} entries, which is more than Torq reads`)
  if (offset + size > source.size) throw broken('the central directory is past the end of the file')

  const directory = await source.read(offset, size)
  if (directory.length < size) throw broken('the central directory is cut short')
  const view = viewOf(directory)
  const entries: ZipEntry[] = []
  const names = new Set<string>()
  let at = 0
  for (let i = 0; i < count; i++) {
    if (at + 46 > directory.length || u32(view, at) !== CENTRAL) throw broken('a directory record is damaged')
    const flags = u16(view, at + 8)
    const method = u16(view, at + 10)
    let compressedSize = u32(view, at + 20)
    let entrySize = u32(view, at + 24)
    const nameLength = u16(view, at + 28)
    const extraLength = u16(view, at + 30)
    const commentLength = u16(view, at + 32)
    let headerOffset = u32(view, at + 42)
    const next = at + 46 + nameLength + extraLength + commentLength
    if (next > directory.length) throw broken('a directory record is cut short')
    const raw = directory.subarray(at + 46, at + 46 + nameLength)
    const name = new TextDecoder((flags & 0x800) !== 0 ? 'utf-8' : 'windows-1252').decode(raw)
    if (compressedSize === 0xffffffff || entrySize === 0xffffffff || headerOffset === 0xffffffff) {
      // The zip64 extra field holds, in order, only the values the record marked as 0xffffffff.
      const extra = directory.subarray(at + 46 + nameLength, at + 46 + nameLength + extraLength)
      const extraView = viewOf(extra)
      let field = 0
      let found = false
      while (field + 4 <= extra.length) {
        const length = u16(extraView, field + 2)
        if (u16(extraView, field) === 1) {
          let cursor = field + 4
          if (entrySize === 0xffffffff) {
            entrySize = u64(extraView, cursor)
            cursor += 8
          }
          if (compressedSize === 0xffffffff) {
            compressedSize = u64(extraView, cursor)
            cursor += 8
          }
          if (headerOffset === 0xffffffff) headerOffset = u64(extraView, cursor)
          found = true
          break
        }
        field += 4 + length
      }
      if (!found) throw broken('a zip64 field is missing')
    }
    if (flags & 1) throw new CliError(`the zip entry ${name} is encrypted, which Torq does not read`)
    if (names.has(name)) throw new CliError(`the zip lists ${name} twice, so Torq cannot tell which one is meant`)
    names.add(name)
    entries.push({ name, method, compressedSize, size: entrySize, headerOffset })
    at = next
  }
  return entries
}

function archive(source: ZipSource, entries: ZipEntry[], limits: ZipLimits): ZipArchive {
  const byName = new Map(entries.map((entry) => [entry.name, entry]))
  let spent = 0
  return {
    entries,
    find: (name) => byName.get(name),
    close: async () => source.close?.(),
    async read(entry) {
      if (entry.method !== 0 && entry.method !== 8) {
        throw new CliError(`the zip entry ${entry.name} uses a compression method Torq does not read`)
      }
      if (entry.size > limits.entryCap) {
        throw new CliError(
          `the zip entry ${entry.name} declares ${entry.size} bytes, above the ${limits.entryCap} limit`,
        )
      }
      if (entry.size > limits.budget - spent) {
        throw new CliError(`the zip would inflate to more than ${limits.budget} bytes, so Torq stopped reading it`)
      }
      const local = await source.read(entry.headerOffset, 30)
      const localView = viewOf(local)
      if (local.length < 30 || u32(localView, 0) !== LOCAL) throw broken(`the entry ${entry.name} is damaged`)
      const dataAt = entry.headerOffset + 30 + u16(localView, 26) + u16(localView, 28)
      if (dataAt + entry.compressedSize > source.size) throw broken(`the entry ${entry.name} is cut short`)
      const packed = await source.read(dataAt, entry.compressedSize)
      if (packed.length < entry.compressedSize) throw broken(`the entry ${entry.name} is cut short`)

      if (entry.method === 0) {
        if (entry.compressedSize !== entry.size) throw broken(`the entry ${entry.name} declares the wrong size`)
        spent += packed.length
        return packed
      }
      // Stop at the declared size: a stream that goes past it lies about its size.
      const out = await inflate(packed, Math.min(entry.size, limits.entryCap, limits.budget - spent))
      if (out === null) {
        throw new CliError(`the zip entry ${entry.name} holds more than the ${entry.size} bytes it declares`)
      }
      if (out.length !== entry.size) {
        throw broken(`the entry ${entry.name} holds ${out.length} bytes, not the ${entry.size} it declares`)
      }
      spent += out.length
      return out
    },
  }
}

/** Inflates raw deflate data. Returns null as soon as the output passes `limit`, without reading the rest. */
async function inflate(packed: Uint8Array, limit: number): Promise<Uint8Array | null> {
  const stream = new Blob([packed as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'))
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => undefined)
        return null
      }
      chunks.push(value)
    }
  } catch {
    throw broken('a compressed entry is damaged')
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.byteLength
  }
  return out
}
