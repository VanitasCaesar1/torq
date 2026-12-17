import { diffFingerprints, type FingerprintSource } from '@expo/fingerprint'
import type { Platform } from './hook'

/** One line of a fingerprint: what it hashes and its hash. Never file contents. */
export interface Source {
  type: string
  id: string
  hash: string
}

/**
 * The autolinking results the sources must hold, each as the ids that satisfy it. `expoModules` is whether the library
 * runs `expo-modules-autolinking resolve`, which it does when `expo-modules-autolinking` resolves from the project root
 * (the app's own `node_modules` or a workspace root's), and then it needs `expoAutolinkingConfig:<platform>`: the
 * library drops it without an error when that command fails. An Expo app also needs React Native's
 * autolinking from `expo-modules-autolinking react-native-config`, a command apart from that one, as
 * `rncoreAutolinkingConfig:<platform>`. A project's fingerprint.config.js can set `useRNCoreAutolinkingFromExpo: false`,
 * and the library then runs the React Native CLI and writes `rncoreAutolinkingConfig`, which counts too. An app that
 * is not an Expo app (it does not list `expo`, and for the platform either Expo's autolinking does not resolve or its native
 * folder exists without Expo's Podfile or settings.gradle hooks) has that option set to false, so it needs `rncoreAutolinkingConfig`.
 */
export function autolinkingSourceIds(expo: boolean, expoModules: boolean, platform: Platform): string[][] {
  return [
    ...(expoModules ? [[`expoAutolinkingConfig:${platform}`]] : []),
    expo ? [`rncoreAutolinkingConfig:${platform}`, 'rncoreAutolinkingConfig'] : ['rncoreAutolinkingConfig'],
  ]
}

type Raw = FingerprintSource

function idOf(source: Raw): string {
  return 'id' in source && typeof source.id === 'string' ? source.id : (source as { filePath: string }).filePath
}

/** The sources as Torq stores them: type, id and hash. A source the library excluded has no hash and is left out. */
export function toSources(sources: Raw[]): Source[] {
  const result: Source[] = []
  for (const source of sources) {
    if (source.hash === null) continue
    result.push({ type: source.type, id: idOf(source), hash: source.hash })
  }
  return result
}

/**
 * `@expo/fingerprint` goes on without autolinking when `npx react-native config` fails (4 sources become 2, no error).
 * This fails unless the sources hold the `react-native` package and the autolinking results (see
 * `autolinkingSourceIds`).
 */
export function assertAutolinked(sources: Raw[], expo: boolean, expoModules: boolean, platform: Platform): void {
  const hasReactNative = sources.some((source) => source.reasons.includes('package:react-native'))
  const absent = autolinkingSourceIds(expo, expoModules, platform)
    .filter((wanted) => !sources.some((source) => source.type === 'contents' && wanted.includes(source.id)))
    .map((wanted) => wanted[0] as string)
  if (hasReactNative && absent.length === 0) return
  const missing = [
    hasReactNative ? null : 'the react-native package',
    absent.length === 0 ? null : `the autolinking ${absent.length === 1 ? 'result' : 'results'} (${absent.join(', ')})`,
  ]
    .filter(Boolean)
    .join(' or ')
  const rnConfig = expo
    ? `npx expo-modules-autolinking react-native-config --platform ${platform}`
    : 'npx react-native config'
  const commands = (absent.length === 0 ? ['rncoreAutolinkingConfig'] : absent).map((id) => {
    if (id.startsWith('expoAutolinkingConfig:'))
      return `\`npx expo-modules-autolinking resolve -p ${platform === 'ios' ? 'apple' : platform}\``
    // The library runs the React Native CLI instead when a fingerprint.config.js turns off Expo's React Native autolinking.
    return expo
      ? `\`${rnConfig}\` (or \`npx react-native config\` when fingerprint.config.js turns useRNCoreAutolinkingFromExpo off)`
      : `\`${rnConfig}\``
  })
  throw new Error(
    `the fingerprint has no ${missing}, so it would not see native packages. Install the project's dependencies, then run ${commands.join(' and ')} to see why it fails`,
  )
}

export type SourceDiff =
  { op: 'added'; source: Source } | { op: 'removed'; source: Source } | { op: 'changed'; before: Source; after: Source }

/** A stored source in the shape `diffFingerprints` sorts by. A package is keyed by name, so a new version reads as changed. */
function asRaw(source: Source): Raw {
  if (source.type === 'contents')
    return { type: 'contents', id: source.id, contents: '', reasons: [], hash: source.hash } as Raw
  if (source.type === 'package') {
    const name = /node_modules\/((?:@[^/]+\/)?[^/]+)\/package\.json$/.exec(source.id)?.[1] ?? source.id
    return { type: 'package', name, version: '', filePath: source.id, reasons: [], hash: source.hash } as Raw
  }
  return { type: source.type, filePath: source.id, reasons: [], hash: source.hash } as Raw
}

/** What differs between two source lists: a wrapper around `@expo/fingerprint`'s `diffFingerprints`. */
export function diffSources(a: Source[], b: Source[]): SourceDiff[] {
  const diff = diffFingerprints({ hash: '', sources: a.map(asRaw) }, { hash: '', sources: b.map(asRaw) })
  return diff.map((item): SourceDiff => {
    if (item.op === 'added') return { op: 'added', source: toSources([item.addedSource])[0] as Source }
    if (item.op === 'removed') return { op: 'removed', source: toSources([item.removedSource])[0] as Source }
    return {
      op: 'changed',
      before: toSources([item.beforeSource])[0] as Source,
      after: toSources([item.afterSource])[0] as Source,
    }
  })
}
