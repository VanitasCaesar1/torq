import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** A refusal the caller prints as it is. */
export class LockfileError extends Error {}

/**
 * What the lockfile says about a package that its name and version do not: a package installed from a git repository or
 * a tarball URL, with where its entry says it came from, and the identity of a patch (Yarn's `patch:` resolution, pnpm's
 * `patchedDependencies`, Bun's `patchedDependencies`), which changes the package's code without changing its version.
 */
export type OutsideEntries = Map<string, string>

/** What one lockfile reader finds: the outside entries, and for each package the identities of its patches. */
interface Entries {
  outside: Map<string, Set<string>>
  patches: Map<string, Set<string>>
}

function emptyEntries(): Entries {
  return { outside: new Map(), patches: new Map() }
}

/** Every value stays under its name: two copies of a package (a top-level one and a nested one) must not overwrite each other. */
function addOutside(entries: Entries, name: string, value: string): void {
  const set = entries.outside.get(name) ?? new Set<string>()
  set.add(value)
  entries.outside.set(name, set)
}

function addPatch(entries: Entries, name: string, identity: string): void {
  const set = entries.patches.get(name) ?? new Set<string>()
  set.add(identity)
  entries.patches.set(name, set)
}

/** A registry tarball URL names the file `<name>-<version>.tgz` under `/-/`; a tarball from anywhere else does not. */
function isRegistryTarball(url: string): boolean {
  return /\/-\/[^/]+\.tgz([?#].*)?$/.test(url)
}

function isOutsideUrl(value: string): boolean {
  if (/^(git\+|git:|github:|gitlab:|bitbucket:|gist:|ssh:)/.test(value)) return true
  if (/^https?:\/\//.test(value)) return !isRegistryTarball(value) || /\.git(#|$)/.test(value)
  return false
}

function nameOfEntryPath(path: string): string | null {
  const at = path.lastIndexOf('node_modules/')
  return at === -1 ? null : path.slice(at + 'node_modules/'.length)
}

function readPackageLock(text: string): Entries {
  const lock = JSON.parse(text) as {
    packages?: Record<string, { resolved?: string; integrity?: string; link?: boolean }>
  }
  const found = emptyEntries()
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    const name = nameOfEntryPath(path)
    if (name === null || entry.link === true || typeof entry.resolved !== 'string') continue
    if (!isOutsideUrl(entry.resolved)) continue
    addOutside(found, name, `${entry.resolved}${entry.integrity ? ` ${entry.integrity}` : ''}`)
  }
  return found
}

/** The name of a `name@range` key, which may start with `@` for a scope. */
function nameOfSpec(spec: string): string {
  const at = spec.indexOf('@', 1)
  return at === -1 ? spec : spec.slice(0, at)
}

function readYarnLock(text: string): Entries {
  const found = emptyEntries()
  const blocks = text.split(/\n\s*\n/)
  for (const block of blocks) {
    const lines = block.split('\n').filter((line) => !line.startsWith('#'))
    const head = lines[0]
    if (!head || head.startsWith(' ') || !head.endsWith(':')) continue
    const name = nameOfSpec(head.slice(0, -1).split(',')[0]?.trim().replace(/^"|"$/g, '') ?? '')
    if (!name) continue
    // Berry: `resolution: "name@npm:1.0.0"`. Classic: `resolved "url#hash"`.
    const berry = /^\s+resolution:\s*"?([^"\n]+)"?\s*$/m.exec(block)
    if (berry) {
      const value = berry[1] as string
      const resolution = value.slice(value.indexOf('@', 1) + 1)
      if (resolution.startsWith('patch:')) {
        // The `hash=` of a patch resolution is Yarn's hash of the patch file. Yarn's own patches (`builtin<...>`) are
        // for packages it ships fixes for, never a native package.
        if (!resolution.includes('builtin<'))
          addPatch(found, name, /[?&]hash=([0-9a-f]+)/.exec(resolution)?.[1] ?? resolution)
        continue
      }
      if (/^(npm|workspace|portal|link|file|exec):/.test(resolution)) continue
      if (isOutsideUrl(resolution) || /^[^:/]+\/[^:/]+(#|$)/.test(resolution)) addOutside(found, name, value)
      continue
    }
    const classic = /^\s+resolved\s+"([^"]+)"\s*$/m.exec(block)
    if (classic && isOutsideUrl(classic[1] as string)) addOutside(found, name, classic[1] as string)
  }
  return found
}

