import { isAbsolute, join, dirname } from 'node:path'
import { sha256Hex } from 'torq-protocol'
import type { AppJson } from '../config'
import { compileBytecode, findHermesc, type Compiled } from './hermes'
import { composeMap, MapError } from './maps'
import { appBundlerOptions, requireNoNitroOtaBuild } from './nitro-config'
import { resolveNitroUI, type NitroUI } from './resolve'
import { extractFrameworkId, scanRequirements, type Requirements } from './scan'
import { splitInChild, type SplitFont, type SplitFunction } from './split'

export interface BuildResult {
  frameworkId: string
  requires: Requirements
  bytecode: Uint8Array<ArrayBuffer>
  /** The fonts the app code names, with their bytes: what a NitroUI release ships as files. */
  fonts: SplitFont[]
  /** The composed source map, gzip bytes. Set only when `sourceMap` was asked for and a map could be made. */
  sourceMap?: Uint8Array<ArrayBuffer>
  /** Why there is no `sourceMap` although one was asked for. */
  mapError?: string
}

/** The steps that touch NitroUI and the compiler, injectable for tests. */
export interface BuildDeps {
  resolve: (appRoot: string) => Promise<NitroUI>
  split: SplitFunction
  /** With `sourceMap`, hermesc's own map comes back as `map`. The bytecode is the same either way. */
  compile: (nitro: NitroUI, code: string, options: { sourceMap: boolean }) => Promise<Compiled>
}

export const realBuildDeps: BuildDeps = {
  resolve: resolveNitroUI,
  split: splitInChild,
  compile: (nitro, code, options) => compileBytecode(findHermesc(nitro.hermesDir), code, options),
}

/** The directory the native build runs in: the app root for Android, the Xcode project's folder for iOS. */
export function buildCwd(root: string, app: AppJson, platform: 'ios' | 'android'): string {
  if (platform === 'android') return root
  const project = isAbsolute(app.iosProject) ? app.iosProject : join(root, app.iosProject)
  return dirname(project)
}

/**
 * Publish pipeline steps 4 to 8 for one platform. With `banner: false` step 7 (the
 * `globalThis.__torqUpdateId` line) is skipped; the byte-parity test uses that to compare with NitroUI.
 * With `sourceMap`, the result also has the composed source map, or `mapError` when one could not be made; the
 * bytecode is the same either way.
 * The split gets the app's bundler plugins and env file as NitroUI's own build does (`nitro-config.ts`), and an app
 * that uses NitroUI's `ota.enabled` is refused first.
 */
export async function buildBundle(
  input: {
    root: string
    app: AppJson
    platform: 'ios' | 'android'
    nitro: NitroUI
    releaseId: string
    sourceMap: boolean
    banner?: boolean
    /** The env file the store build used (`NITRO_ENV_FILE`), absolute. Read only by a NitroUI release that has one. */
    envFile?: string
  },
  deps: Pick<BuildDeps, 'split' | 'compile'>,
): Promise<BuildResult> {
  const { root, app, platform, nitro, releaseId, sourceMap, banner = true } = input
  requireNoNitroOtaBuild(app, nitro)
  const split = await deps.split({
    bundlerDir: nitro.bundlerDir,
    entry: join(root, app.entry),
    platform,
    reactCompiler: app.reactCompiler,
    cwd: buildCwd(root, app, platform),
    captureMaps: sourceMap,
    appRoot: root,
    appEntry: app.entry,
    ...appBundlerOptions({ root, app, nitro, envFile: input.envFile }),
  })
  const appCode = split.app
  const frameworkId = extractFrameworkId(appCode)
  const requires = scanRequirements(appCode)
  const bannerLine = `globalThis.__torqUpdateId="${releaseId}";\n`
  const withBanner = banner ? `${bannerLine}${appCode}` : appCode
  // hermesc's map is asked for only when there is an app map to compose it with.
  const wantMap = sourceMap && split.appMap !== undefined
  const { bytecode, map } = await deps.compile(nitro, withBanner, { sourceMap: wantMap })
  const result: BuildResult = { frameworkId, requires, bytecode, fonts: split.fonts }
  if (!sourceMap) return result
  if (split.appMap === undefined || map === undefined) {
    result.mapError = split.mapError ?? 'the split gave no map'
    return result
  }
  try {
    result.sourceMap = composeMap(split.appMap, map, {
      bannerLines: banner ? 1 : 0,
      releaseId,
      platform,
      bundleSha256: await sha256Hex(bytecode),
    })
  } catch (error) {
    result.mapError = error instanceof MapError ? error.reason : `the map could not be composed: ${String(error)}`
  }
  return result
}
