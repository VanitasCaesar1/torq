// Steps 1 to 6 of the React Native publish pipeline (react-native.md, section 8), for one platform.
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { hermesVersion, sha256Hex, type Platform } from 'torq-protocol'
import { fingerprint, type Source } from 'torq-rn-fingerprint'
import type { BundleSettings, TorqConfig } from '../../config'
import { CliError } from '../../errors'
import { lineCount, wholeLines } from '../build'
import { compileBytecode, findRnHermesc, hermescBytecodeVersion } from '../hermes'
import { composeMap, MapError, type IndexMap, type RawMap } from '../maps'
import { findPackageDir } from '../resolve'
import { resolveExpoEntry, rnBundleCommand, runRnBundle, type RnBundleCommand, type RnBundleResult } from './bundle'

/** The steps that touch the project, Metro and the compiler, injectable for tests. */
export interface RnBuildDeps {
  fingerprint: (input: {
    root: string
    platform: Platform
    salt?: string
  }) => Promise<{ frameworkId: string; engine: string; sources: Source[] }>
  findHermesc: (root: string, platform: Platform) => string
  bytecodeVersion: (hermesc: string) => Promise<number>
  /**
   * The entry file: `bundle.<platform>.entryFile`, `index.<platform>.js` or `index.js` for a bare app, Expo's own
   * resolution for an Expo app.
   */
  entry: (input: { root: string; platform: Platform; expo: boolean; settings?: BundleSettings }) => Promise<string>
  bundle: (command: RnBundleCommand) => Promise<RnBundleResult>
  compile: (
    hermesc: string,
    code: string,
    options: { sourceMap: boolean; flags?: readonly string[] },
  ) => Promise<{ bytecode: Uint8Array<ArrayBuffer>; map?: string }>
}

/**
 * A bare app's entry file, as React Native's own build picks it when nothing sets one. iOS (`react-native-xcode.sh`):
 * a non-empty `index.ios.js`, else `index.js`. Android (the Gradle plugin's `detectEntryFile`): an `index.android.js`
 * that exists, else `index.js`.
 */
export async function bareEntry(root: string, platform: Platform): Promise<string> {
  const specific = join(root, platform === 'ios' ? 'index.ios.js' : 'index.android.js')
  const info = await stat(specific).catch(() => null)
  const present = platform === 'ios' ? info !== null && info.size > 0 : info !== null
  return present ? specific : join(root, 'index.js')
}

export const realRnBuildDeps: RnBuildDeps = {
  fingerprint,
  findHermesc: findRnHermesc,
  bytecodeVersion: hermescBytecodeVersion,
  entry: async ({ root, platform, expo, settings }) => {
    if (settings?.entryFile !== undefined) {
      return isAbsolute(settings.entryFile) ? settings.entryFile : join(root, settings.entryFile)
    }
    return expo ? resolveExpoEntry(root, platform) : bareEntry(root, platform)
  },
  bundle: runRnBundle,
  compile: compileBytecode,
}

/**
 * React Native's own hermesc flags for a platform. iOS: `-emit-binary -max-diagnostic-width=80 -O`
 * (`react-native-xcode.sh`). Android: `-w -emit-binary -max-diagnostic-width=80` and the project's `hermesFlags`, by
 * default `-O -output-source-map` (`BundleHermesCTask.kt`, `ReactExtension.kt`). `bundle.<platform>.hermesFlags` replaces
 * the optional part. `publish` adds `-g0` to these; `register` compiles with them as they are.
 */
export function rnHermescFlags(platform: Platform, settings?: BundleSettings): string[] {
  const fixed =
    platform === 'ios'
      ? ['-emit-binary', '-max-diagnostic-width=80']
      : ['-w', '-emit-binary', '-max-diagnostic-width=80']
  const optional = settings?.hermesFlags ?? (platform === 'ios' ? ['-O'] : ['-O', '-output-source-map'])
  return [...fixed, ...optional]
}

/** The flags `publish` compiles with: React Native's, plus `-g0`. */
export function rnPublishFlags(platform: Platform, settings?: BundleSettings): string[] {
  const flags = rnHermescFlags(platform, settings)
  return flags.includes('-g0') ? flags : [...flags, '-g0']
}

