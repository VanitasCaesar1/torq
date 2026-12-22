import { isAbsolute, join, dirname } from 'node:path'
import { sha256Hex } from 'torq-protocol'
import type { AppJson } from '../config'
import { compileBytecode, findHermesc, type Compiled } from './hermes'
import { composeMap, MapError } from './maps'
import { resolveNitroUI, type NitroUI } from './resolve'
import { extractFrameworkId, scanRequirements, type Requirements } from './scan'
import { splitInChild, type SplitFont, type SplitFunction } from './split'

export interface BuildResult {
  frameworkId: string
  requires: Requirements
  bytecode: Uint8Array<ArrayBuffer>
  /** SHA-256 of the app's code before the release id line and the prelude: equal for two builds of the same code. */
  codeSha256: string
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

/** `code` ending in a newline, so the app's code starts on a line of its own and the source map only moves down. */
export function wholeLines(code = ''): string {
  return code === '' || code.endsWith('\n') ? code : `${code}\n`
}

/** The lines `composeMap` moves the app's map down by: the newlines of what is compiled before the app's code. */
export function lineCount(header: string): number {
  return header.split('\n').length - 1
}

/**
 * Publish pipeline steps 4 to 8 for one platform. With `banner: false` step 7 (the
 * `globalThis.__torqUpdateId` line) is skipped; the byte-parity test uses that to compare with NitroUI.
 * `prelude` is code to run before the app's, after that line when there is one. It must be complete statements.
 * With `sourceMap`, the result also has the composed source map, or `mapError` when one could not be made; the
 * bytecode is the same either way.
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
    prelude?: string
  },
  deps: Pick<BuildDeps, 'split' | 'compile'>,
): Promise<BuildResult> {
  const { root, app, platform, nitro, releaseId, sourceMap, banner = true } = input
  const split = await deps.split({
    bundlerDir: nitro.bundlerDir,
    entry: join(root, app.entry),
    platform,
    reactCompiler: app.reactCompiler,
    cwd: buildCwd(root, app, platform),
    captureMaps: sourceMap,
    appRoot: root,
    appEntry: app.entry,
  })
  const appCode = split.app
  const frameworkId = extractFrameworkId(appCode)
  const requires = scanRequirements(appCode)
  const bannerLine = banner ? `globalThis.__torqUpdateId="${releaseId}";\n` : ''
  const header = `${bannerLine}${wholeLines(input.prelude)}`
  // hermesc's map is asked for only when there is an app map to compose it with.
  const wantMap = sourceMap && split.appMap !== undefined
  const { bytecode, map } = await deps.compile(nitro, `${header}${appCode}`, { sourceMap: wantMap })
  const codeSha256 = await sha256Hex(appCode)
  const result: BuildResult = { frameworkId, requires, bytecode, codeSha256, fonts: split.fonts }
  if (!sourceMap) return result
  if (split.appMap === undefined || map === undefined) {
    result.mapError = split.mapError ?? 'the split gave no map'
    return result
  }
  try {
    result.sourceMap = composeMap(split.appMap, map, {
      bannerLines: lineCount(header),
      releaseId,
      platform,
      bundleSha256: await sha256Hex(bytecode),
    })
  } catch (error) {
    result.mapError = error instanceof MapError ? error.reason : `the map could not be composed: ${String(error)}`
  }
  return result
}
