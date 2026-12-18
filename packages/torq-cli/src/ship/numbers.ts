import { existsSync, readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MAX_BUILD_NUMBER_FLOOR, type Framework, type Platform } from 'torq-protocol'
import type { ShipApi } from '../api'
import { readExpoConfig } from '../bundle/rn/setup'
import { detectFramework } from '../config'
import type { Context } from '../context'
import { CliError } from '../errors'
import { childEnv } from './env'
import { connectApple } from './stores/apple'
import { connectPlay } from './stores/play'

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

/** The Expo config as `expo config` resolves it, else `app.json`'s when Expo cannot be run. Null when neither reads. */
async function expoConfigOf(root: string, deps: NumberDeps): Promise<Record<string, unknown> | null> {
  const config = await deps.expoConfig(root)
  if (config !== null) return config
  try {
    const app = JSON.parse((await readIfExists(join(root, 'app.json'))) ?? '{}') as Record<string, unknown>
    return (app.expo ?? app) as Record<string, unknown>
  } catch {
    return null
  }
}

/** `ios.buildNumber` or `android.versionCode`, from `expo config`, else from `app.json` when Expo cannot be run. */
async function expoNumber(root: string, platform: Platform, deps: NumberDeps): Promise<number> {
  const config = await expoConfigOf(root, deps)
  if (config === null) return 0
  const section = config[platform]
  if (typeof section !== 'object' || section === null) return 0
  return integer((section as Record<string, unknown>)[platform === 'ios' ? 'buildNumber' : 'versionCode'])
}

/** The Android package of the project: Expo's `android.package`, else `applicationId` in `android/app/build.gradle`. */
export async function androidPackage(root: string, framework: Framework, deps: NumberDeps): Promise<string | null> {
  if (framework === 'react-native' && detectFramework(root).expo) {
    const section = (await expoConfigOf(root, deps))?.android
    const name = typeof section === 'object' && section !== null ? (section as Record<string, unknown>).package : null
    if (typeof name === 'string' && name !== '') return name
  }
  for (const file of ['build.gradle', 'build.gradle.kts']) {
    const text = await readIfExists(join(root, 'android', 'app', file))
    const match = /\bapplicationId\s*=?\s*["']([^"']+)["']/.exec(text ?? '')
    if (match?.[1] !== undefined) return match[1]
  }
  return null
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

/**
 * The highest `versionCode` Play holds for the project's app, when an Android build is asked for and a Play key is in
 * the store. Null otherwise, and null with a note on standard error when Play cannot be asked: the floor then rests on
 * the project and the server, as it does without a key.
 */
export async function playStoreHighest(
  ctx: Pick<Context, 'env' | 'fetch' | 'err' | 'registerSecret'>,
  root: string,
  framework: Framework,
  platform: Platform,
  deps: NumberDeps,
  sleep: (ms: number) => Promise<void>,
): Promise<number | null> {
  if (platform !== 'android') return null
  try {
    const play = await connectPlay({ root, env: ctx.env, fetch: ctx.fetch, registerSecret: ctx.registerSecret }, sleep)
    if (play === null) return null
    const packageName = await androidPackage(root, framework, deps)
    if (packageName === null) {
      ctx.err("note: Play's highest build was not read: the project's Android package could not be found")
      return null
    }
    return await play.client.highestVersionCode(play.token, packageName)
  } catch (error) {
    ctx.err(`note: Play's highest build was not read (${error instanceof Error ? error.message : String(error)})`)
    return null
  }
}

/** What a build setting file says: the first value of `name` that is a literal, not `$(OTHER)`. */
const setting = (text: string, name: string): string[] =>
  [...text.matchAll(new RegExp(`\\b${name}\\s*=\\s*"?([^";\\s]*)"?`, 'g'))]
    .map((match) => match[1] ?? '')
    .filter((value) => value !== '' && !value.includes('$('))

/**
 * The bundle identifier and marketing version of the project's iOS app. An Expo app gives its config's
 * `ios.bundleIdentifier` and `version`; an app with native folders gives Xcode's settings. With several targets the
 * shortest identifier is the app's, because an extension's identifier extends it. Null when either is not found.
 */
export async function iosIdentity(
  root: string,
  framework: Framework,
  deps: NumberDeps,
): Promise<{ bundleId: string; version: string } | null> {
  if (framework === 'react-native' && detectFramework(root).expo) {
    const config = await expoConfigOf(root, deps)
    const ios = config?.ios
    const bundleId = typeof ios === 'object' && ios !== null ? (ios as Record<string, unknown>).bundleIdentifier : null
    const version = config?.version
    if (typeof bundleId === 'string' && bundleId !== '' && typeof version === 'string' && version !== '')
      return { bundleId, version }
  }
  const dir = join(root, 'ios')
  if (!existsSync(dir)) return null
  const bundleIds: string[] = []
  const versions: string[] = []
  for (const name of readdirSync(dir).filter((item) => item.endsWith('.xcodeproj') && item !== 'Pods.xcodeproj')) {
    const project = join(dir, name)
    const text = (await deps.xcodeSettings(project)) ?? (await readIfExists(join(project, 'project.pbxproj'))) ?? ''
    bundleIds.push(...setting(text, 'PRODUCT_BUNDLE_IDENTIFIER'))
    versions.push(...setting(text, 'MARKETING_VERSION'))
  }
  const bundleId = bundleIds.sort((a, b) => a.length - b.length)[0]
  const version = versions[0]
  return bundleId === undefined || version === undefined ? null : { bundleId, version }
}

/**
 * The highest build number App Store Connect holds for the project's marketing version, when an iOS build is asked for
 * and an App Store Connect key is in the store. Null otherwise, and null with a note on standard error when Apple
 * cannot be asked: the floor then rests on the project and the server, as it does without a key.
 */
export async function appleStoreHighest(
  ctx: Pick<Context, 'env' | 'fetch' | 'err' | 'registerSecret'>,
  root: string,
  framework: Framework,
  platform: Platform,
  deps: NumberDeps,
  sleep: (ms: number) => Promise<void>,
): Promise<number | null> {
  if (platform !== 'ios') return null
  try {
    const apple = await connectApple(
      { root, env: ctx.env, fetch: ctx.fetch, registerSecret: ctx.registerSecret },
      sleep,
    )
    if (apple === null) return null
    const identity = await iosIdentity(root, framework, deps)
    if (identity === null) {
      ctx.err(
        "note: Apple's highest build was not read: the project's bundle identifier and version could not be found",
      )
      return null
    }
    const appId = await apple.client.appExists(identity.bundleId)
    if (appId === null) {
      ctx.err(`note: Apple's highest build was not read: App Store Connect has no app ${identity.bundleId}`)
      return null
    }
    return await apple.client.highestBuild(appId, identity.version)
  } catch (error) {
    ctx.err(`note: Apple's highest build was not read (${error instanceof Error ? error.message : String(error)})`)
    return null
  }
}