/** The engine the installed `react-native-torq` names (`torq.fingerprintEngine`), or null when it is not installed. */
export async function installedEngine(root: string): Promise<string | null> {
  try {
    const dir = findPackageDir('react-native-torq', root)
    if (dir === null) return null
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as {
      torq?: { fingerprintEngine?: unknown }
    }
    return typeof pkg.torq?.fingerprintEngine === 'string' ? pkg.torq.fingerprintEngine : ''
  } catch {
    return ''
  }
}

/**
 * Why the app's `react-native-torq` and this CLI would compute different framework ids, or null when they agree (or the
 * package is not installed, which the bundle check reports).
 */
export function engineProblem(installed: string | null, engine: string): string | null {
  if (installed === null || installed === engine) return null
  return `the installed react-native-torq names the fingerprint engine ${installed === '' ? '(none)' : installed}, and this CLI computes ${engine}. A store build would report another framework id than this CLI publishes to. Install the react-native-torq that matches this torq-cli.`
}

/** What publish step 1 finds, before any bundling. */
export interface RnIdentity {
  frameworkId: string
  engine: string
  sources: Source[]
  /** What the engine check found: null when it passes. */
  engineProblem: string | null
  /** The engine the installed `react-native-torq` names; null when it is not installed. */
  installedEngine: string | null
  hermesc: string | null
  bytecodeVersion: number | null
  /** Why `hermesc` is null; only with `lenient`. */
  hermescProblem: string | null
}

/**
 * Section 8, step 1 without the console: the fingerprint, the engine check, hermesc and its bytecode version. `lenient`
 * (for `doctor`) records a problem instead of throwing, so everything else can still be printed.
 */
