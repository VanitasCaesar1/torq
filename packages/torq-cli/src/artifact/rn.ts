// The React Native side of reading a store build (react-native.md, sections 2 and 8): the identity resource
// `torq-binary.json` and the embedded Hermes bundle. Pure reading: no network, no build.

import { hermesVersion } from 'torq-protocol'
import type { Source } from 'torq-rn-fingerprint'
import { CliError } from '../errors'

/** The files of a build as `readRnIdentity` sees them, with names relative to the app's own root. */
export interface RnEntries {
  platform: 'ios' | 'android'
  /** Every file name: `main.jsbundle` and `Frameworks/ReactNativeTorq.framework/...` on iOS, `assets/...` on Android. */
  names: string[]
  read(name: string): Promise<Uint8Array | null>
}

/** What a React Native build says about itself. */
export interface RnIdentity {
  frameworkId: string
  engine: string
  sources: Source[]
  /** The embedded bundle: Hermes bytecode. */
  bundle: Uint8Array
  /** Where the bundle was found, for messages. */
  bundlePath: string
  bytecodeVersion: number
}

// The two places the device looks, in its order: the app's root, then the CocoaPods framework. A copy in an App Clip,
// an extension or a Watch app is not read.
const IOS_RESOURCES = [
  'ReactNativeTorq.bundle/torq-binary.json',
  'Frameworks/ReactNativeTorq.framework/ReactNativeTorq.bundle/torq-binary.json',
]
const ANDROID_RESOURCE = 'assets/torq-binary.json'
const IOS_BUNDLE = 'main.jsbundle'
const ANDROID_BUNDLE = 'assets/index.android.bundle'
const HEX64 = /^[0-9a-f]{64}$/
const ENGINE = /^expo-fingerprint@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\+torq\d+$/

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Parses the resource strictly: any deviation from the shape of section 2 is a refusal that names the field. */
export function parseRnResource(
  bytes: Uint8Array,
  platform: 'ios' | 'android',
  where: string,
): { frameworkId: string; engine: string; sources: Source[] } {
  const bad = (what: string) =>
    new CliError(
      `${where} is not a valid Torq identity resource (${what}); build the Release again with the react-native-torq that matches this CLI`,
    )
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw bad('it is not JSON')
  }
  if (!isObject(value)) throw bad('it is not an object')
  if (value['v'] !== 1) throw bad('v is not 1')
  if (value['framework'] !== 'react-native') throw bad('framework is not "react-native"')
  if (value['platform'] !== platform) {
    throw new CliError(
      `${where} is for ${String(value['platform'])}, but this build is for ${platform}; register the build that holds it`,
    )
  }
  const frameworkId = value['frameworkId']
  if (typeof frameworkId !== 'string' || !HEX64.test(frameworkId)) throw bad('frameworkId is not 64 hex characters')
  const engine = value['engine']
  if (typeof engine !== 'string' || !ENGINE.test(engine)) throw bad('engine is not expo-fingerprint@<version>+torq<n>')
  const list = value['sources']
  if (!Array.isArray(list)) throw bad('sources is not a list')
  const sources: Source[] = []
  for (const item of list) {
    if (
      !isObject(item) ||
      typeof item['type'] !== 'string' ||
      typeof item['id'] !== 'string' ||
      typeof item['hash'] !== 'string' ||
      item['hash'] === ''
    ) {
      throw bad('a source is not {type, id, hash}')
    }
    sources.push({ type: item['type'], id: item['id'], hash: item['hash'] })
  }
  return { frameworkId, engine, sources }
}

/**
 * The identity of a React Native build, or null when the build holds no `torq-binary.json` (a NitroUI build). iOS needs
 * exactly one `ReactNativeTorq.bundle/torq-binary.json` where the device looks: the app's root or its
 * `ReactNativeTorq.framework`; App Clips and extensions are ignored. The embedded
 * bundle must be Hermes bytecode.
 */
export async function readRnIdentity(entries: RnEntries): Promise<RnIdentity | null> {
  const { platform } = entries
  const candidates = platform === 'ios' ? IOS_RESOURCES : [ANDROID_RESOURCE]
  const found = candidates.filter((name) => entries.names.includes(name))
  if (found.length === 0) return null
  if (found.length > 1) {
    throw new CliError(
      `this build holds ${found.length} torq-binary.json files (${found.join(', ')}), and Torq reads a build with exactly one`,
    )
  }
  const resourcePath = found[0] as string
  const resource = await entries.read(resourcePath)
  if (resource === null) throw new CliError(`${resourcePath} could not be read`)
  const identity = parseRnResource(resource, platform, resourcePath)
  const bundlePath = platform === 'ios' ? IOS_BUNDLE : ANDROID_BUNDLE
  const bundle = await entries.read(bundlePath)
  if (bundle === null) {
    throw new CliError(`this build has no embedded bundle (${bundlePath}); register a Release build`)
  }
  const bytecodeVersion = hermesVersion(bundle)
  if (bytecodeVersion === null) {
    throw new CliError(
      `this build embeds ${bundlePath} as text, not Hermes bytecode: a Debug build, or a build without Hermes; register a Release build with Hermes`,
    )
  }
  return { ...identity, bundle, bundlePath, bytecodeVersion }
}
