// The files of start orders, stored by their SHA-256 in a folder for each token (docs/designs/sim-host.md, "The start
// order"). A file is streamed to disk while it is hashed, and gets its name only when the hash is right. Its last use is
// its modification time.
import { mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { LIMITS } from '../protocol'
import { Refusal } from './auth'

/** With less free disk than this the gate takes no file and starts no session. */
export const DISK_BYTES = 2 * 1024 ** 3
/** How many bytes arrive, of all uploads together, before the free disk is looked at again. */
const LOOK_BYTES = 4 * 1024 ** 2

export interface FileLimits {
  apkBytes: number
  storedBytesPerToken: number
  storedFilesPerToken: number
  storedMs: number
}

export interface Files {
  path: (token: number, sha256: string) => string
  /** The file's length, or null when this token has not stored it. */
  size: (token: number, sha256: string) => number | null
  /** Marks the file as used now. */
  touch: (token: number, sha256: string) => void
  store: (token: number, sha256: string, body: ReadableStream<Uint8Array> | null) => Promise<void>
  /** Deletes what nobody used for a day, but none of `needed`: the `path` of each file an unfinished session needs. */
  sweep: (needed: Set<string>) => void
}

export function openFiles(
  dataDir: string,
  options: {
    now: () => number
    random: (bytes: number) => Uint8Array
    freeBytes: () => number
    limits?: Partial<FileLimits>
  },
): Files {
  const limits: FileLimits = { ...LIMITS, ...options.limits }
  const root = join(dataDir, 'files')
  const uploads = join(root, 'tmp')
  // A gate that was stopped in the middle of an upload left half of it.
  rmSync(uploads, { recursive: true, force: true })
  mkdirSync(uploads, { recursive: true, mode: 0o700 })
  /** For each token, what its folder holds, read once, and what its uploads under way hold. */
  interface Held {
    files: number
    bytes: number
    uploads: number
    arriving: number
  }
  const tokens = new Map<number, Held>()
  let unlooked = 0

  const path = (token: number, sha256: string): string => join(root, String(token), sha256)
  const size = (token: number, sha256: string): number | null =>
    statSync(path(token, sha256), { throwIfNoEntry: false })?.size ?? null
  const touch = (token: number, sha256: string): void => {
    const at = new Date(options.now())
    utimesSync(path(token, sha256), at, at)
  }

  function held(token: number): Held {
    let found = tokens.get(token)
    if (found !== undefined) return found
    const names = readdirSync(join(root, String(token)))
    const bytes = names.reduce((total, name) => total + (size(token, name) ?? 0), 0)
    found = { files: names.length, bytes, uploads: 0, arriving: 0 }
    tokens.set(token, found)
    return found
  }

  function roomOnDisk(): void {
    if (options.freeBytes() < DISK_BYTES)
      throw new Refusal(507, 'disk_full', 'The host has less than 2 GB of free disk, so it takes no file')
  }

  const tooMany = (): Refusal =>
    new Refusal(413, 'too_large', 'This token stores too many files. Each is deleted a day after its use')

  async function store(token: number, sha256: string, body: ReadableStream<Uint8Array> | null): Promise<void> {
    roomOnDisk()
    mkdirSync(join(root, String(token)), { recursive: true, mode: 0o700 })
    const temporary = join(uploads, Buffer.from(options.random(16)).toString('hex'))
    const own = held(token)
    if (size(token, sha256) === null && own.files + own.uploads >= limits.storedFilesPerToken) throw tooMany()
    const hash = new Bun.CryptoHasher('sha256')
    let length = 0
    const file = await open(temporary, 'wx', 0o600)
    own.uploads++
    try {
      try {
        for await (const chunk of body ?? []) {
          length += chunk.byteLength
          own.arriving += chunk.byteLength
          // What a file is, the gate learns from the order. Until then each may be as large as an APK.
          if (length > limits.apkBytes) throw new Refusal(413, 'too_large', 'The file is too large')
          // A file that is sent again takes the place of the stored one.
          if (own.bytes - (size(token, sha256) ?? 0) + own.arriving > limits.storedBytesPerToken) throw tooMany()
          unlooked += chunk.byteLength
          if (unlooked >= LOOK_BYTES) {
            unlooked = 0
            roomOnDisk()
          }
          hash.update(chunk)
          await file.writeFile(chunk)
        }
      } finally {
        await file.close()
      }
      if (hash.digest('hex') !== sha256)
        throw new Refusal(400, 'wrong_hash', 'The body does not have the SHA-256 of its address')
      const before = size(token, sha256)
      renameSync(temporary, path(token, sha256))
      own.files += before === null ? 1 : 0
      own.bytes += length - (before ?? 0)
      touch(token, sha256)
    } finally {
      own.uploads--
      own.arriving -= length
      rmSync(temporary, { force: true })
    }
  }

  function sweep(needed: Set<string>): void {
    for (const folder of readdirSync(root)) {
      if (folder === 'tmp') continue
      for (const name of readdirSync(join(root, folder))) {
        const file = join(root, folder, name)
        const found = statSync(file, { throwIfNoEntry: false })
        if (found === undefined || needed.has(file) || options.now() - found.mtimeMs <= limits.storedMs) continue
        rmSync(file, { force: true })
        const own = tokens.get(Number(folder))
        if (own === undefined) continue
        own.files--
        own.bytes -= found.size
      }
    }
  }

  return { path, size, touch, store, sweep }
}
