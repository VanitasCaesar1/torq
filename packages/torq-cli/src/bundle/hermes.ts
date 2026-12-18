import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Platform } from 'torq-protocol'
import { CliError } from '../errors'
import { findPackageDir } from './resolve'
import { childEnv } from '../ship/env'

/** NitroUI's own flags (packages/bundler/src/release.ts). */
export const HERMESC_FLAGS = ['-O', '-g0', '-Xes6-block-scoping', '-Xasync-generators', '-emit-binary'] as const

/** `hermescPath` from nitro-hermes: `<nitro-hermes-<platform>-<arch>>/bin/hermesc`. */
export function findHermesc(hermesDir: string): string {
  const host = `${process.platform}-${process.arch}`
  const dir = findPackageDir(`nitro-hermes-${host}`, hermesDir)
  if (!dir) {
    throw new CliError(`nitro-hermes has no compiler for ${host}. Torq publishes from macOS arm64 or Linux x64`)
  }
  return join(dir, 'bin', 'hermesc')
}

/**
 * R14's order for a React Native app: on iOS the Pods' `hermesc` when CocoaPods installed one, else the `hermesc` of the
 * `hermes-compiler` package, found from `react-native`'s folder. That is React Native's own rule (`PathUtils.kt` and
 * `react-native-xcode.sh`): `osx-bin` on macOS, `linux64-bin` on Linux x64.
 */
export function findRnHermesc(root: string, platform: Platform): string {
  if (platform === 'ios') {
    const pods = join(root, 'ios/Pods/hermes-engine/destroot/bin/hermesc')
    if (existsSync(pods)) return pods
  }
  const bin =
    process.platform === 'darwin'
      ? 'osx-bin'
      : process.platform === 'linux' && process.arch === 'x64'
        ? 'linux64-bin'
        : null
  const reactNative = findPackageDir('react-native', root)
  const dir = reactNative === null ? null : findPackageDir('hermes-compiler', reactNative)
  const found = bin !== null && dir !== null ? join(dir, 'hermesc', bin, 'hermesc') : null
  if (found !== null && existsSync(found)) return found
  throw new CliError(
    `hermes-compiler has no hermesc for ${process.platform}-${process.arch}. Torq publishes React Native apps from macOS or Linux x64.`,
  )
}

/** The Hermes bytecode version `hermesc` writes: `HBC bytecode version: N` in the output of `hermesc -version`. */
export async function hermescBytecodeVersion(hermesc: string): Promise<number> {
  const child = Bun.spawn([hermesc, '-version'], { env: childEnv(process.env), stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const text = `${stdout}\n${stderr}`
  const match = /HBC bytecode version:\s*(\d+)/.exec(text)
  if (exit !== 0 || match === null) {
    throw new CliError(`cannot read the bytecode version from \`${hermesc} -version\` (exit ${exit}):\n${text.trim()}`)
  }
  return Number(match[1])
}

/** What `compileBytecode` returns: the bytecode, and hermesc's own source map when one was asked for. */
export interface Compiled {
  bytecode: Uint8Array<ArrayBuffer>
  /** The text of `main.hbc.map`. */
  map?: string
}

/**
 * Compiles app code to Hermes bytecode with `hermesc`. `flags` default to NitroUI's. With `sourceMap`, hermesc also
 * writes `main.hbc.map`: `-output-source-map` is added once when the flags lack it, and it leaves the bytecode itself
 * unchanged.
 */
export async function compileBytecode(
  hermescPath: string,
  code: string,
  options: { sourceMap: boolean; flags?: readonly string[] },
): Promise<Compiled> {
  const dir = await mkdtemp(join(tmpdir(), 'torq-hermesc-'))
  try {
    await writeFile(join(dir, 'main.js'), code)
    const base = options.flags ?? HERMESC_FLAGS
    const flags = options.sourceMap && !base.includes('-output-source-map') ? [...base, '-output-source-map'] : base
    const child = Bun.spawn([hermescPath, ...flags, '-out', 'main.hbc', 'main.js'], {
      cwd: dir,
      env: childEnv(process.env),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (exit !== 0) throw new CliError(`hermesc failed (exit ${exit}):\n${(stderr || stdout).trim()}`)
    const bytecode = new Uint8Array(await readFile(join(dir, 'main.hbc')))
    return options.sourceMap ? { bytecode, map: await readFile(join(dir, 'main.hbc.map'), 'utf8') } : { bytecode }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
