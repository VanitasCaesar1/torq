import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CliError } from '../errors'
import type { IndexMap } from './maps'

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
}

/** What the split gives back. */
export interface SplitResult {
  app: string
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
    }
    const child = Bun.spawn([process.execPath, splitChildPath(), JSON.stringify(input)], {
      cwd: request.cwd,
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
    if (!request.captureMaps) return { app }
    // The child writes an index map, or `{ mapError }` when it could not make one.
    const answer = JSON.parse(await readFile(join(work, 'app.map.json'), 'utf8')) as IndexMap | { mapError: string }
    return 'mapError' in answer ? { app, mapError: answer.mapError } : { app, appMap: answer }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
