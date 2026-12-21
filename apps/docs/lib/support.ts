import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// The facts the site states about what Torq supports and publishes, read from the repository at build time so the
// page cannot drift from the code. A fact has one source:
//   - React Native and Expo: `peerDependencies` in packages/react-native-torq/package.json.
//   - NitroUI: `NITRO_UI_SUPPORTED_RANGE` in packages/torq-cli/src/bundle/resolve.ts, the range `torq publish` enforces.
//   - Published packages: every packages/*/package.json without `"private": true`.
// A range this file cannot render as text throws, which fails the build, so nonsense never reaches the page.
// docs-facts.test.ts checks the hand-written text (READMEs, MDX) against the same facts.

/** The repository root. Next runs the build from apps/docs, and `bun test lib` runs from there too. */
function repoRoot(): string {
  return join(process.cwd(), '..', '..')
}

/** The versions a peer range allows: `0.x` frameworks by minor (`0.88`), the rest by major (`58`). */
export interface VersionRange {
  /** Version names in ascending order: `['0.88', '0.89']` or `['58', '59']`. */
  versions: string[]
}

const rangeSteps = 10

/**
 * Reads `>=A.B.0 <A.C.0` (a run of minors, for `0.x` versions) or `>=A.0.0 <B.0.0` (a run of majors). Throws on any
 * other shape, so a change to the range's form is seen at build time.
 */
export function parseSupportRange(range: string): VersionRange {
  const found = /^>=(\d+)\.(\d+)\.0 <(\d+)\.(\d+)\.0$/.exec(range.trim())
  if (found === null) throw new Error(`Cannot render the version range "${range}": expected ">=A.B.0 <C.D.0"`)
  const [lowMajor, lowMinor, highMajor, highMinor] = found.slice(1).map(Number) as [number, number, number, number]
  const versions: string[] = []
  if (lowMajor === 0 && highMajor === 0 && lowMinor < highMinor) {
    for (let minor = lowMinor; minor < highMinor; minor += 1) versions.push(`0.${minor}`)
  } else if (lowMajor > 0 && lowMinor === 0 && highMinor === 0 && lowMajor < highMajor) {
    for (let major = lowMajor; major < highMajor; major += 1) versions.push(String(major))
  }
  if (lowMajor === 0 && highMajor > 0) {
    throw new Error(
      `Cannot render the version range "${range}": it spans 0.x and a major; teach parseSupportRange this shape`,
    )
  }
  if (versions.length === 0 || versions.length > rangeSteps) {
    throw new Error(`Cannot render the version range "${range}": it has ${versions.length} versions`)
  }
  return { versions }
}

/** `a`, `a and b`, or `a, b and c`. */
export function joinList(items: string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`
}

export interface PublishedPackage {
  name: string
  version: string
  description: string
}

/** The packages with `"private": true` left out, `torq-cli` first and the rest by name. */
export function publishedPackagesFrom(manifests: Record<string, unknown>[]): PublishedPackage[] {
  return manifests
    .filter((manifest) => manifest.private !== true)
    .map((manifest) => {
      const { name, version, description } = manifest
      if (typeof name !== 'string' || typeof version !== 'string')
        throw new Error('A published package has no name or version')
      return { name, version, description: typeof description === 'string' ? description : '' }
    })
    .sort((a, b) => Number(b.name === 'torq-cli') - Number(a.name === 'torq-cli') || a.name.localeCompare(b.name))
}

/** The NitroUI range, read from the CLI source that enforces it. Throws when the constant is gone. */
export function parseNitroUiRange(source: string): string {
  const found = /export const NITRO_UI_SUPPORTED_RANGE = '([^']+)'/.exec(source)
  if (found === null) throw new Error("resolve.ts has no `export const NITRO_UI_SUPPORTED_RANGE = '...'`")
  return found[1] ?? ''
}

/**
 * Reads `>=0.A.0 <0.B.0`, or several such ranges joined by `||`, as their minors (`['0.3', '0.7']`). Throws for a part
 * that spans more than one minor, since the site says "0.A.x".
 */
export function nitroUiMinors(range: string): string[] {
  return range.split('||').map((part) => {
    const { versions } = parseSupportRange(part)
    if (versions.length !== 1)
      throw new Error(`NitroUI range "${part.trim()}" spans ${versions.length} minors; the site says "0.x.x"`)
    return versions[0] ?? ''
  })
}

export interface SupportFacts {
  /** `['0.88', '0.89']` */
  reactNative: string[]
  /** `['58', '59']` */
  expo: string[]
  /** `['0.3', '0.7']` */
  nitroUiMinors: string[]
  /** `>=0.3.0 <0.4.0 || >=0.7.0 <0.8.0` */
  nitroUiRange: string
  /** `React Native 0.88 and 0.89` */
  reactNativeText: string
  /** `Expo SDK 58 and 59` */
  expoText: string
  /** `NitroUI 0.3.x and 0.7.x` */
  nitroUiText: string
  packages: PublishedPackage[]
}

/** The facts from the peer ranges, the NitroUI range and the package manifests. Pure, so tests can feed it text. */
export function buildSupportFacts(input: {
  reactNativeRange: string
  expoRange: string
  nitroUiRange: string
  manifests: Record<string, unknown>[]
}): SupportFacts {
  const reactNative = parseSupportRange(input.reactNativeRange).versions
  const expo = parseSupportRange(input.expoRange).versions
  const nitroUi = nitroUiMinors(input.nitroUiRange)
  return {
    reactNative,
    expo,
    nitroUiMinors: nitroUi,
    nitroUiRange: input.nitroUiRange,
    reactNativeText: `React Native ${joinList(reactNative)}`,
    expoText: `Expo SDK ${joinList(expo)}`,
    nitroUiText: `NitroUI ${joinList(nitroUi.map((minor) => `${minor}.x`))}`,
    packages: publishedPackagesFrom(input.manifests),
  }
}

/** Every packages/*\/package.json, parsed. */
export function readManifests(root: string = repoRoot()): Record<string, unknown>[] {
  return readdirSync(join(root, 'packages'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const path = join(root, 'packages', entry.name, 'package.json')
      let source: string
      try {
        source = readFileSync(path, 'utf8')
      } catch (error) {
        // A folder without a package.json is not a package. Any other failure is a real problem.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw new Error(`Cannot read ${path}: ${String(error)}`)
      }
      try {
        return [JSON.parse(source) as Record<string, unknown>]
      } catch (error) {
        throw new Error(`Cannot parse ${path}: ${String(error)}`)
      }
    })
}

/** The support facts of this checkout. Throws, failing the build, when a source is missing or has an odd shape. */
export function loadSupportFacts(root: string = repoRoot()): SupportFacts {
  const rn = JSON.parse(readFileSync(join(root, 'packages', 'react-native-torq', 'package.json'), 'utf8')) as {
    peerDependencies?: Record<string, string>
  }
  const reactNativeRange = rn.peerDependencies?.['react-native']
  const expoRange = rn.peerDependencies?.expo
  if (reactNativeRange === undefined || expoRange === undefined) {
    throw new Error('packages/react-native-torq/package.json has no react-native or expo peer dependency')
  }
  const nitroUiRange = parseNitroUiRange(
    readFileSync(join(root, 'packages', 'torq-cli', 'src', 'bundle', 'resolve.ts'), 'utf8'),
  )
  return buildSupportFacts({ reactNativeRange, expoRange, nitroUiRange, manifests: readManifests(root) })
}
