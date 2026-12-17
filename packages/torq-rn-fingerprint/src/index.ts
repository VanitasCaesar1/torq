import { createFingerprintAsync, type Fingerprint } from '@expo/fingerprint'
import { createRequire } from 'node:module'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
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

function dependsOnExpo(root: string): boolean {
  const file = join(root, 'package.json')
  if (!existsSync(file)) return false
  try {
    const pkg = JSON.parse(readFileSync(file, 'utf8')) as Record<string, Record<string, string> | undefined>
    return ['dependencies', 'devDependencies', 'peerDependencies'].some((field) => pkg[field]?.expo !== undefined)
  } catch {
    return false
  }
}

/**
 * Whether the library runs `expo-modules-autolinking resolve` for the project: it resolves `expo`, then
 * `expo-modules-autolinking` from there, walking up into a workspace root's `node_modules` as Node does. The library
 * starts from the real path of the project, so a project reached through a symlink is looked up from both paths.
 */
function resolvesExpoAutolinking(root: string): boolean {
  const resolveFrom = (file: string, request: string): string | null => {
    try {
      return createRequire(file).resolve(request)
    } catch {
      return null
    }
  }
  const resolvesFrom = (dir: string): boolean => {
    const expoPackage = resolveFrom(join(dir, 'noop.js'), 'expo/package.json')
    return resolveFrom(expoPackage ?? join(dir, 'noop.js'), 'expo-modules-autolinking/package.json') !== null
  }
  if (resolvesFrom(root)) return true
  try {
    return resolvesFrom(realpathSync(root))
  } catch {
    return false
  }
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
  const expo = dependsOnExpo(root)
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
  assertAutolinked(result.sources, expo, expo || resolvesExpoAutolinking(root), platform)
  return { frameworkId: result.hash, engine: ENGINE, sources: toSources(result.sources) }
}
