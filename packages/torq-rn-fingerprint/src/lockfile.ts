import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** A refusal the caller prints as it is. */
export class LockfileError extends Error {}

/** A package installed from a git repository or a tarball URL: its name and where its lockfile entry says it came from. */
export type OutsideEntries = Map<string, string>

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

function readPackageLock(text: string): OutsideEntries {
  const lock = JSON.parse(text) as {
    packages?: Record<string, { resolved?: string; integrity?: string; link?: boolean }>
  }
  const found: OutsideEntries = new Map()
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    const name = nameOfEntryPath(path)
    if (name === null || entry.link === true || typeof entry.resolved !== 'string') continue
    if (!isOutsideUrl(entry.resolved)) continue
    found.set(name, `${entry.resolved}${entry.integrity ? ` ${entry.integrity}` : ''}`)
  }
  return found
}

/** The name of a `name@range` key, which may start with `@` for a scope. */
function nameOfSpec(spec: string): string {
  const at = spec.indexOf('@', 1)
  return at === -1 ? spec : spec.slice(0, at)
}

function readYarnLock(text: string): OutsideEntries {
  const found: OutsideEntries = new Map()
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
      if (/^(npm|workspace|patch|portal|link|file|exec):/.test(resolution)) continue
      if (isOutsideUrl(resolution) || /^[^:/]+\/[^:/]+(#|$)/.test(resolution)) found.set(name, value)
      continue
    }
    const classic = /^\s+resolved\s+"([^"]+)"\s*$/m.exec(block)
    if (classic && isOutsideUrl(classic[1] as string)) found.set(name, classic[1] as string)
  }
  return found
}

function unquote(value: string): string {
  return value.replace(/^['"]|['"]$/g, '')
}

function readPnpmLock(text: string): OutsideEntries {
  const found: OutsideEntries = new Map()
  const lines = text.split('\n')
  let inPackages = false
  let key: string | null = null
  for (const line of lines) {
    if (/^\S/.test(line)) {
      inPackages = line.startsWith('packages:')
      key = null
      continue
    }
    if (!inPackages) continue
    const entry = /^ {2}(\S.*):\s*$/.exec(line)
    if (entry) {
      key = unquote(entry[1] as string)
      continue
    }
    const resolution = /^ {4}resolution:\s*\{(.*)\}\s*$/.exec(line)
    if (resolution && key !== null) {
      const body = resolution[1] as string
      const tarball = /tarball:\s*([^,}\s]+)/.exec(body)
      const commit = /commit:\s*([0-9a-f]+)/.exec(body)
      const repo = /repo:\s*([^,}\s]+)/.exec(body)
      const spec = key.startsWith('/') ? key.slice(1) : key
      const name = nameOfSpec(spec)
      if (commit) found.set(name, `${repo ? unquote(repo[1] as string) : ''}#${commit[1]}`)
      else if (tarball && !isRegistryTarball(unquote(tarball[1] as string))) {
        const integrity = /integrity:\s*([^,}\s]+)/.exec(body)
        found.set(name, `${unquote(tarball[1] as string)}${integrity ? ` ${integrity[1]}` : ''}`)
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

function readBunLock(text: string): OutsideEntries {
  const lock = parseJsonc(text) as { packages?: Record<string, unknown[]> }
  const found: OutsideEntries = new Map()
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    const id = entry[0]
    if (typeof id !== 'string') continue
    const resolution = id.slice(id.indexOf('@', 1) + 1)
    if (/^(npm|workspace|link|file|root):/.test(resolution) || /^\d/.test(resolution)) continue
    if (isOutsideUrl(resolution) || /^[^:/\s]+\/[^:/\s]+(#|$)/.test(resolution)) {
      const name = key.includes('/node_modules/') ? key.slice(key.lastIndexOf('/node_modules/') + 14) : key
      const tail = entry
        .filter((part): part is string => typeof part === 'string')
        .slice(1)
        .join(' ')
      found.set(name, `${resolution}${tail ? ` ${tail}` : ''}`)
    }
  }
  return found
}

const LOCKFILES: [string, (text: string) => OutsideEntries][] = [
  ['bun.lock', readBunLock],
  ['pnpm-lock.yaml', readPnpmLock],
  ['yarn.lock', readYarnLock],
  ['package-lock.json', readPackageLock],
]

/** The lockfile of the project: the first of the lockfile names in the root or a folder above it (a workspace root). */
export function findLockfile(root: string): { path: string; read: (text: string) => OutsideEntries } | null {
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
 * Packages the lockfile says came from a git repository or a tarball URL, with the resolved value: a git commit, or
 * the tarball URL and its integrity hash. A package like that can change its native code without changing its version,
 * but not without changing this value. No lockfile gives an empty map; an unreadable one throws a `LockfileError`.
 */
export function readOutsideEntries(root: string): OutsideEntries {
  const lockfile = findLockfile(root)
  if (lockfile === null) return new Map()
  try {
    return lockfile.read(readFileSync(lockfile.path, 'utf8'))
  } catch (error) {
    throw new LockfileError(`cannot read ${lockfile.path}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
