import { execFileSync } from 'node:child_process'
import { SourceSkips, type HashSourceContents, type Options } from '@expo/fingerprint'
import { makeFileHook, type Platform } from './hook'
import { readOutsideEntries } from './lockfile'

/** The `@expo/fingerprint` version, pinned exactly in `package.json`. */
export const FINGERPRINT_VERSION = '0.22.0'

/** The engine: a new library version or a change to these options is a new engine, so every id changes on purpose. */
export const ENGINE = `expo-fingerprint@${FINGERPRINT_VERSION}+torq1`

const SOURCE_SKIPS =
  SourceSkips.ExpoConfigVersions |
  SourceSkips.ExpoConfigRuntimeVersionIfString |
  SourceSkips.ExpoConfigNames |
  SourceSkips.ExpoConfigEASProject |
  SourceSkips.ExpoConfigExtraSection |
  SourceSkips.GitIgnore |
  SourceSkips.EasJson |
  SourceSkips.Easignore |
  SourceSkips.AutolinkingConfigPaths

const IGNORE_PATHS = [
  '**/android/local.properties',
  '**/ios/*.xcworkspace/**/*',
  '**/android/.idea/**/*',
  '**/android/**/*.iml',
  '**/android/.kotlin/**/*',
]

function git(root: string, args: string[]): string | null {
  try {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return null
  }
}

/** Escapes what a glob would read as syntax. */
function escapeGlob(path: string): string {
  return path.replace(/[\\*?[\]{}()!+@|]/g, '\\$&')
}

/**
 * Every file under `ios/` and `android/` that git does not track, as ignore patterns: what CI copies in
 * (`google-services.json`, a keystore, `xcuserdata`, `.xcode.env.local`) and what git ignores. A folder with no tracked
 * file is one pattern. Without git the list is empty and every file counts.
 */
export function untrackedPaths(root: string): string[] {
  if (git(root, ['rev-parse', '--is-inside-work-tree'])?.trim() !== 'true') return []
  const out = git(root, ['ls-files', '--others', '--directory', '-z', '--', 'ios', 'android'])
  if (out === null) return []
  return out
    .split('\0')
    .filter(Boolean)
    .map((path) => (path.endsWith('/') ? `${escapeGlob(path)}**/*` : escapeGlob(path)))
}

const NODE_MODULES_PACKAGE = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)(?:\/|$)/

/** The packages under `node_modules` that a source list names. */
export function packagesIn(paths: string[]): Set<string> {
  const names = new Set<string>()
  for (const path of paths) {
    const match = NODE_MODULES_PACKAGE.exec(path)
    if (match) names.add(match[1] as string)
  }
  return names
}

export interface BuiltOptions {
  options: Options
  /** Packages whose lockfile entry is a git or tarball URL. When none is autolinked, `extra` adds nothing. */
  outside: Map<string, string>
}

/** `createFingerprintAsync`'s options with every value Torq sets. `autolinked` names the packages the first pass saw. */
export function buildOptions(
  root: string,
  platform: Platform,
  salt: string | undefined,
  autolinked: Set<string> | null,
): BuiltOptions {
  const outside = readOutsideEntries(root)
  const extraSources: HashSourceContents[] = [
    { type: 'contents', id: 'torqEngine', contents: ENGINE, reasons: ['torqEngine'] },
  ]
  if (salt) extraSources.push({ type: 'contents', id: 'torqNativeSalt', contents: salt, reasons: ['torqNativeSalt'] })
  if (autolinked !== null) {
    for (const [name, resolved] of [...outside].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (autolinked.has(name)) {
        extraSources.push({
          type: 'contents',
          id: `torqLockEntry:${name}`,
          contents: resolved,
          reasons: ['torqLockEntry'],
        })
      }
    }
  }
  const options: Options = {
    platforms: [platform],
    hashAlgorithm: 'sha256',
    sourceSkips: SOURCE_SKIPS,
    ignorePaths: [...IGNORE_PATHS, ...untrackedPaths(root)],
    fileHookTransform: makeFileHook(platform),
    extraSources,
    nativeModuleSourceType: 'package',
    configPluginSourceType: 'package',
    silent: true,
  }
  return { options, outside }
}
