import { createFingerprintAsync, type Fingerprint } from '@expo/fingerprint'
import { createRequire } from 'node:module'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { assertAutolinked, toSources, type Source } from './checks'
import type { Platform } from './hook'
import { buildOptions, ENGINE, packagesIn } from './options'
import { onlyPlatformPackages } from './platform'

export { diffSources, type Source, type SourceDiff } from './checks'
export { ENGINE, FINGERPRINT_VERSION } from './options'
export { LockfileError } from './lockfile'
export type { Platform } from './hook'

export interface FingerprintResult {
  /** 64 hex characters: Torq's framework id for a React Native build. */
  frameworkId: string
  engine: string
  sources: Source[]
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/** Whether `package.json` lists `expo` as a dependency, a dev dependency or a peer dependency. */
function listsExpo(root: string): boolean {
  const packageJson = readText(join(root, 'package.json'))
  if (packageJson === null) return false
  try {
    const pkg = JSON.parse(packageJson) as Record<string, Record<string, string> | undefined>
    return ['dependencies', 'devDependencies', 'peerDependencies'].some((field) => pkg[field]?.expo !== undefined)
  } catch {
    // A package.json that does not parse lists nothing; the library reports it.
    return false
  }
}

/**
 * Whether the platform's native project is built with Expo's autolinking: the iOS `Podfile` mentions `use_expo_modules`
 * or `expo-modules-autolinking`, the Android `settings.gradle(.kts)` mentions `useExpoModules`,
 * `expo-autolinking-settings` or `expo-modules-autolinking`. A project without that native folder is an Expo project
 * that has not run `expo prebuild` yet, unless its `react-native.config.*` sets a `sourceDir`: the React Native CLI can
 * keep the native project in another folder, so such an app stays on the React Native CLI path, as before.
 */
function buildsWithExpo(root: string, platform: Platform): boolean {
  const mentions = (files: string[], words: string[]): boolean =>
    files.some((file) => {
      const text = readText(join(root, file))
      return text !== null && words.some((word) => text.includes(word))
    })
  const movesNativeFolder = (): boolean =>
    mentions(
      ['react-native.config.js', 'react-native.config.cjs', 'react-native.config.mjs', 'react-native.config.ts'],
      ['sourceDir'],
    )
  if (platform === 'ios') {
    if (!existsSync(join(root, 'ios'))) return !movesNativeFolder()
    return mentions(['ios/Podfile'], ['use_expo_modules', 'expo-modules-autolinking'])
  }
  if (!existsSync(join(root, 'android'))) return !movesNativeFolder()
  return mentions(
    ['android/settings.gradle', 'android/settings.gradle.kts'],
    ['useExpoModules', 'expo-autolinking-settings', 'expo-modules-autolinking'],
  )
}

/**
 * Whether the library runs `expo-modules-autolinking resolve` for the project: it resolves `expo`, then
 * `expo-modules-autolinking` from there, walking up into a workspace root's `node_modules` as Node does. The library
 * resolves only from the real path of the project (it follows symlinks first), so this does the same.
 */
function resolvesExpoAutolinking(root: string): boolean {
  const resolveFrom = (file: string, request: string): string | null => {
    try {
      return createRequire(file).resolve(request)
    } catch {
      return null
    }
  }
  let dir: string
  try {
    dir = realpathSync(root)
  } catch {
    dir = resolve(root)
  }
  const expoPackage = resolveFrom(join(dir, 'noop.js'), 'expo/package.json')
  return resolveFrom(expoPackage ?? join(dir, 'noop.js'), 'expo-modules-autolinking/package.json') !== null
}

/**
 * The library loads the project's `package.json` with `require`, which keeps it for the life of the process. Forget it,
 * so a process that fingerprints a project again after a change reads the new file.
 */
function forgetPackageJson(root: string): void {
  try {
    delete createRequire(import.meta.url).cache[realpathSync(join(root, 'package.json'))]
  } catch {
    // No package.json, or no cache to clear: the library reports what it needs.
  }
}

/**
 * The native fingerprint of the project at `root` for one platform (design section 3). It throws an `Error` whose
 * message says what to do when the library cannot see the project's native packages.
 */
export async function fingerprint(input: {
  root: string
  platform: Platform
  salt?: string
}): Promise<FingerprintResult> {
  const { root, platform, salt } = input
  // An Expo app lists `expo`, or gets it from a workspace root: Expo's autolinking resolves and, for this platform, the
  // native folder is missing (only `expo prebuild` makes it; not with a `sourceDir`) or has Expo's hooks. Without
  // `expo-modules-autolinking` the library writes no Expo result to check, so nothing else decides.
  const expoModules = resolvesExpoAutolinking(root)
  const expo = listsExpo(root) || (expoModules && buildsWithExpo(root, platform))
  forgetPackageJson(root)
  // A package from git or a tarball counts by its lockfile entry, but only when it is autolinked, so a first pass finds
  // which packages are. Most projects have none of them and take one pass.
  let result: Fingerprint
  const first = buildOptions(root, platform, salt, null, expo)
  if (first.outside.size === 0) {
    result = onlyPlatformPackages(await createFingerprintAsync(root, first.options), platform, root)
  } else {
    const seen = onlyPlatformPackages(await createFingerprintAsync(root, first.options), platform, root)
    const autolinked = packagesIn(toSources(seen.sources).map((source) => source.id))
    result = onlyPlatformPackages(
      await createFingerprintAsync(root, buildOptions(root, platform, salt, autolinked, expo).options),
      platform,
      root,
    )
  }
  assertAutolinked(result.sources, expo, expo || expoModules, platform)
  return { frameworkId: result.hash, engine: ENGINE, sources: toSources(result.sources) }
}
