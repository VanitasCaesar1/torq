// `torq symbolicate` (error-reports.md, "torq symbolicate"): bytecode offsets, or a stack, to source positions. The
// lookup is `torq-protocol/symbolicate`; nothing but the map download leaves the machine.
import { readFile } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'
import { resolve } from 'node:path'
import type { Platform } from 'torq-protocol'
import { parseStack, symbolicate, type ComposedMap, type Position } from 'torq-protocol/symbolicate'
import { AdminApi, ConsoleApi, RampApi } from '../api'
import { platformOption, stringOption, type ParsedCommand } from '../args'
import { findAppRoot, readCredential, readTorqConfig, type TorqConfig } from '../config'
import type { Context } from '../context'
import { CliError, HttpError } from '../errors'
import { labelNeedsPlatform, parseReleaseRef, resolveRelease } from '../releaseRef'

/** A map the CLI read: its bytes as the console stores them (gzip), and the parsed map. */
export interface LoadedMap {
  gzip: Uint8Array<ArrayBuffer>
  map: ComposedMap & { x_torq?: { bundleSha256?: unknown } }
}

const isGzip = (bytes: Uint8Array): boolean => bytes[0] === 0x1f && bytes[1] === 0x8b

/**
 * The most a gzip map may unpack to, as in the console (`MAX_UNPACKED_BYTES` in torq-dashboard). A stored map is at most
 * 25 MiB of gzip, which could otherwise inflate to gigabytes.
 */
export const MAX_UNPACKED_MAP_BYTES = 256 * 1024 * 1024

/** Parses the bytes of a `.map` or `.map.gz` (told apart by the gzip header, not the name). */
export function parseMapBytes(bytes: Uint8Array<ArrayBuffer>, name: string, limit = MAX_UNPACKED_MAP_BYTES): LoadedMap {
  let text: string
  try {
    text = new TextDecoder().decode(isGzip(bytes) ? gunzipSync(bytes, { maxOutputLength: limit }) : bytes)
  } catch (error) {
    if (error instanceof RangeError) throw new CliError(`${name} unpacks to more than ${limit / 1024 / 1024} MiB`)
    throw new CliError(`${name} is not a readable gzip file`)
  }
  let map: unknown
  try {
    map = JSON.parse(text)
  } catch {
    throw new CliError(`${name} is not a source map: it is not JSON`)
  }
  const m = map as Partial<LoadedMap['map']> | null
  if (
    m === null ||
    typeof m !== 'object' ||
    m.version !== 3 ||
    typeof m.mappings !== 'string' ||
    !Array.isArray(m.sources)
  ) {
    throw new CliError(`${name} is not a version 3 source map`)
  }
  const gzip = isGzip(bytes) ? bytes : new Uint8Array(Bun.gzipSync(bytes))
  return { gzip, map: m as LoadedMap['map'] }
}

/** Reads a local `.map` or `.map.gz`. */
export async function readMapFile(ctx: Pick<Context, 'cwd'>, file: string): Promise<LoadedMap> {
  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = new Uint8Array(await readFile(resolve(ctx.cwd, file)))
  } catch {
    throw new CliError(`cannot read ${file}`)
  }
  return parseMapBytes(bytes, file)
}

/** The console and the release this run names: its address and token, and the release id (a label is looked up). */
export interface Target {
  config: TorqConfig
  console: string
  token: string
  releaseId: string
  /** What the person typed, for sentences: `v13` or the id. */
  ref: string
}

/** True for the 404 a server answers when it has no such route (a server older than this feature). */
export const isMissingRoute = (error: unknown): boolean =>
  error instanceof HttpError && error.status === 404 && (error.code === null || error.detail === 'no such route')

/**
 * Reads torq.json and the credential, and turns `--release` into a release id. A label needs `--platform ios` or
 * `android`, and is looked up with the admin routes, as `torq insights` does. An id is not checked here.
 */
export async function resolveTarget(ctx: Context, values: ParsedCommand['values'], command: string): Promise<Target> {
  const ref = stringOption(values.release)
  if (ref === undefined || ref === '') throw new CliError('--release needs a release id or a label such as v13')
  const choice = platformOption(values.platform, 'all')
  const parsed = parseReleaseRef(ref)
  if (parsed.kind === 'label' && choice === 'all') throw labelNeedsPlatform(ref)
  const root = findAppRoot(ctx.cwd)
  const config = await readTorqConfig(root)
  if (!config.console) throw new CliError(`${command} needs the console. Run \`torq deploy\` first`)
  const token = await readCredential(root, ctx)
  let releaseId = parsed.kind === 'id' ? parsed.id : ''
  if (parsed.kind === 'label') {
    if (!config.server) throw new CliError('torq.json has no server yet. Run `torq deploy` first')
    releaseId = await resolveRelease(new AdminApi(config.server, token, ctx.fetch), {
      appId: config.appId,
      platform: choice as Platform,
      channel: stringOption(values.channel) ?? config.channel,
      ref,
    })
  }
  return { config, console: config.console, token, releaseId, ref }
}

/** The SHA-256 the release's bundle has, for checking that a map is for it. */
export async function releaseBundleSha(ctx: Context, target: Target): Promise<string> {
  const { release } = await new RampApi(target.console, target.token, ctx.fetch).release(target.releaseId)
  return release.bundleSha256
}

