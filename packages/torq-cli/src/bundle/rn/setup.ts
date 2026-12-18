// What `torq doctor` checks in a React Native project beyond the fingerprint (react-native.md, section 8): the setup
// that `torq init` or the Expo plugin makes, the first import, the bundle settings and the lock file. Each returns the
// warnings it found; none refuses.
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { TorqConfig } from '../../config'
import { expoCliPath, nodeBinary } from './bundle'
import { childEnv } from '../../ship/env'

/** The words in the build files that mean the app bundles its JavaScript another way. */
export const BUNDLE_SETTING_WORDS = [
  'entryFile',
  'ENTRY_FILE',
  'bundleConfig',
  'extraPackagerArgs',
  'hermesFlags',
] as const

async function readIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

/** Files under `root` matching `pattern`, as relative paths, never inside `Pods/` or `build/`. */
async function scan(root: string, pattern: string): Promise<string[]> {
  const found: string[] = []
  for await (const file of new Bun.Glob(pattern).scan({ cwd: root, dot: true })) {
    if (!file.includes('/Pods/') && !file.includes('/build/') && !file.includes('node_modules/')) found.push(file)
  }
  return found.sort()
}

/**
 * The text of a build file without its comments: `//` and `/* *\/` in Gradle files, `#` lines in `.xcode.env`. The
 * templates' `build.gradle` names every setting in commented-out examples, which change nothing.
 */
function withoutComments(file: string, text: string): string {
  if (file.endsWith('.gradle') || file.endsWith('.gradle.kts')) {
    return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  }
  if (file.endsWith('.xcode.env')) return text.replace(/^\s*#.*$/gm, '')
  return text
}

/**
 * R13: a plain text search of the build files, past their comments, for the settings an app changes when it bundles
 * another way. A warning for each word found, unless `torq.json` has a `bundle` block.
 */
export async function bundleSettingsWarnings(root: string, config: TorqConfig | null): Promise<string[]> {
  if (config?.bundle !== undefined) return []
  const files = [
    'android/app/build.gradle',
    'android/app/build.gradle.kts',
    ...(await scan(root, 'ios/*.xcodeproj/project.pbxproj')),
    'ios/.xcode.env',
  ]
  const warnings: string[] = []
  for (const file of files) {
    const raw = await readIfExists(join(root, file))
    if (raw === null) continue
    const text = withoutComments(file, raw)
    for (const word of BUNDLE_SETTING_WORDS) {
      if (!text.includes(word)) continue
      warnings.push(
        `warning: ${file} mentions ${word}, and torq.json has no "bundle" block. Torq bundles with the template defaults, so an update could differ from the store build. Put the app's settings in torq.json "bundle" (see the React Native docs).`,
      )
    }
  }
  return warnings
}

/** Whether git tracks `file` in the repository holding `root`; without git, whether the file exists. */
async function tracked(root: string, file: string): Promise<boolean> {
  try {
    const git = Bun.spawn(['git', '-C', root, 'ls-files', '--', file], {
      env: childEnv(process.env),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [out, exit] = await Promise.all([new Response(git.stdout).text(), git.exited])
    if (exit === 0) return out.trim() !== ''
  } catch {
    // git is not installed: fall through to the file check
  }
  return existsSync(join(root, file))
}

/** A bare app with `ios/Podfile` and no tracked `ios/Podfile.lock`: the lock file counts nowhere in the fingerprint. */
export async function podfileLockWarning(root: string): Promise<string[]> {
  if (!existsSync(join(root, 'ios/Podfile'))) return []
  if (await tracked(root, 'ios/Podfile.lock')) return []
  return [
    'warning: ios/Podfile.lock is not tracked. It counts toward the iOS fingerprint only when it is, so pods that resolve differently on the builder go unseen. Commit it.',
  ]
}

/** The first import of a JavaScript file: its module name, or null when the file has none. Comments are skipped. */
export function firstImport(code: string): string | null {
  const text = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const match =
    /^\s*(?:import\s+(?:[\w*{}\s,$]+\s+from\s+)?|(?:const|var|let)\s+[\w{}\s,$]+=\s*require\(\s*|require\(\s*)['"]([^'"]+)['"]/m.exec(
      text,
    )
  return match?.[1] ?? null
}

/** Section 6: `import 'react-native-torq'` first in the entry file, which headless error reports need. */
export async function firstImportWarning(entry: string): Promise<string[]> {
  const code = await readIfExists(entry)
  if (code === null) return [`warning: the entry file ${entry} was not found.`]
  if (firstImport(code) === 'react-native-torq') return []
  return [
    `warning: the first import of ${entry} is not 'react-native-torq'. Headless error reports and the rejection tracker need it first.`,
  ]
}

/** The Expo config as `expo config` resolves it, or null when it cannot be read. */
export async function readExpoConfig(root: string): Promise<Record<string, unknown> | null> {
  let cli: string
  try {
    cli = expoCliPath(root)
  } catch {
    return null
  }
  const child = Bun.spawn([nodeBinary(), cli, 'config', '--json', '--type', 'public'], {
    cwd: root,
    env: { ...childEnv(process.env), CI: '1' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, exit] = await Promise.all([new Response(child.stdout).text(), child.exited])
  if (exit !== 0) return null
  try {
    return JSON.parse(stdout.slice(stdout.indexOf('{'))) as Record<string, unknown>
  } catch {
    return null
  }
}

/** The plugin names in the Expo config as `expo config` resolves it, or null when it cannot be read. */
async function expoPlugins(root: string): Promise<string[] | null> {
  const config = await readExpoConfig(root)
  if (config === null) return null
  if (!Array.isArray(config.plugins)) return []
  return config.plugins.map((plugin) => (Array.isArray(plugin) ? String(plugin[0]) : String(plugin)))
}

/**
 * The setup checks. Bare: `Torq.bundleURL()` in a Swift file under `ios/` and `Torq.jsBundleFile(` in
 * `MainApplication.kt`. Expo: `react-native-torq` among the resolved plugins. With `platform`, a bare app is checked
 * for that platform only, as a build for one platform needs.
 */
export async function setupWarnings(root: string, expo: boolean, platform?: 'ios' | 'android'): Promise<string[]> {
  if (expo) {
    const plugins = await expoPlugins(root)
    if (plugins === null)
      return ['warning: the Expo config could not be read, so the react-native-torq plugin was not checked.']
    return plugins.some((name) => name === 'react-native-torq' || name.startsWith('react-native-torq/'))
      ? []
      : [
          'warning: "react-native-torq" is not in the Expo config\'s plugins, so prebuild will not set Torq up. Add it to "plugins".',
        ]
  }
  const warnings: string[] = []
  const found = async (pattern: string, needle: string): Promise<boolean> => {
    for (const file of await scan(root, pattern)) {
      if ((await readIfExists(join(root, file)))?.includes(needle)) return true
    }
    return false
  }
  if (platform !== 'android' && existsSync(join(root, 'ios')) && !(await found('ios/**/*.swift', 'Torq.bundleURL()'))) {
    warnings.push(
      'warning: no Swift file under ios/ calls Torq.bundleURL(), so iOS builds never run an update. `torq init` prints the edit.',
    )
  }
  if (
    platform !== 'ios' &&
    existsSync(join(root, 'android')) &&
    !(await found('android/app/src/**/MainApplication.kt', 'Torq.jsBundleFile('))
  ) {
    warnings.push(
      'warning: MainApplication.kt does not call Torq.jsBundleFile(, so Android builds never run an update. `torq init` prints the edit.',
    )
  }
  return warnings
}
