// A release's source map in the browser (error-reports.md, "Symbolication in the console"): download the gzip bytes,
// unpack them, and look offsets up. Nothing here imports `torq-protocol/symbolicate` or `trace-mapping` statically:
// they load with a dynamic `import()` when a map is first needed, so neither is part of any first screen's size.
import type { ComposedMap, Position, StackLine } from 'torq-protocol/symbolicate'
import { ApiError } from '@/lib/api'

type Symbolicator = typeof import('torq-protocol/symbolicate')

/** A parsed map and the module that reads it. */
export interface LoadedMap {
  map: ComposedMap
  lookup: Symbolicator
}

/** The most a map may unpack to. A bigger body is refused: a few MB of gzip can expand to gigabytes. */
export const MAX_UNPACKED_BYTES = 256 * 1024 * 1024

/**
 * Gunzips a map's bytes with the browser's `DecompressionStream` and parses it. A body that isn't a map, or that
 * unpacks past `limit` bytes, throws. It reads the unpacked stream in chunks and stops at the limit, so the rest is
 * never held.
 */
export async function unpackMap(body: ReadableStream<BufferSource>, limit = MAX_UNPACKED_BYTES): Promise<ComposedMap> {
  const reader = body.pipeThrough(new DecompressionStream('gzip')).getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel().catch(() => undefined)
      throw new Error('the map unpacks past the limit')
    }
    chunks.push(value)
  }
  const text = await new Blob(chunks as BlobPart[]).text()
  const map = JSON.parse(text) as Partial<ComposedMap> | null
  if (!map || map.version !== 3 || typeof map.mappings !== 'string' || !Array.isArray(map.sources)) {
    throw new Error('not a version 3 source map')
  }
  return map as ComposedMap
}

/** The release's map as the server has it: an `ApiError` for an answer that isn't 200, and for a body that isn't a map. */
async function download(releaseId: string): Promise<ComposedMap> {
  let response: Response
  try {
    response = await fetch(`/v1/dash/releases/${encodeURIComponent(releaseId)}/source-map`, {
      credentials: 'same-origin',
    })
  } catch {
    throw new ApiError(0, 'offline', 'The network is down.')
  }
  if (!response.ok || !response.body) {
    throw new ApiError(
      response.status,
      response.status === 404 ? 'not_found' : 'error',
      `The server answered with ${response.status}.`,
    )
  }
  try {
    return await unpackMap(response.body)
  } catch {
    throw new ApiError(200, 'unreadable', 'The map can’t be read.')
  }
}

/** How many parsed maps stay in memory. A map is tens of MB once decoded, so only the latest few are kept. */
export const KEPT_MAPS = 2

// Insertion order is use order: a hit moves its entry to the end, and the oldest is dropped past `KEPT_MAPS`.
const loaded = new Map<string, Promise<LoadedMap>>()

/**
 * The release's map, downloaded and unpacked once while the page is open, and kept for the last `KEPT_MAPS` releases
 * asked for. A failed load is forgotten, so the next call tries again. The first lookup parses the map (trace-mapping
 * decodes it lazily), so it runs on the main thread.
 */
export function loadSourceMap(releaseId: string): Promise<LoadedMap> {
  let found = loaded.get(releaseId)
  if (found) {
    loaded.delete(releaseId)
    loaded.set(releaseId, found)
  } else {
    const promise: Promise<LoadedMap> = Promise.all([download(releaseId), import('torq-protocol/symbolicate')]).then(
      ([map, lookup]) => ({ map, lookup }),
    )
    found = promise
    loaded.set(releaseId, promise)
    for (const key of loaded.keys()) {
      if (loaded.size <= KEPT_MAPS) break
      if (key !== releaseId) loaded.delete(key)
    }
    promise.catch(() => {
      if (loaded.get(releaseId) === promise) loaded.delete(releaseId)
    })
  }
  return found
}

/** `at src/cart.ts:7:37`, or `at 4050 (no source position)`: the words `torq symbolicate` prints. */
export function positionText(offset: number, position: Position | null): string {
  return position === null
    ? `at ${offset} (no source position)`
    : `at ${position.source}:${position.line}:${position.column}`
}

/** The offsets' positions, in order; null where a frame has no source position. */
export function positionsOf(map: LoadedMap, offsets: readonly number[]): (Position | null)[] {
  return map.lookup.symbolicate(map.map, offsets)
}

/** A frame line as Hermes prints it: the leftmost `at`, so a function named `at` or `Array.at` keeps its line. */
const OWN_FRAME = /^(\s*)at\b[^()]*\(address at [^()]+?:1:\d+\)\s*$/

/** The last `at` before the frame's `(address at`, so a message with the word `at` in it keeps its text. */
const FRAME_TAIL = /\bat\b(?:(?!\bat\b)[^()])*\(address at [^()]+?:1:\d+\)\s*$/

/** A frame line with its `at ... (address at ...)` replaced. Text before the frame, such as a message, is kept. */
function withReplacement(text: string, replacement: string): string {
  if (OWN_FRAME.test(text)) return text.replace(OWN_FRAME, (_all, indent: string) => indent + replacement)
  return FRAME_TAIL.test(text) ? text.replace(FRAME_TAIL, () => replacement) : replacement
}

export interface Symbolicated {
  /** The stack with each bytecode frame replaced; every other line as it was. */
  text: string
  /** How many bytecode frames the stack had, and how many of them have a source position. */
  frames: number
  resolved: number
}

/** A stack back as text: each bytecode frame is replaced as `torq symbolicate` replaces it. */
export function symbolicateStack(map: LoadedMap, stack: string): Symbolicated {
  const lines: StackLine[] = map.lookup.parseStack(stack)
  // A final newline leaves an empty last line.
  if (lines.length > 1 && lines[lines.length - 1]?.text === '') lines.pop()
  const frames = lines.filter((line) => line.offset !== undefined)
  const positions = positionsOf(
    map,
    frames.map((line) => line.offset as number),
  )
  let next = 0
  const out = lines.map((line) => {
    if (line.offset === undefined) return line.text
    const replacement = positionText(line.offset, positions[next++] ?? null)
    return withReplacement(line.text, replacement)
  })
  return { text: out.join('\n'), frames: frames.length, resolved: positions.filter((p) => p !== null).length }
}
