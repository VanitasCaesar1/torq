import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import type { HashSourceContents } from '@expo/fingerprint'
import { git } from './git'
import { findLockfile } from './lockfile'

/** Folders that hold patches for installed packages: Yarn's `yarn patch`, and `patch-package`, pnpm and Bun. */
const PATCH_FOLDERS = ['.yarn/patches', 'patches']

/** Files that are not patches. */
const IGNORED = new Set(['.DS_Store', '.gitkeep'])

/**
 * The files of a folder, sorted, as paths from it. In a git checkout these are the files git tracks, as for `ios/` and
 * `android/`, so a stray local file does not give a local id that the store build's checkout does not have. Without
 * git, every file.
 */
function filesUnder(dir: string): string[] {
  const listed =
    git(dir, ['rev-parse', '--is-inside-work-tree'])?.trim() === 'true' ? git(dir, ['ls-files', '-z', '--', '.']) : null
  const names = listed === null ? walk(dir) : listed.split('\0').filter(Boolean)
  return names
    .filter((name) => !IGNORED.has(name.slice(name.lastIndexOf('/') + 1)) && existsSync(join(dir, name)))
    .sort()
}

function walk(dir: string, prefix = ''): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) found.push(...walk(join(dir, entry.name), path))
    else if (entry.isFile()) found.push(path)
  }
  return found
}

/**
 * The patch folders `@expo/fingerprint` does not hash. It hashes `<root>/patches` only, so a Yarn patch in
 * `.yarn/patches`, and the `patches` and `.yarn/patches` folders of every folder from the app up to the workspace root
 * (the one with the lockfile), would change a package's native code without changing its name and version. (A patch
 * kept elsewhere counts when the lockfile names it: see `lockfile.ts`.) Each folder that exists and holds a file is one
 * `contents` source, named by its path from the workspace root (the folder with the lockfile), so the id does not
 * depend on where the checkout is. A project with none of these folders gets no source.
 */
export function patchSources(root: string): HashSourceContents[] {
  let start = root
  try {
    start = realpathSync(root)
  } catch {
    // The folder is used as it is.
  }
  let top = dirname(findLockfile(start)?.path ?? join(start, 'package.json'))
  // A lockfile above the checkout (a stray one in a home folder) does not make its folder part of the project.
  const checkout = git(start, ['rev-parse', '--show-toplevel'])?.trim()
  if (checkout && relative(checkout, top).startsWith('..')) top = checkout
  const sources: HashSourceContents[] = []
  for (let dir = start; ; dir = dirname(dir)) {
    for (const folder of PATCH_FOLDERS) {
      // `<root>/patches` is the library's own source.
      if (dir === start && folder === 'patches') continue
      const path = join(dir, folder)
      if (!existsSync(path) || !statSync(path).isDirectory()) continue
      const files = filesUnder(path)
      if (files.length === 0) continue
      const lines = files.map(
        (file) =>
          `${file}\0${createHash('sha256')
            .update(readFileSync(join(path, file)))
            .digest('hex')}`,
      )
      const id = `torqPatches:${relative(top, path).split('\\').join('/')}`
      sources.push({ type: 'contents', id, contents: lines.join('\n'), reasons: ['torqPatches'] })
    }
    if (dir === top || dirname(dir) === dir) break
  }
  return sources
}
