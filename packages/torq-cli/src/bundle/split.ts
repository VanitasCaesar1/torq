import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CliError } from '../errors'
import type { IndexMap } from './maps'
import type { AppPlugins } from './nitro-config'
import { scanRequirements } from './scan'
import { childEnv } from '../ship/env'

export interface SplitRequest {
  bundlerDir: string
  /** Absolute path of the app entry. */
  entry: string
  platform: 'ios' | 'android'
  reactCompiler: boolean
  /** Working directory the native build uses. */
  cwd: string
  /** Also get the app chunk's source map out of the split (error-reports.md, E1). */
  captureMaps: boolean
  /** The app root, absolute. */
  appRoot: string
  /** `app.json`'s `entry`, relative to the app root. */
  appEntry: string
  /** The app's bundler plugins, for a NitroUI release whose bundler reads them. Left out for 0.3.x. */
  appPlugins?: AppPlugins
  /** The env file the store build used, for a NitroUI release whose bundler reads one. Left out for 0.3.x. */
  envFile?: string
}

/** A font the app code imports, as the split wrote it. */
export interface SplitFont {
  /** `nitro_font_<sha256>`: the name the app code holds. */
  name: string
  /** The file's extension, such as `otf` or `ttf`. */
  format: string
  bytes: Uint8Array<ArrayBuffer>
}

/** What the split gives back. */
export interface SplitResult {
  app: string
  /** The fonts the app code names, read from the split's work folder. */
  fonts: SplitFont[]
  /** The app string's index map; set only when capture was asked for and worked. */
  appMap?: IndexMap
  /** Why there is no `appMap` although capture was asked for. */
  mapError?: string
}

/** Produces the app half of NitroUI's static-framework split (the `app` string), and with capture its source map. */
export type SplitFunction = (request: SplitRequest) => Promise<SplitResult>

/** `split-child.js` next to the bundled CLI, or `split-child.ts` when run from source. */
export function splitChildPath(): string {
  for (const relative of ['./split-child.js', './split-child.ts', './bundle/split-child.ts']) {
    const path = fileURLToPath(new URL(relative, import.meta.url))
    if (existsSync(path)) return path
  }
  throw new CliError('split-child script not found; build torq-cli again')
}

/** The files of `dir`, or none when it is not there. */
async function listDir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir)
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return []
    throw error
  }
}

/**
 * The fonts the split wrote into `assetsDir` that the app code names. iOS writes `<name>.dataset/font.<format>` into an
 * asset catalog; Android writes `font/<name>.<format>`. A name with no file is left out.
 */
export async function readSplitFonts(
  assetsDir: string,
  platform: 'ios' | 'android',
  names: string[],
): Promise<SplitFont[]> {
  const fonts: SplitFont[] = []
  for (const name of names) {
    const [dir, prefix] =
      platform === 'ios' ? [join(assetsDir, `${name}.dataset`), 'font.'] : [join(assetsDir, 'font'), `${name}.`]
    const file = (await listDir(dir)).sort().find((entry) => entry.startsWith(prefix) && entry.length > prefix.length)
    if (file === undefined) continue
    const bytes = new Uint8Array(await readFile(join(dir, file)))
    fonts.push({ name, format: file.slice(prefix.length), bytes })
  }
  return fonts
}

/** Runs the split in a child `bun` process whose working directory is `request.cwd` (step 4). */
export const splitInChild: SplitFunction = async (request) => {
  const work = await mkdtemp(join(tmpdir(), 'torq-split-'))
  try {
    const assetsDir = join(work, 'assets')
    const outFile = join(work, 'app.js')
    const input = {
      bundlerDir: request.bundlerDir,
      entry: request.entry,
      platform: request.platform,
      reactCompiler: request.reactCompiler,
      assetsDir,
      outFile,
      captureMaps: request.captureMaps,
      appRoot: request.appRoot,
      appEntry: request.appEntry,
      appPlugins: request.appPlugins,
      envFile: request.envFile,
    }
    const child = Bun.spawn([process.execPath, splitChildPath(), JSON.stringify(input)], {
      cwd: request.cwd,
      env: childEnv(process.env),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (exit !== 0)
      throw new CliError(`NitroUI split failed for ${request.platform} (exit ${exit}):\n${(stderr || stdout).trim()}`)
    const app = await readFile(outFile, 'utf8')
    // The fonts are read here: the work folder is deleted below.
    const fonts = await readSplitFonts(assetsDir, request.platform, scanRequirements(app).fonts)
    if (!request.captureMaps) return { app, fonts }
    // The child writes an index map, or `{ mapError }` when it could not make one.
    const answer = JSON.parse(await readFile(join(work, 'app.map.json'), 'utf8')) as IndexMap | { mapError: string }
    return 'mapError' in answer ? { app, fonts, mapError: answer.mapError } : { app, fonts, appMap: answer }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
