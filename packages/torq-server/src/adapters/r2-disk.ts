// The part of Cloudflare's `R2Bucket` the server uses (`get`, `head`, `put`, `delete`), over a folder
// (dashboard.md, "Docker"). Keys are bundle hashes and `feedback/<uuid>`, so a key is a path under the folder.
import { createHash, randomUUID } from 'node:crypto'
import { type FileHandle, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { HashMismatchError } from '../upload'

export interface DiskObjectHead {
  key: string
  size: number
  httpMetadata?: { contentType?: string }
}

export interface DiskObject extends DiskObjectHead {
  body: ReadableStream<Uint8Array>
}

type Body = string | ArrayBuffer | ArrayBufferView | Blob | ReadableStream<Uint8Array> | null

const SIDECAR = '.meta.json'
const MAX_KEY = 1024

/** R2 accepts nearly any string; a key here must stay inside the folder and not collide with the adapter's own files. */
function check(key: string): string {
  const parts = key.split('/')
  if (
    key === '' ||
    key.length > MAX_KEY ||
    key.includes('\0') ||
    key.includes('\\') ||
    key.endsWith(SIDECAR) ||
    // A leading dot rules out `.`, `..` and the temporary `.tmp-*` files.
    parts.some((part) => part === '' || part.startsWith('.'))
  ) {
    throw new Error(`R2_ERROR: key not allowed: ${JSON.stringify(key.slice(0, 80))}`)
  }
  return key
}

const CHUNK = 64 * 1024

/** The open file as a stream. It closes the file at the end, on an error and when the reader cancels. */
function streamOf(handle: FileHandle): ReadableStream<Uint8Array> {
  const close = () => handle.close().catch(() => undefined)
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { bytesRead, buffer } = await handle.read(new Uint8Array(CHUNK), 0, CHUNK, null)
        if (bytesRead === 0) {
          await close()
          controller.close()
        } else {
          controller.enqueue(buffer.subarray(0, bytesRead))
        }
      } catch (error) {
        await close()
        controller.error(error)
      }
    },
    cancel: close,
  })
}

export class DiskR2 {
  private readonly root: string

  constructor(root: string) {
    this.root = resolve(root)
  }

  private path(key: string): string {
    const file = resolve(this.root, check(key))
    if (!file.startsWith(this.root + sep)) throw new Error('R2_ERROR: key escapes the bucket')
    return file
  }

  async head(key: string): Promise<DiskObjectHead | null> {
    const file = this.path(key)
    let size: number
    try {
      const info = await stat(file)
      if (!info.isFile()) return null
      size = info.size
    } catch {
      return null
    }
    return { key, size, ...(await this.metadata(file)) }
  }

  async get(key: string): Promise<DiskObject | null> {
    const file = this.path(key)
    let handle: FileHandle
    try {
      handle = await open(file, 'r')
    } catch {
      return null
    }
    try {
      // The size and the bytes come from the one open file. A later `put` renames a new file over this name; this
      // handle stays on the old one, so a reader gets a whole object from one moment, as on R2.
      const info = await handle.stat()
      if (!info.isFile()) {
        await handle.close()
        return null
      }
      return { key, size: info.size, ...(await this.metadata(file)), body: streamOf(handle) }
    } catch (error) {
      await handle.close().catch(() => undefined)
      throw error
    }
  }

  async put(
    key: string,
    value: Body,
    options: { httpMetadata?: { contentType?: string }; sha256?: string } = {},
  ): Promise<DiskObjectHead> {
    const file = this.path(key)
    await mkdir(dirname(file), { recursive: true })
    // Written to a temporary file in the same folder, flushed to disk, then renamed over the name: a reader sees the old
    // object or the whole new one, and a crash leaves at most a `.tmp-*` file.
    const temporary = join(dirname(file), `.tmp-${randomUUID()}`)
    const handle = await open(temporary, 'w')
    // With `sha256`, the bytes are hashed as they are written, as R2 checks the same option.
    const hash = options.sha256 === undefined ? null : createHash('sha256')
    let size = 0
    try {
      if (value instanceof ReadableStream) {
        for await (const chunk of value) {
          hash?.update(chunk)
          await handle.write(chunk)
          size += chunk.byteLength
        }
      } else if (value !== null) {
        const bytes = new Uint8Array(await new Response(value as never).arrayBuffer())
        hash?.update(bytes)
        await handle.write(bytes)
        size = bytes.byteLength
      }
      if (hash && hash.digest('hex') !== options.sha256?.toLowerCase()) throw new HashMismatchError()
      await handle.sync()
      await handle.close()
      const contentType = options.httpMetadata?.contentType
      if (contentType !== undefined) await this.writeSidecar(file, { contentType })
      await rename(temporary, file)
      // The rename is only durable once the folder is flushed. Not every platform allows opening a folder.
      await this.syncFolder(dirname(file))
    } catch (error) {
      await handle.close().catch(() => undefined)
      await rm(temporary, { force: true })
      throw error
    }
    if (options.httpMetadata?.contentType === undefined) await rm(file + SIDECAR, { force: true })
    return { key, size, ...(options.httpMetadata ? { httpMetadata: options.httpMetadata } : {}) }
  }

  /** Deleting a key that is not there is not an error, as on R2. */
  async delete(keys: string | string[]): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys]
    // Every key is checked before any is deleted.
    const files = list.map((key) => this.path(key))
    for (const file of files) await Promise.all([rm(file, { force: true }), rm(file + SIDECAR, { force: true })])
  }

  private async metadata(file: string): Promise<{ httpMetadata?: { contentType?: string } }> {
    try {
      const parsed = JSON.parse(await readFile(file + SIDECAR, 'utf8')) as { contentType?: unknown }
      return typeof parsed.contentType === 'string' ? { httpMetadata: { contentType: parsed.contentType } } : {}
    } catch {
      return {}
    }
  }

  private async writeSidecar(file: string, metadata: { contentType: string }): Promise<void> {
    const temporary = join(dirname(file), `.tmp-${randomUUID()}`)
    await Bun.write(temporary, JSON.stringify(metadata))
    await rename(temporary, file + SIDECAR)
  }

  private async syncFolder(folder: string): Promise<void> {
    try {
      const handle = await open(folder, 'r')
      try {
        await handle.sync()
      } finally {
        await handle.close()
      }
    } catch {
      // Best effort.
    }
  }
}

/** The bucket as the handlers see it. */
export function createR2(root: string): R2Bucket {
  return new DiskR2(root) as unknown as R2Bucket
}
