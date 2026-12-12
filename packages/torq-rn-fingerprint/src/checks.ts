import { diffFingerprints, type FingerprintSource } from '@expo/fingerprint'
import type { Platform } from './hook'

/** One line of a fingerprint: what it hashes and its hash. Never file contents. */
export interface Source {
  type: string
  id: string
  hash: string
}

/** `rncoreAutolinkingConfig` for an app without `expo`, `expoAutolinkingConfig:<platform>` with it. */
export function autolinkingSourceId(expo: boolean, platform: Platform): string {
  return expo ? `expoAutolinkingConfig:${platform}` : 'rncoreAutolinkingConfig'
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
 * This fails unless the sources hold the `react-native` package and an autolinking result.
 */
export function assertAutolinked(sources: Raw[], expo: boolean, platform: Platform): void {
  const hasReactNative = sources.some((source) => source.reasons.includes('package:react-native'))
  const wanted = autolinkingSourceId(expo, platform)
  const hasAutolinking = sources.some((source) => source.type === 'contents' && source.id === wanted)
  if (hasReactNative && hasAutolinking) return
  const missing = [
    hasReactNative ? null : 'the react-native package',
    hasAutolinking ? null : `the autolinking result (${wanted})`,
  ]
    .filter(Boolean)
    .join(' or ')
  const command = expo
    ? `npx expo-modules-autolinking react-native-config --platform ${platform}`
    : 'npx react-native config'
  throw new Error(
    `the fingerprint has no ${missing}, so it would not see native packages. Install the project's dependencies, then run \`${command}\` to see why it fails`,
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