function unquote(value: string): string {
  return value.replace(/^['"]|['"]$/g, '')
}

/** The `patch_hash=` in a top-level `(...)` suffix of a pnpm key, not in a suffix nested in another. */
function ownPatchHash(key: string): string | null {
  let depth = 0
  let start = -1
  for (let i = 0; i < key.length; i++) {
    const c = key[i]
    if (c === '(') {
      if (depth === 0) start = i + 1
      depth++
    } else if (c === ')' && depth > 0) {
      depth--
      if (depth === 0) {
        const hash = /^patch_hash=([^()]+)$/.exec(key.slice(start, i))
        if (hash) return hash[1] as string
      }
    }
  }
  return null
}

function readPnpmLock(text: string): Entries {
  const found = emptyEntries()
  const lines = text.split('\n')
  let section = ''
  let key: string | null = null
  for (const line of lines) {
    if (/^\S/.test(line)) {
      section = line.replace(/:.*$/, '')
      key = null
      continue
    }
    const entry = /^ {2}(\S.*):\s*$/.exec(line)
    if (section === 'patchedDependencies') {
      // pnpm 8 and 9 write `foo@1.0.0:` with `hash:` under it, the hash pnpm makes of the patch file; pnpm 10 writes
      // `foo@1.0.0: <hash>` on one line.
      const oneLine = /^ {2}(\S.*?):\s+(\S+)\s*$/.exec(line)
      if (oneLine) {
        addPatch(found, nameOfSpec(unquote(oneLine[1] as string)), unquote(oneLine[2] as string))
        key = null
        continue
      }
      if (entry) key = nameOfSpec(unquote(entry[1] as string))
      const hash = /^ {4}hash:\s*(\S+)\s*$/.exec(line)
      if (hash && key !== null) addPatch(found, key, unquote(hash[1] as string))
      continue
    }
    if (section !== 'packages' && section !== 'snapshots') continue
    if (entry) {
      key = unquote(entry[1] as string)
      // A patched package's key carries `(patch_hash=...)` as one of its own suffixes. A suffix inside another suffix
      // belongs to a peer (`react-dom@18(react@18(patch_hash=x))` patches react, not react-dom).
      const patched = ownPatchHash(key)
      if (patched !== null) addPatch(found, nameOfSpec(key.startsWith('/') ? key.slice(1) : key), patched)
      continue
    }
    if (section !== 'packages') continue
    const resolution = /^ {4}resolution:\s*\{(.*)\}\s*$/.exec(line)
    if (resolution && key !== null) {
      const body = resolution[1] as string
      const tarball = /tarball:\s*([^,}\s]+)/.exec(body)
      const commit = /commit:\s*([0-9a-f]+)/.exec(body)
      const repo = /repo:\s*([^,}\s]+)/.exec(body)
      const spec = key.startsWith('/') ? key.slice(1) : key
      const name = nameOfSpec(spec)
      if (commit) addOutside(found, name, `${repo ? unquote(repo[1] as string) : ''}#${commit[1]}`)
      else if (tarball && !isRegistryTarball(unquote(tarball[1] as string))) {
        const integrity = /integrity:\s*([^,}\s]+)/.exec(body)
        addOutside(found, name, `${unquote(tarball[1] as string)}${integrity ? ` ${integrity[1]}` : ''}`)
      }
    }
  }
  return found
}

