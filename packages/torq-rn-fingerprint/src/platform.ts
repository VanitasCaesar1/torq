import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Fingerprint, FingerprintSource } from '@expo/fingerprint'
import type { Platform } from './hook'

const AUTOLINKING_ID = 'rncoreAutolinkingConfig'

function sourceId(source: FingerprintSource): string {
  switch (source.type) {
    case 'contents':
      return source.id
    case 'package':
      return source.overrideHashKey ?? `${source.name}@${source.version}`
    default:
      return source.overrideHashKey ?? source.filePath
  }
}

const SKIPPED_FOLDERS = new Set(['node_modules', 'Pods', 'build', '.git'])

/** Whether a folder holds a file or folder `matches` accepts, looking at most `depth` folders down and skipping what is installed. */
function holdsFile(dir: string, matches: (name: string) => boolean, depth: number): boolean {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return false
  }
  for (const entry of entries) {
    if (SKIPPED_FOLDERS.has(entry.name)) continue
    if (matches(entry.name)) return true
    if (entry.isDirectory() && depth > 0 && holdsFile(join(dir, entry.name), matches, depth - 1)) return true
  }
  return false
}

/** The folder of an installed package, found as Node does: `node_modules/<name>` here or in a folder above. */
function installedFolder(project: string, name: string): string | null {
  let dir: string
  try {
    dir = realpathSync(project)
  } catch {
    return null
  }
  for (;;) {
    const candidate = join(dir, 'node_modules', name)
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/** The app's own `react-native.config.js` (or its `.cjs`, `.mjs`, `.ts` and `.json` forms), or an empty string. */
function projectConfigText(project: string): string {
  for (const name of ['js', 'cjs', 'mjs', 'ts', 'json']) {
    try {
      return readFileSync(join(project, `react-native.config.${name}`), 'utf8')
    } catch {
      // Not there.
    }
  }
  return ''
}

// C-family sources and prebuilt binaries count for both platforms: an app's own build can compile or link them.
const C_FAMILY = String.raw`c|cc|cpp|cxx|h|hpp`
const IOS_CODE = new RegExp(String.raw`\.(podspec|xcodeproj|xcframework|framework|mm?|swift|a|dylib|${C_FAMILY})$`)
const ANDROID_CODE = new RegExp(String.raw`\.(gradle|java|kt|aar|jar|so|${C_FAMILY})$|\.gradle\.kts$|^CMakeLists\.txt$`)

/**
 * Whether the package has native code for the platform in its folder, looking at most 8 folders down, skipping
 * `node_modules`, `Pods`, `build` and `.git`, and not following symlinked folders:
 * for iOS a podspec, an Xcode project, a prebuilt `.xcframework`, `.framework`, `.a` or `.dylib`, or a source file (`.m`,
 * `.mm`, `.swift`, or C-family: `.c`, `.cc`, `.cpp`, `.cxx`, `.h`, `.hpp`); for Android a Gradle file, a prebuilt `.aar`,
 * `.jar` or `.so`, a source file (`.java`, `.kt`, or C-family) or `CMakeLists.txt`. An old library can ship sources with no podspec and be linked
 * from a podspec or Gradle file in the app, so sources count, not only the files the CLI looks for.
 * The library strips the package's folder from the config it hashes, so the folder is found by name. When it cannot be
 * found, the answer is yes, so that the package keeps counting.
 */
function hasNativeCode(project: string, name: string, platform: Platform): boolean {
  const root = installedFolder(project, name)
  if (root === null) return true
  // A workspace or `link:` package is a symlink into a folder outside `node_modules`: it is hashed by its whole folder
  // and counts for both platforms.
  try {
    if (!/(^|[\\/])node_modules[\\/]/.test(realpathSync(root))) return true
  } catch {
    return true
  }
  return holdsFile(root, (file) => (platform === 'ios' ? IOS_CODE : ANDROID_CODE).test(file), 8)
}

/**
 * `npx react-native config`, which an app that is not an Expo app gets its autolinking from, lists every dependency with native
 * code for either platform, and `@expo/fingerprint` hashes them all for each platform. So an Android-only package would
 * move the iOS id. This takes the dependencies with no code for `platform` out of the result: their package sources and
 * their entries in the autolinking config. A dependency counts as having none only when the CLI reports no code for
 * the platform and the package folder has none either: a project can switch autolinking off for a platform
 * (`react-native.config.js`) and link the package by hand, and its native code is then in the binary. A workspace or
 * `link:` package (its folder is outside `node_modules`), and a package the app's own `react-native.config.*` names,
 * always count. The hash is the library's own (a SHA-256 over
 * each source's id and hash, in order), so a result with nothing to take out comes back as it is, and every project it
 * does not touch keeps its id.
 */
export function onlyPlatformPackages(result: Fingerprint, platform: Platform, project: string): Fingerprint {
  const config = result.sources.find(
    (source): source is Extract<FingerprintSource, { type: 'contents' }> =>
      source.type === 'contents' && source.id === AUTOLINKING_ID,
  )
  if (config === undefined) return result
  let dependencies: unknown
  try {
    dependencies = JSON.parse(config.contents.toString())
  } catch {
    return result
  }
  if (!Array.isArray(dependencies)) return result
  const other = new Set<string>()
  const configText = projectConfigText(project)
  const kept = dependencies.filter((item: unknown) => {
    const dep = item as { name?: unknown; platforms?: Record<string, unknown> | null }
    if (typeof dep.name !== 'string' || dep.platforms == null || dep.platforms[platform] != null) return true
    // A package the app's own config names may be switched off for this platform and linked by hand from a podspec or
    // Gradle file outside its folder, so it keeps counting.
    if (configText.includes(dep.name) || hasNativeCode(project, dep.name, platform)) return true
    other.add(dep.name)
    return false
  })
  if (other.size === 0) return result
  const sources = result.sources
    .filter(
      (source) =>
        !(
          source.type === 'package' &&
          other.has(source.name) &&
          source.reasons.length === 1 &&
          source.reasons[0] === 'rncoreAutolinking'
        ),
    )
    .map((source): FingerprintSource => {
      if (source !== config) return source
      // The library writes an empty config as an object, a list of dependencies as an array.
      const contents = kept.length === 0 ? '{}' : JSON.stringify(kept)
      return { ...source, contents, hash: createHash('sha256').update(contents).digest('hex') }
    })
  const hasher = createHash('sha256')
  for (const source of sources) {
    if (source.hash == null) continue
    hasher.update(sourceId(source))
    hasher.update(source.hash)
  }
  return { sources, hash: hasher.digest('hex') }
}
