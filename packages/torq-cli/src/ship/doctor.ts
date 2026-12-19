// Ship's checks for `torq doctor` (docs/designs/ship.md, PR 11). Every finding is a warning line, never a failure, and
// every store call gives up after 10 seconds. A real `publish` never calls this.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Framework } from 'torq-protocol'
import { expiryWarnings, itemsOf, type CredentialItem } from '../commands/credentials'
import type { Context } from '../context'
import { findProject, readTargets } from './build-ios'
import { spawnRunner, type Runner } from './certs'
import { androidPackage, iosIdentity, realNumberDeps, type NumberDeps } from './numbers'
import { readStore, storeDir, variableName, type StorePlatform } from './store'
import { connectApple } from './stores/apple'
import { connectPlay, realSleep } from './stores/play'

export const STORE_CALL_TIMEOUT_MS = 10_000

/** What the checks read from outside the project. Tests replace all of it, so none needs Xcode or a network. */
export interface ShipDoctorDeps {
  /** `xcodebuild -showBuildSettings`, to list the targets. */
  tool: Runner
  numbers: NumberDeps
  sleep: (ms: number) => Promise<void>
  connectApple: typeof connectApple
  connectPlay: typeof connectPlay
  timeoutMs: number
}

export const realShipDoctorDeps: ShipDoctorDeps = {
  tool: spawnRunner,
  numbers: realNumberDeps,
  sleep: realSleep,
  connectApple,
  connectPlay,
  timeoutMs: STORE_CALL_TIMEOUT_MS,
}

const PLATFORMS: readonly StorePlatform[] = ['ios', 'android']

/** Whether Ship's checks apply: `.torq/store/` exists, or a `TORQ_STORE_*` variable is set. */
export function hasShipStore(root: string, env: Record<string, string | undefined>): boolean {
  return (
    existsSync(join(root, '.torq', 'store')) || PLATFORMS.some((platform) => (env[variableName(platform)] ?? '') !== '')
  )
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error))

async function within<T>(ms: number, call: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      call(),
      new Promise<never>((_, fail) => {
        timer = setTimeout(() => fail(new Error(`no answer from the store after ${ms / 1000} seconds`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** The warning lines for a project with a Ship credential store. Empty when everything checked is fine. */
export async function shipDoctorLines(
  ctx: Context,
  root: string,
  project: { framework: Framework; expo: boolean },
  deps: ShipDoctorDeps = realShipDoctorDeps,
): Promise<string[]> {
  const lines: string[] = []
  const warn = (text: string): void => void lines.push(`warning: ship: ${text}`)
  const register = (value: string): void => ctx.registerSecret?.(value)

  // 1. Credentials present, and none expiring within 30 days.
  const items: Record<StorePlatform, CredentialItem[]> = { ios: [], android: [] }
  for (const platform of PLATFORMS) {
    try {
      items[platform] = itemsOf(await readStore(root, platform, ctx.env, register))
    } catch (error) {
      warn(`the ${platform} credentials could not be read: ${reason(error)}`)
    }
  }
  const has = (platform: StorePlatform, kind: CredentialItem['kind']): boolean =>
    items[platform].some((item) => item.kind === kind)
  for (const platform of PLATFORMS) {
    if (!project.expo && !existsSync(join(root, platform))) continue
    if (
      items[platform].length === 0 &&
      !existsSync(storeDir(root, platform)) &&
      ctx.env[variableName(platform)] === undefined
    ) {
      warn(`no ${platform} credentials are stored (see \`torq credentials\`)`)
      continue
    }
    const needs =
      platform === 'ios'
        ? ([
            ['asc-key', 'App Store Connect key'],
            ['ios-distribution', 'distribution certificate'],
            ['ios-profile', 'provisioning profile'],
          ] as const)
        : ([
            ['play-key', 'Google Play key'],
            ['android-keystore', 'upload keystore'],
          ] as const)
    for (const [kind, label] of needs) if (!has(platform, kind)) warn(`no ${label} is stored for ${platform}`)
  }
  for (const text of expiryWarnings([...items.ios, ...items.android])) warn(text)

  // 2. Profiles cover every target. Only when the Xcode project exists: doctor never runs a prebuild.
  if (has('ios', 'ios-profile')) {
    let xcode: ReturnType<typeof findProject> | null = null
    try {
      xcode = findProject(root, project.framework, undefined)
    } catch {
      // No project yet; the check is skipped.
    }
    if (xcode !== null) {
      try {
        const targets = await within(deps.timeoutMs, () => readTargets(xcode, ctx.env, deps.tool))
        const stored = new Set(items.ios.filter((item) => item.kind === 'ios-profile').map((item) => item.bundleId))
        const missing = targets.filter((target) => !stored.has(target.bundleId))
        if (missing.length > 0)
          warn(
            `no provisioning profile is stored for ${missing.map((target) => `${target.bundleId} (target ${target.name})`).join(', ')}`,
          )
      } catch (error) {
        warn(`the targets could not be read, so the profiles were not checked: ${reason(error)}`)
      }
    }
  }

  // 3. The store app exists.
  const connection = { root, env: ctx.env, fetch: ctx.fetch, registerSecret: ctx.registerSecret }
  if (has('ios', 'asc-key')) {
    try {
      const identity = await iosIdentity(root, project.framework, deps.numbers)
      if (identity === null) {
        warn("the app's bundle id could not be found, so App Store Connect was not asked about it")
      } else {
        const apple = await deps.connectApple(connection, deps.sleep)
        if (apple !== null) {
          const found = await within(deps.timeoutMs, () => apple.client.appExists(identity.bundleId))
          if (found === null)
            warn(`App Store Connect has no app with bundle id ${identity.bundleId} that the stored key can see`)
        }
      }
    } catch (error) {
      warn(`App Store Connect could not be checked: ${reason(error)}`)
    }
  }

  // 4. The Play account can release.
  if (has('android', 'play-key')) {
    try {
      const packageName = await androidPackage(root, project.framework, deps.numbers)
      if (packageName === null) {
        warn("the app's Android package could not be found, so Google Play was not asked about it")
      } else {
        const play = await within(deps.timeoutMs, () => deps.connectPlay(connection, deps.sleep))
        if (play !== null) await within(deps.timeoutMs, () => play.client.canRelease(play.token, packageName))
      }
    } catch (error) {
      warn(`Google Play could not be checked: ${reason(error)}`)
    }
  }
  return lines
}
