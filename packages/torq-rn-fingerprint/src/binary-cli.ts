import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fingerprint, type FingerprintResult, type Platform } from './index'

/** Set by `build.ts` to `react-native-torq@<version>`. An unbundled run has no version to name. */
declare const __TORQ_WRITER__: string | undefined
const WRITER = typeof __TORQ_WRITER__ === 'string' ? __TORQ_WRITER__ : 'react-native-torq@0.0.0'

const USAGE = 'usage: node torq-binary.mjs --platform ios|android --root <app root> --out <folder>'

/** The refusal of a run: it ends with exit code 1 and one line on stderr. */
class Refusal extends Error {}

export interface BinaryResource {
  v: 1
  framework: 'react-native'
  platform: Platform
  frameworkId: string
  engine: string
  sources: FingerprintResult['sources']
  writer: string
}

/** `nativeSalt` of the app's `torq.json`, when it has one. */
function readSalt(root: string): string | undefined {
  const file = join(root, 'torq.json')
  if (!existsSync(file)) return undefined
  let config: unknown
  try {
    config = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    throw new Refusal(`${file} is not valid JSON`)
  }
  const salt = (config as { nativeSalt?: unknown } | null)?.nativeSalt
  if (salt === undefined) return undefined
  if (typeof salt !== 'string') throw new Refusal('torq.json: nativeSalt must be a string')
  return salt
}

/** The identity resource of section 2 for the project at `root`. */
export async function buildBinaryResource(input: {
  root: string
  platform: Platform
  writer?: string
}): Promise<BinaryResource> {
  const { root, platform } = input
  const result = await fingerprint({ root, platform, salt: readSalt(root) })
  return {
    v: 1,
    framework: 'react-native',
    platform,
    frameworkId: result.frameworkId,
    engine: result.engine,
    sources: result.sources,
    writer: input.writer ?? WRITER,
  }
}

export interface Io {
  stderr: (line: string) => void
}

/** Runs the program: 0 when the file is written, 1 for a refusal, 2 for a missing or unknown option. */
export async function main(argv: string[], io: Io = { stderr: (line) => console.error(line) }): Promise<number> {
  let values: { platform?: string; root?: string; out?: string }
  try {
    values = parseArgs({
      args: argv,
      options: { platform: { type: 'string' }, root: { type: 'string' }, out: { type: 'string' } },
      allowPositionals: false,
    }).values
  } catch (error) {
    io.stderr(`react-native-torq: ${error instanceof Error ? error.message : String(error)}`)
    io.stderr(USAGE)
    return 2
  }
  const { platform, root, out } = values
  if (platform !== 'ios' && platform !== 'android') {
    io.stderr(
      `react-native-torq: ${platform === undefined ? 'missing --platform' : '--platform must be ios or android'}`,
    )
    io.stderr(USAGE)
    return 2
  }
  if (!root || !out) {
    io.stderr(`react-native-torq: missing ${root ? '--out' : '--root'}`)
    io.stderr(USAGE)
    return 2
  }
  try {
    const appRoot = resolve(root)
    if (!existsSync(join(appRoot, 'package.json'))) throw new Refusal(`no package.json in ${appRoot}`)
    const resource = await buildBinaryResource({ root: appRoot, platform })
    mkdirSync(resolve(out), { recursive: true })
    writeFileSync(join(resolve(out), 'torq-binary.json'), `${JSON.stringify(resource, null, 2)}\n`)
    return 0
  } catch (error) {
    io.stderr(
      `react-native-torq: ${(error instanceof Error ? error.message : String(error)).replace(/\s*\n\s*/g, ' ')}`,
    )
    return 1
  }
}