export async function rnIdentity(
  input: { root: string; config: TorqConfig | null; platform: Platform },
  deps: RnBuildDeps,
  options: { lenient?: boolean } = {},
): Promise<RnIdentity> {
  const { root, config, platform } = input
  let print: Awaited<ReturnType<RnBuildDeps['fingerprint']>>
  try {
    print = await deps.fingerprint({ root, platform, salt: config?.nativeSalt })
  } catch (error) {
    throw new CliError(`${platform}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const installed = await installedEngine(root)
  const mismatch = engineProblem(installed, print.engine)
  if (mismatch !== null && options.lenient !== true) throw new CliError(`${platform}: ${mismatch}`)
  let hermesc: string | null = null
  let bytecodeVersion: number | null = null
  let hermescProblem: string | null = null
  try {
    hermesc = deps.findHermesc(root, platform)
    bytecodeVersion = await deps.bytecodeVersion(hermesc)
  } catch (error) {
    if (options.lenient !== true) throw error
    hermescProblem = error instanceof Error ? error.message : String(error)
  }
  return {
    frameworkId: print.frameworkId,
    engine: print.engine,
    sources: print.sources,
    engineProblem: mismatch,
    installedEngine: installed,
    hermesc,
    bytecodeVersion,
    hermescProblem,
  }
}

export interface RnBuild {
  identity: RnIdentity
  frameworkId: string
  engine: string
  bytecode: Uint8Array<ArrayBuffer>
  bytecodeVersion: number
  /** SHA-256 of the bundle before the release id line and the prelude: equal for two builds of the same code. */
  codeSha256: string
  /** The composed source map, gzip bytes; set only when `sourceMap` was asked for and a map could be made. */
  sourceMap?: Uint8Array<ArrayBuffer>
  /** Why there is no `sourceMap` although one was asked for. */
  mapError?: string
  /** Where the bundle command wrote the assets (the asset collector's input). */
  assetsDir: string
  /** The bundle holds `__torqClient`. Always true unless `requireClient` is false. */
  hasClient: boolean
  /** The app's code renders `TorqProvider` (see `RENDERS_PROVIDER`). */
  rendersProvider: boolean
  /**
   * Calls to React Native's source transformer functions in the bundle: `set` calls replace the chain Torq's resolver
   * sits in, and every `add` call beyond Torq's own is another transformer that may answer first.
   */
  transformers: { set: number; add: number }
  /** The bundle can send error frames: it holds the text `js_error@`. Not part of the manifest. */
  reportsFrames: boolean
  /** The bundle holds the text `__torqAssets`, which an SDK that places update files sets. Not part of the manifest. */
  hasAssetsMarker: boolean
  /** The command that made the bundle, for `doctor`. */
  command: RnBundleCommand
  /** The folder holding `assetsDir`; the caller removes it when it is done with the assets. */
  tmp: string
}

/**
 * A JSX element whose type is `TorqProvider`, as Babel compiles the app's `<TorqProvider>`: `jsx(x.TorqProvider, …)`,
 * `jsxs`, `jsxDEV` or `createElement`, minified or not. Its module is a variable or, with Metro's inline requires in
 * a React Native Release bundle, `require(_dependencyMap[n])`. The package's own code defines and exports the
 * component but never creates one, so a bundle that only imports `react-native-torq` does not match.
 */
export const RENDERS_PROVIDER =
  /(?:\bjsxs?|\bjsxDEV|\bcreateElement)\)?\s*\(\s*(?:[\w$]+(?:\([^()]*\))?\.)?TorqProvider\s*[,)]/

export const NO_CLIENT =
  "The bundle has no __torqClient: import 'react-native-torq' in the app's entry file (torq doctor checks this)."

export const NO_PROVIDER =
  'The app never renders <TorqProvider>: wrap the root component in it. Without it a Release build never checks for updates, and an update it runs is never confirmed.'

/**
 * Bundles the app's JavaScript as its store build does, without hermesc, and says whether it sets `__torqClient` and
 * renders `TorqProvider`. `torq build` runs it before any native step, so a build that could never take an update
 * stops in a minute rather than after the native build.
 */
export async function checkRnJavaScript(
  input: { root: string; config: TorqConfig; platform: Platform; expo: boolean },
  deps: Pick<RnBuildDeps, 'entry' | 'bundle'>,
): Promise<{ hasClient: boolean; rendersProvider: boolean }> {
  const { root, platform, expo } = input
  const settings = input.config.bundle?.[platform]
  const tmp = await mkdtemp(join(tmpdir(), 'torq-rn-'))
  try {
    const entry = await deps.entry({ root, platform, expo, settings })
    const bundle = await deps.bundle(rnBundleCommand({ root, platform, expo, settings, tmp, entry, store: true }))
    return { hasClient: bundle.code.includes('__torqClient'), rendersProvider: RENDERS_PROVIDER.test(bundle.code) }
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

/** `sources` as paths relative to the app root, with `/` separators. Names that are not paths stay as they are. */
function relativeSources(map: RawMap, root: string): RawMap {
  return {
    ...map,
    sources: map.sources.map((source) => {
      if (!isAbsolute(source)) return source
      const rel = relative(root, source)
      return rel.startsWith('..') ? source : rel.split(sep).join('/')
    }),
  }
}

/**
 * Metro's map as the index map `composeMap` takes. Metro writes an index map with one section per module; an older or
 * flat map becomes one section at line 0. Source text is dropped and sources are made relative to the app root.
 */
function metroIndexMap(metro: string, root: string): IndexMap {
  const parsed = JSON.parse(metro) as Partial<IndexMap> & Partial<RawMap>
  const bare = (map: RawMap): RawMap => {
    const { version, sources, names, mappings } = relativeSources(map, root)
    return { version, sources, names: names ?? [], mappings }
  }
  if (parsed.version === 3 && Array.isArray(parsed.sections)) {
    const sections = parsed.sections.filter(
      (section) =>
        typeof section?.map?.mappings === 'string' && Array.isArray(section.map.sources) && section.offset != null,
    )
    if (sections.length !== parsed.sections.length) throw new MapError("Metro's source map has a section with no map")
    return { version: 3, sections: sections.map((section) => ({ offset: section.offset, map: bare(section.map) })) }
  }
  if (parsed.version !== 3 || typeof parsed.mappings !== 'string' || !Array.isArray(parsed.sources)) {
    throw new MapError("Metro's source map is not a version 3 map")
  }
  return { version: 3, sections: [{ offset: { line: 0, column: 0 }, map: bare(parsed as RawMap) }] }
}

/**
 * Publish pipeline steps 1 to 6 for one platform (react-native.md, section 8): the fingerprint, the bundle with the
 * command the store build runs, the `__torqClient` refusal, the banner and hermesc with React Native's flags plus `-g0`,
 * the bytecode version check, and the source map. `identity` reuses a step 1 already done. `prelude` is code to run after
 * the banner and before the app's; it must be complete statements.
 */
export async function buildRnBundle(
  input: {
    root: string
    config: TorqConfig
    platform: Platform
    expo: boolean
    releaseId: string
    sourceMap: boolean
    identity?: RnIdentity
    prelude?: string
    /** False lets `doctor` go on without `__torqClient` and report it. */
    requireClient?: boolean
    /**
     * Builds what a store build embeds, for `register`'s parity check: no release banner, and React Native's own
     * hermesc flags without `-g0`. It makes no source map and ignores `prelude`.
     */
    store?: boolean
  },
  deps: RnBuildDeps,
): Promise<RnBuild> {
  const { root, config, platform, expo, releaseId, sourceMap } = input
  const identity = input.identity ?? (await rnIdentity({ root, config, platform }, deps))
  if (identity.hermesc === null || identity.bytecodeVersion === null) {
    throw new CliError(identity.hermescProblem ?? `${platform}: no hermesc`)
  }
  const settings = config.bundle?.[platform]
  const tmp = await mkdtemp(join(tmpdir(), 'torq-rn-'))
  try {
    const entry = await deps.entry({ root, platform, expo, settings })
    const command = rnBundleCommand({ root, platform, expo, settings, tmp, entry, store: input.store })
    const bundle = await deps.bundle(command)
    const hasClient = bundle.code.includes('__torqClient')
    if (!hasClient && input.requireClient !== false) throw new CliError(NO_CLIENT)
    const header = input.store === true ? '' : `globalThis.__torqUpdateId="${releaseId}";\n${wholeLines(input.prelude)}`
    const { bytecode, map } = await deps.compile(identity.hermesc, `${header}${bundle.code}`, {
      sourceMap: sourceMap && input.store !== true,
      flags: input.store === true ? rnHermescFlags(platform, settings) : rnPublishFlags(platform, settings),
    })
    const produced = hermesVersion(bytecode.subarray(0, 12))
    if (produced !== identity.bytecodeVersion) {
      throw new CliError(
        `${platform}: hermesc wrote bytecode version ${produced ?? 'none (no Hermes header)'}, but ${identity.hermesc} -version says ${identity.bytecodeVersion}`,
      )
    }
    const result: RnBuild = {
      identity,
      frameworkId: identity.frameworkId,
      engine: identity.engine,
      bytecode,
      bytecodeVersion: produced,
      codeSha256: await sha256Hex(bundle.code),
      assetsDir: bundle.assetsDir,
      hasClient,
      rendersProvider: RENDERS_PROVIDER.test(bundle.code),
      transformers: {
        set: (bundle.code.match(/\.setCustomSourceTransformer\(/g) ?? []).length,
        add: (bundle.code.match(/\.addCustomSourceTransformer\(/g) ?? []).length,
      },
      reportsFrames: bundle.code.includes('js_error@'),
      hasAssetsMarker: bundle.code.includes('__torqAssets'),
      command,
      tmp,
    }
    if (!sourceMap || input.store === true) return result
    if (map === undefined) {
      result.mapError = 'hermesc gave no map'
      return result
    }
    try {
      result.sourceMap = composeMap(metroIndexMap(bundle.map, root), map, {
        bannerLines: lineCount(header),
        releaseId,
        platform,
        bundleSha256: await sha256Hex(bytecode),
      })
    } catch (error) {
      result.mapError = error instanceof MapError ? error.reason : `the map could not be composed: ${String(error)}`
    }
    return result
  } catch (error) {
    await rm(tmp, { recursive: true, force: true })
    throw error
  }
}