/** JSON with comments and trailing commas, as `bun.lock` writes it. Strings are copied as they are. */
function parseJsonc(text: string): unknown {
  let out = ''
  let i = 0
  while (i < text.length) {
    const c = text[i] as string
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      out += text.slice(i, j + 1)
      i = j + 1
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end === -1 ? text.length : end + 2
    } else if (c === ',') {
      let j = i + 1
      while (j < text.length && /\s/.test(text[j] as string)) j++
      if (text[j] !== '}' && text[j] !== ']') out += c
      i++
    } else {
      out += c
      i++
    }
  }
  return JSON.parse(out)
}

/** The folder name a `bun.lock` key stands for: its last segment, or its last two when the one before starts with `@`. */
function folderOfKey(key: string): string {
  const parts = key.split('/')
  const last = parts[parts.length - 1] as string
  const before = parts[parts.length - 2]
  return before?.startsWith('@') ? `${before}/${last}` : last
}

function readBunLock(text: string, dir: string): Entries {
  const lock = parseJsonc(text) as {
    packages?: Record<string, unknown[]>
    patchedDependencies?: Record<string, unknown>
  }
  const found = emptyEntries()
  // Bun names a patch by its path, so the patch's own content is its identity.
  for (const [spec, path] of Object.entries(lock.patchedDependencies ?? {})) {
    if (typeof path !== 'string') continue
    let identity = path
    try {
      identity = createHash('sha256')
        .update(readFileSync(join(dir, path)))
        .digest('hex')
    } catch {
      // A patch file that is not there leaves its path as the identity.
    }
    addPatch(found, nameOfSpec(spec), identity)
  }
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    const id = entry[0]
    if (typeof id !== 'string') continue
    const resolution = id.slice(id.indexOf('@', 1) + 1)
    if (/^(npm|workspace|link|file|root):/.test(resolution) || /^\d/.test(resolution)) continue
    if (isOutsideUrl(resolution) || /^[^:/\s]+\/[^:/\s]+(#|$)/.test(resolution)) {
      // The folder is named by the key (`alias`, or `<parent>/<child>` for a nested package) and the package's own
      // name is in the id. An aliased dependency has two names, so the entry is kept under both: an extra name is
      // harmless because entries are only added for packages the app autolinks.
      const tail = entry
        .filter((part): part is string => typeof part === 'string')
        .slice(1)
        .join(' ')
      const value = `${resolution}${tail ? ` ${tail}` : ''}`
      addOutside(found, nameOfSpec(id), value)
      addOutside(found, folderOfKey(key), value)
    }
  }
  return found
}

const LOCKFILES: [string, (text: string, dir: string) => Entries][] = [
  ['bun.lock', readBunLock],
  ['pnpm-lock.yaml', readPnpmLock],
  ['yarn.lock', readYarnLock],
  ['package-lock.json', readPackageLock],
]

/** The lockfile of the project: the first of the lockfile names in the root or a folder above it (a workspace root). */
export function findLockfile(root: string): { path: string; read: (text: string, dir: string) => Entries } | null {
  let dir = root
  for (;;) {
    for (const [name, read] of LOCKFILES) {
      const path = join(dir, name)
      if (existsSync(path)) return { path, read }
    }
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/**
 * Packages the lockfile says came from a git repository or a tarball URL, with the resolved value (a git commit, or the
 * tarball URL and its integrity hash), and packages it says are patched, with the identity of each patch. A package like
 * that can change its native code without changing its version, but not without changing this value. No lockfile gives
 * an empty map; an unreadable one throws a `LockfileError`.
 */
export function readOutsideEntries(root: string): OutsideEntries {
  const lockfile = findLockfile(root)
  if (lockfile === null) return new Map()
  let entries: Entries
  try {
    entries = lockfile.read(readFileSync(lockfile.path, 'utf8'), dirname(lockfile.path))
  } catch (error) {
    throw new LockfileError(`cannot read ${lockfile.path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const merged: OutsideEntries = new Map()
  for (const [name, values] of entries.outside) merged.set(name, [...values].sort().join('\n'))
  for (const [name, identities] of entries.patches) {
    const patches = [...identities].sort().map((identity) => `patch ${identity}`)
    merged.set(name, [merged.get(name), ...patches].filter((part) => part !== undefined).join('\n'))
  }
  return merged
}
