// The credential store (docs/designs/ship.md, D4): files in `.torq/store/<platform>/`, or one environment variable per
// platform that holds the same files. Nothing here prints a value; every secret it reads goes to `register`.
import { gunzipSync, gzipSync } from 'node:zlib'
import { chmod, lstat, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { ensureGitignored } from '../config'
import { CliError } from '../errors'
import type { Session } from './session'

export type StorePlatform = 'ios' | 'android'
type Env = Record<string, string | undefined>

/** GitHub's limit for one secret. */
export const MAX_EXPORT_BYTES = 48 * 1024
/** A variable that unpacks to more than this is not a store. */
const MAX_UNPACKED_BYTES = 8 * 1024 * 1024

export interface Store {
  platform: StorePlatform
  source: 'variable' | 'folder'
  /** File contents by path, relative to the platform's folder (`asc-upload.json`, `profiles/<id>.mobileprovision`). */
  files: Map<string, Buffer>
  /** For a folder, where the files are. A variable has none until `materialise`. */
  dir: string | null
}

export const variableName = (platform: StorePlatform): string => `TORQ_STORE_${platform.toUpperCase()}`
export const storeDir = (root: string, platform: StorePlatform): string => join(root, '.torq', 'store', platform)

/** A file path inside the store: relative, with no `..`, so no file or variable reaches outside the folder. */
function checkPath(path: string): string {
  const parts = path.split('/')
  if (
    path === '' ||
    isAbsolute(path) ||
    path.includes('\\') ||
    parts.some((part) => part === '' || part === '..' || part === '.')
  )
    throw new CliError(`the store holds a file with an unsafe path: ${JSON.stringify(path.slice(0, 80))}`)
  return path
}

/** Registers what in a file is secret: a key's text, or the password and key fields of a JSON file. */
export function registerFileSecrets(path: string, content: Buffer, register: (value: string) => void): void {
  if (/\.(p12|jks|mobileprovision)$/.test(path)) return
  const text = content.toString('utf8')
  if (!path.endsWith('.json')) {
    if (!text.includes('\uFFFD')) register(text.trim())
    return
  }
  try {
    const visit = (value: unknown, secret: boolean): void => {
      if (typeof value === 'string') {
        if (secret) register(value)
      } else if (Array.isArray(value)) {
        for (const item of value) visit(item, secret)
      } else if (value !== null && typeof value === 'object') {
        for (const [name, item] of Object.entries(value))
          visit(item, secret || /private_?key(?!_?id)|password|secret/i.test(name))
      }
    }
    visit(JSON.parse(text), false)
  } catch {
    // Not JSON that Torq wrote: treat the whole file as secret.
    register(text.trim())
  }
}

/** Decodes a `TORQ_STORE_*` value: base64, gunzip, a JSON object of path to base64 content. */
function unpack(platform: StorePlatform, value: string): Map<string, Buffer> {
  const name = variableName(platform)
  let parsed: unknown
  try {
    const unpacked = gunzipSync(Buffer.from(value.trim(), 'base64'), { maxOutputLength: MAX_UNPACKED_BYTES })
    parsed = JSON.parse(unpacked.toString('utf8'))
  } catch {
    throw new CliError(`${name} is not a store value. Make it with \`torq credentials export --ci ${platform}\``)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new CliError(`${name} is not a store value. Make it with \`torq credentials export --ci ${platform}\``)
  const files = new Map<string, Buffer>()
  for (const [path, content] of Object.entries(parsed)) {
    if (typeof content !== 'string') throw new CliError(`${name} holds a file that is not text`)
    files.set(checkPath(path), Buffer.from(content, 'base64'))
  }
  return files
}

async function walk(dir: string, prefix = ''): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) found.push(...(await walk(join(dir, entry.name), path)))
    else found.push(path)
  }
  return found
}

/**
 * Reads the store for one platform. A variable wins over the folder. A folder file that group or others can read is
 * refused, because the keys in it are as good as a login. Every secret read is passed to `register`.
 */
export async function readStore(
  root: string,
  platform: StorePlatform,
  env: Env,
  register: (value: string) => void = () => {},
): Promise<Store> {
  const variable = env[variableName(platform)]
  if (variable !== undefined && variable.trim() !== '') {
    // The packed value is the secrets themselves, only encoded.
    register(variable.trim())
    const files = unpack(platform, variable)
    for (const [path, content] of files) registerFileSecrets(path, content, register)
    return { platform, source: 'variable', files, dir: null }
  }
  const dir = storeDir(root, platform)
  const files = new Map<string, Buffer>()
  const present = await stat(dir).then(
    (info) => info.isDirectory(),
    () => false,
  )
  if (present) {
    for (const path of await walk(dir)) {
      const full = join(dir, path)
      const info = await lstat(full)
      if (info.isSymbolicLink() || !info.isFile()) throw new CliError(`${relative(root, full)} is not a plain file`)
      if ((info.mode & 0o077) !== 0)
        throw new CliError(
          `${relative(root, full)} can be read by other users. Run: chmod 600 ${JSON.stringify(relative(root, full))}`,
        )
      const content = await readFile(full)
      registerFileSecrets(path, content, register)
      files.set(path, content)
    }
  }
  return { platform, source: 'folder', files, dir }
}

/** Writes files into `.torq/store/<platform>/`: folders 0700, files 0600, and `.torq/` in `.gitignore` first. */
export async function writeStore(
  root: string,
  platform: StorePlatform,
  files: Record<string, Buffer | string>,
): Promise<void> {
  await ensureGitignored(root)
  const dir = storeDir(root, platform)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  for (const [path, content] of Object.entries(files)) {
    const target = join(dir, checkPath(path))
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    await writeFile(target, content, { mode: 0o600 })
    // `mode` applies only to a new file.
    await chmod(target, 0o600)
  }
}

/** The `TORQ_STORE_<PLATFORM>` value for a store: gzip, then base64, of JSON from path to base64 content. */
export function packStore(store: Store): string {
  const object: Record<string, string> = {}
  for (const [path, content] of [...store.files].sort(([a], [b]) => (a < b ? -1 : 1)))
    object[path] = content.toString('base64')
  return gzipSync(Buffer.from(JSON.stringify(object))).toString('base64')
}

/**
 * Gives native tools real files. A folder store is already on disk; a variable's files are written into the session's
 * temporary folder (0700, files 0600), which `closeSession` or recovery deletes. Returns the folder.
 */
export async function materialise(store: Store, session: Session): Promise<string> {
  if (store.dir !== null) return store.dir
  const dir = join(session.dir, store.platform)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  for (const [path, content] of store.files) {
    const target = join(dir, checkPath(path))
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    await writeFile(target, content, { mode: 0o600 })
    await chmod(target, 0o600)
  }
  return dir
}
