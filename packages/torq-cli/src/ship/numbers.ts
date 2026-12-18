import { existsSync, readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MAX_BUILD_NUMBER_FLOOR, type Framework, type Platform } from 'torq-protocol'
import type { ShipApi } from '../api'
import { readExpoConfig } from '../bundle/rn/setup'
import { detectFramework } from '../config'
import { CliError } from '../errors'
import { childEnv } from './env'

/** The CLI refuses a number this far above the store's highest build (ship.md, D7). */
const MAX_JUMP = 1000

/** What reads the machine. Tests replace both, so none of them needs Xcode or an installed Expo. */
export interface NumberDeps {
  /** The Expo config as `expo config` resolves it, or null when it cannot be read. */
  expoConfig: (root: string) => Promise<Record<string, unknown> | null>
  /** The output of `xcodebuild -showBuildSettings` for an Xcode project, or null when it cannot run. */
  xcodeSettings: (project: string) => Promise<string | null>
}

async function runXcodeSettings(project: string): Promise<string | null> {
  try {
    const child = Bun.spawn(['xcodebuild', '-showBuildSettings', '-project', project, '-configuration', 'Release'], {
      env: childEnv(process.env),
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const [stdout, exit] = await Promise.all([new Response(child.stdout).text(), child.exited])
    return exit === 0 ? stdout : null
  } catch {
    // No xcodebuild on this machine (Linux).
    return null
  }
}

export const realNumberDeps: NumberDeps = { expoConfig: readExpoConfig, xcodeSettings: runXcodeSettings }

/** An integer build number; anything else counts as 0. */
function integer(value: unknown): number {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : ''
  return /^\d+$/.test(text) ? Number(text) : 0
}

const maxOf = (values: number[]): number => values.reduce((a, b) => Math.max(a, b), 0)

async function readIfExists(path: string): Promise<string | null> {
  return existsSync(path) ? readFile(path, 'utf8') : null
}

/** The values of `CURRENT_PROJECT_VERSION` in build settings or in a `project.pbxproj`. */
const projectVersions = (text: string): number[] =>
  [...text.matchAll(/CURRENT_PROJECT_VERSION\s*=\s*"?([^";\s]*)"?/g)].map((match) => integer(match[1]))

/** The iOS number of the native project under `ios/`: Xcode's setting, else the literals in the files. */
async function nativeIos(root: string, deps: NumberDeps): Promise<number> {
  const ios = join(root, 'ios')
  if (!existsSync(ios)) return 0
  const projects = readdirSync(ios).filter((name) => name.endsWith('.xcodeproj') && name !== 'Pods.xcodeproj')
  const found: number[] = []
  for (const name of projects) {
    const project = join(ios, name)
    const settings = await deps.xcodeSettings(project)
    if (settings !== null) {
      found.push(...projectVersions(settings))
      continue
    }
    // `xcodebuild` is not available or failed: read the literals instead.
    found.push(...projectVersions((await readIfExists(join(project, 'project.pbxproj'))) ?? ''))
    for (const plist of readdirSync(ios, { withFileTypes: true })) {
      if (!plist.isDirectory()) continue
      const info = await readIfExists(join(ios, plist.name, 'Info.plist'))
      const literal = /<key>CFBundleVersion<\/key>\s*<string>([^<]*)<\/string>/.exec(info ?? '')
      if (literal !== null) found.push(integer(literal[1]))
    }
  }
  return maxOf(found)
}

/** `versionCode` of `android/app/build.gradle` or `build.gradle.kts`. */
async function nativeAndroid(root: string): Promise<number> {
  const found: number[] = []
  for (const name of ['build.gradle', 'build.gradle.kts']) {
    const text = await readIfExists(join(root, 'android', 'app', name))
    for (const match of (text ?? '').matchAll(/\bversionCode\s*=?\s*(\S+)/g)) found.push(integer(match[1]))
  }
  return maxOf(found)
}

/** `ios.buildNumber` or `android.versionCode`, from `expo config`, else from `app.json` when Expo cannot be run. */
async function expoNumber(root: string, platform: Platform, deps: NumberDeps): Promise<number> {
  let config = await deps.expoConfig(root)
  if (config === null) {
    try {
      const app = JSON.parse((await readIfExists(join(root, 'app.json'))) ?? '{}') as Record<string, unknown>
      config = (app.expo ?? app) as Record<string, unknown>
    } catch {
      return 0
    }
  }
  const section = config[platform]
  if (typeof section !== 'object' || section === null) return 0
  return integer((section as Record<string, unknown>)[platform === 'ios' ? 'buildNumber' : 'versionCode'])
}

/**
 * The highest build number the project at `root` already carries for `platform`. An Expo app gives its config's number;
 * an app with native folders also gives theirs. A value that is not an integer counts as 0.
 */
export async function projectBuildNumber(
  root: string,
  framework: Framework,
  platform: Platform,
  deps: NumberDeps = realNumberDeps,
): Promise<number> {
  const native = platform === 'ios' ? await nativeIos(root, deps) : await nativeAndroid(root)
  if (framework === 'react-native' && detectFramework(root).expo) {
    return Math.max(native, await expoNumber(root, platform, deps))
  }
  return native
}

/**
 * Takes the next number from the server. It refuses an answer at or below `floor`, or at or above Play's limit. When the
 * store's own highest build is known (`storeHighest`, read with an upload key), it also refuses an answer more than 1,000
 * above it: the store is the one source a wrong or stolen server cannot change. The project's number is no such check,
 * because builds that take their number from Torq leave it unchanged.
 */
export async function takeBuildNumber(
  api: Pick<ShipApi, 'buildNumbers'>,
  appId: string,
  platform: Platform,
  floor: number,
  storeHighest: number | null = null,
): Promise<number> {
  const { buildNumber } = await api.buildNumbers.take({ appId, platform, floor })
  const tooHigh =
    buildNumber > MAX_BUILD_NUMBER_FLOOR || (storeHighest !== null && buildNumber > storeHighest + MAX_JUMP)
  if (!Number.isInteger(buildNumber) || buildNumber <= floor || tooHigh) {
    const limit =
      storeHighest === null ? '' : `, nor more than ${MAX_JUMP} above the store's highest build ${storeHighest}`
    throw new CliError(
      `the server answered build number ${buildNumber}, which is not above the floor ${floor}${limit}. Nothing was used.`,
    )
  }
  return buildNumber
}