const short = (sha: string): string => sha.slice(0, 12)

/** A warning when a map's bundle is not the release's, or says nothing about its bundle. Null when they match. */
export function bundleWarning(map: LoadedMap['map'], releaseSha: string, ref: string): string | null {
  const own = map.x_torq?.bundleSha256
  if (typeof own !== 'string')
    return `this map does not say which bundle it is for, so it cannot be checked against ${ref}`
  if (own.toLowerCase() === releaseSha.toLowerCase()) return null
  return `this map is for another bundle (${short(own)}…, and ${ref} is ${short(releaseSha)}…), so positions may be wrong`
}

/** `at src/cart.ts:7:37`, or `at 4050 (no source position)`. */
export function positionText(offset: number, position: Position | null): string {
  return position === null
    ? `at ${offset} (no source position)`
    : `at ${position.source}:${position.line}:${position.column}`
}

/** A frame line as Hermes prints it: the leftmost `at`, so a function named `at` or `Array.at` keeps its line. */
const OWN_FRAME = /^(\s*)at\b[^()]*\(address at .+?:1:\d+\)\s*$/

/** The last `at` before the frame's `(address at`, so a message with the word `at` in it keeps its text. */
const FRAME_TAIL = /\bat\b(?:(?!\bat\b)[^()])*\(address at .+?:1:\d+\)\s*$/

/** A frame line with its `at ... (address at ...)` replaced. Text before the frame, such as a message, is kept. */
function withReplacement(text: string, replacement: string): string {
  if (OWN_FRAME.test(text)) return text.replace(OWN_FRAME, (_all, indent: string) => indent + replacement)
  return FRAME_TAIL.test(text) ? text.replace(FRAME_TAIL, () => replacement) : replacement
}

/** The offsets typed as arguments: whole numbers. The parser already limits how many there are. */
function offsetsOf(positionals: string[]): number[] {
  return positionals.map((word) => {
    if (!/^\d+$/.test(word) || !Number.isSafeInteger(Number(word))) {
      throw new CliError(`${word} is not a bytecode offset: use a whole number, such as 3217`)
    }
    return Number(word)
  })
}

/** Runs `torq symbolicate`. Exit 0 when a map was read; any failure to get one is a `CliError`, which exits 1. */
export async function runSymbolicate(ctx: Context, parsed: ParsedCommand): Promise<number> {
  const offsets = offsetsOf(parsed.positionals)
  const releaseRef = stringOption(parsed.values.release)
  const mapFile = stringOption(parsed.values.map)
  const json = parsed.values.json === true
  if (releaseRef === undefined && mapFile === undefined) throw new CliError('give --release <id|vN> or --map <file>')
  if (mapFile === '') throw new CliError('--map needs a file')

  let loaded: LoadedMap | null = mapFile === undefined ? null : await readMapFile(ctx, mapFile)
  let warning: string | null = null
  if (releaseRef !== undefined) {
    const target = await resolveTarget(ctx, parsed.values, 'torq symbolicate --release')
    if (loaded === null) {
      try {
        loaded = parseMapBytes(
          await new ConsoleApi(target.console, target.token, ctx.fetch).getSourceMap(target.releaseId),
          `the map of ${target.ref}`,
        )
      } catch (error) {
        if (isMissingRoute(error))
          throw new CliError('this server is too old to store source maps; run `torq deploy` to upgrade it')
        if (error instanceof HttpError && error.status === 404) {
          throw new CliError(
            `${target.ref} has no source map. Store one with \`torq source-map upload --release ${target.ref} <file>\``,
          )
        }
        throw error
      }
    } else {
      warning = bundleWarning(loaded.map, await releaseBundleSha(ctx, target), target.ref)
    }
  }
  if (loaded === null) throw new CliError('no source map')
  if (warning !== null) {
    if (json) ctx.err(`warning: ${warning}`)
    else ctx.out(`warning: ${warning}`)
  }

  const map = loaded.map
  if (offsets.length > 0) {
    const positions = symbolicate(map, offsets)
    if (json)
      ctx.out(
        JSON.stringify(
          offsets.map((offset, i) => ({ offset, position: positions[i] })),
          null,
          2,
        ),
      )
    else offsets.forEach((offset, i) => ctx.out(positionText(offset, positions[i] ?? null)))
    return 0
  }

  const text = await ctx.readStdin()
  const lines = parseStack(text)
  // A final newline leaves an empty last line, and `ctx.out` adds its own.
  if (lines.length > 1 && lines[lines.length - 1]?.text === '') lines.pop()
  const frames = lines.filter((line) => line.offset !== undefined)
  const positions = symbolicate(
    map,
    frames.map((line) => line.offset as number),
  )
  if (json) {
    ctx.out(
      JSON.stringify(
        frames.map((line, i) => ({ offset: line.offset, position: positions[i] })),
        null,
        2,
      ),
    )
    return 0
  }
  let next = 0
  for (const line of lines) {
    if (line.offset === undefined) {
      ctx.out(line.text)
      continue
    }
    const replacement = positionText(line.offset, positions[next++] ?? null)
    ctx.out(withReplacement(line.text, replacement))
  }
  return 0
}
