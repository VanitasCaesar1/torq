// Staging the R2 objects in a folder the Docker server reads as its `objects/` (move-to-docker.md, PR M2, "Objects").
// The disk adapter's rules are mirrored here because the adapter is not in `bun.js`'s exports: a key is a path under
// `objects/`, and a content type goes in `<file>.meta.json`. A test writes the same keys through `createR2` and compares
// the two folders.
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { imageType } from 'torq-server/src/feedback'
import { CliError } from '../errors'

export interface StoredObject {
  bytes: Uint8Array
  /** What R2 reports as the type; null or empty when it reports none. */
  contentType: string | null
}

/** The part of the bucket the move reads. */
export interface ObjectStore {
  /** Every key that starts with `prefix`, in any order. An empty prefix lists the bucket. */
  list(prefix: string): Promise<string[]>
  get(key: string): Promise<StoredObject | null>
}

export interface R2Credentials {
  accountId: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
}

/** The bucket over R2's S3 API at `https://<account>.r2.cloudflarestorage.com`. */
export function realObjectStore(credentials: R2Credentials): ObjectStore {
  const client = new Bun.S3Client({
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    bucket: credentials.bucket,
    endpoint: `https://${credentials.accountId}.r2.cloudflarestorage.com`,
    region: 'auto',
  })
  const fail = (what: string, error: unknown) =>
    new CliError(`${what} failed: ${error instanceof Error ? error.message : String(error)}`)
  return {
    async list(prefix) {
      const keys: string[] = []
      try {
        for (let token: string | undefined; ;) {
          const page = await client.list({ prefix, continuationToken: token, maxKeys: 1000 })
          for (const entry of page.contents ?? []) keys.push(entry.key)
          if (page.isTruncated !== true || !page.nextContinuationToken) return keys
          token = page.nextContinuationToken
        }
      } catch (error) {
        throw fail('listing the R2 bucket', error)
      }
    },
    async get(key) {
      const file = client.file(key)
      try {
        const info = await file.stat()
        return { bytes: new Uint8Array(await file.arrayBuffer()), contentType: info.type || null }
      } catch (error) {
        if (error instanceof Error && /NoSuchKey|not found|404/i.test(`${error.name} ${error.message}`)) return null
        throw fail(`reading R2 object ${key}`, error)
      }
    },
  }
}

const SIDECAR = '.meta.json'
const MAX_KEY = 1024
const SHA256 = /^[0-9a-f]{64}$/
const MAP_KEY = /^maps\/[^/]+\/([0-9a-f]{64})$/
const FEEDBACK_KEY = /^feedback\/[^/]+$/

/** The reason the disk adapter would refuse a key, or null when it takes it. */
export function diskKeyProblem(key: string): string | null {
  if (key === '' || key.length > MAX_KEY) return 'empty or longer than 1024 characters'
  if (key.includes('\0') || key.includes('\\')) return 'has a NUL or a backslash'
  if (key.endsWith(SIDECAR)) return `ends with ${SIDECAR}`
  // A leading dot rules out `.`, `..` and the adapter's temporary files.
  if (key.split('/').some((part) => part === '' || part.startsWith('.')))
    return 'has an empty part or one starting with a dot'
  return null
}

const sha256Of = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

export interface StageResult {
  downloaded: number
  /** Keys already in the folder. */
  present: number
  /** Keys left out, each with the reason. */
  skipped: { key: string; reason: string }[]
  /** Staged objects that are no longer in R2 (deleted since an earlier run), removed from the folder. */
  removed: number
}

/** Every file in the staged folder, as paths below it with `/`, sidecars included: what `rsync` copies. */
export async function listStaged(objectsDir: string): Promise<string[]> {
  const root = resolve(objectsDir)
  const found: string[] = []
  const names = await readdir(root, { recursive: true }).catch(() => [] as string[])
  for (const name of names) {
    const info = await stat(join(root, name)).catch(() => null)
    if (info?.isFile() && !name.split('/').some((part) => part.startsWith('.tmp-')))
      found.push(name.split(sep).join('/'))
  }
  return found.sort()
}

/**
 * Copies every R2 key that is not in `objectsDir` yet, hashing each bundle and asset against its name (and each map
 * against the last part of its key) before it is written. A mismatch stops the command. Safe to run again.
 */
export async function stageObjects(
  store: ObjectStore,
  objectsDir: string,
  progress: (line: string) => void = () => undefined,
): Promise<StageResult> {
  const root = resolve(objectsDir)
  await mkdir(root, { recursive: true })
  const keys = (await store.list('')).sort()
  const result: StageResult = { downloaded: 0, present: 0, skipped: [], removed: 0 }
  // An object deleted from R2 since the last run goes from the folder too, so the host does not get a stale file.
  const inR2 = new Set(keys)
  for (const name of await listStaged(root)) {
    const key = name.endsWith(SIDECAR) ? name.slice(0, -SIDECAR.length) : name
    if (inR2.has(key)) continue
    await rm(join(root, name), { force: true })
    if (!name.endsWith(SIDECAR)) result.removed += 1
  }
  for (const key of keys) {
    const problem = diskKeyProblem(key)
    if (problem !== null) {
      result.skipped.push({ key, reason: `the Docker server cannot store this key: ${problem}` })
      continue
    }
    const file = resolve(root, key)
    if (!file.startsWith(root + sep)) {
      result.skipped.push({ key, reason: 'the key leaves the folder' })
      continue
    }
    if (
      await stat(file).then(
        (info) => info.isFile(),
        () => false,
      )
    ) {
      result.present += 1
      continue
    }
    const object = await store.get(key)
    if (object === null) throw new CliError(`R2 object ${key} was listed but could not be read`)
    const hashed = SHA256.test(key) ? key : MAP_KEY.exec(key)?.[1]
    if (hashed !== undefined && sha256Of(object.bytes) !== hashed) {
      throw new CliError(`R2 object ${key} does not match its SHA-256. Nothing was copied for it; check the bucket`)
    }
    let contentType: string | null
    if (SHA256.test(key)) contentType = null
    else if (MAP_KEY.test(key)) contentType = 'application/gzip'
    else if (FEEDBACK_KEY.test(key)) contentType = object.contentType || imageType(object.bytes)
    else contentType = object.contentType || null
    if (FEEDBACK_KEY.test(key) && contentType === null) {
      result.skipped.push({ key, reason: 'its content type is unknown, and a feedback screenshot needs one' })
      continue
    }
    await writeObject(file, object.bytes, contentType)
    result.downloaded += 1
    if (result.downloaded % 100 === 0) progress(`  ${result.downloaded} objects copied`)
  }
  return result
}

/** The disk adapter's write: a temporary file renamed over the name, and a sidecar only when there is a type. */
async function writeObject(file: string, bytes: Uint8Array, contentType: string | null): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const temporary = join(dirname(file), `.tmp-${randomUUID()}`)
  try {
    await writeFile(temporary, bytes)
    if (contentType !== null) await writeFile(file + SIDECAR, JSON.stringify({ contentType }))
    else await rm(file + SIDECAR, { force: true })
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}
