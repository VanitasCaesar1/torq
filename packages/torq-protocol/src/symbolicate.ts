// Turns Hermes bytecode offsets into source positions (error-reports.md, E4). It imports `@jridgewell/trace-mapping`, so
// the package index does not re-export it: the device Worker must not bundle it. Use `torq-protocol/symbolicate`.
import { TraceMap, decodedMappings } from '@jridgewell/trace-mapping'

/** One line of a stack: its text, and the bytecode offset when it is a frame `(address at <file>:1:<offset>)`. */
export interface StackLine {
  text: string
  offset?: number
}

/** A source position. `line` and `column` are 1-based, as an editor shows them. */
export interface Position {
  source: string
  line: number
  column: number
}

/** A composed map as stored: a version 3 map whose line 1 holds one segment per bytecode position. */
export interface ComposedMap {
  version: number
  sources: (string | null)[]
  names?: string[]
  mappings: string
  /** hermesc's `{ "0": [start offset of each function] }`. */
  x_hermes_function_offsets?: Record<string, number[]>
  [key: string]: unknown
}

/**
 * `(address at main.hbc:1:3217)`. The file name may hold parentheses (an iOS app named `My App (Beta).app`); a match
 * ends at the first `:1:<offset>)`, so it is never several frames.
 */
const FRAME = /\(address at (.+?):1:(\d+)\)/g

/**
 * Splits a stack into lines. A bytecode frame is `(address at <file>:1:<offset>)`: the format Hermes prints for
 * bytecode with no debug info (Sentry's `rewriteframes.ts` matches it too). A stack that a log pipeline flattened onto
 * one line is cut after each frame, so every frame is its own line and none is lost. Every other line, among them
 * frames with real positions and `InternalBytecode.js` frames, comes back as text alone.
 */
export function parseStack(text: string): StackLine[] {
  return text.split(/\r?\n/).flatMap((line): StackLine[] => {
    const out: StackLine[] = []
    let from = 0
    for (const found of line.matchAll(FRAME)) {
      const end = (found.index as number) + found[0].length
      // A piece after the first is indented as a stack's frames are.
      const piece = from === 0 ? line.slice(0, end) : `    ${line.slice(from, end).trimStart()}`
      out.push(
        (found[1] as string).endsWith('InternalBytecode.js')
          ? { text: piece }
          : { text: piece, offset: Number(found[2]) },
      )
      from = end
    }
    const rest = line.slice(from)
    if (out.length === 0) return [{ text: line }]
    // Trailing spaces stay with the last frame; anything else after it is a line of its own.
    if (rest.trim() === '') out[out.length - 1]!.text += rest
    else out.push({ text: `    ${rest.trimStart()}` })
    return out
  })
}

interface Prepared {
  trace: TraceMap
  /** Line 1's segments, and their columns. */
  segments: ReturnType<typeof decodedMappings>[number]
  columns: number[]
  /** Ascending start offsets of the functions. */
  starts: number[]
}

const prepared = new WeakMap<object, Prepared>()

function prepare(map: ComposedMap): Prepared {
  let found = prepared.get(map)
  if (!found) {
    // `x_hermes_function_offsets` is not a field `TraceMap` keeps, so it is read from the map itself.
    const starts = [...(map.x_hermes_function_offsets?.['0'] ?? [])].sort((a, b) => a - b)
    const trace = new TraceMap(map as ConstructorParameters<typeof TraceMap>[0])
    const segments = decodedMappings(trace)[0] ?? []
    found = { trace, segments, columns: segments.map((segment) => segment[0]), starts }
    prepared.set(map, found)
  }
  return found
}

/** The index of the last element at or below `value`, or -1. `list` is ascending. */
function lastAtOrBelow(list: ArrayLike<number>, value: number): number {
  let low = 0
  let high = list.length - 1
  let answer = -1
  while (low <= high) {
    const middle = (low + high) >> 1
    if ((list[middle] as number) <= value) {
      answer = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return answer
}

/**
 * E4: the line-1 segment with the greatest column at or below the offset (trace-mapping's columns are 0-based, and the
 * printed offset needs no adjustment). It has no source position when that segment has no source, when there is none,
 * or when it starts before the frame's function: that is bundler glue, which would otherwise show the line of the
 * function before it. Columns in the answer are 1-based.
 */
export function symbolicate(map: ComposedMap, offsets: readonly number[]): (Position | null)[] {
  const { trace, segments, columns, starts } = prepare(map)
  return offsets.map((offset) => {
    const segment = segments[lastAtOrBelow(columns, offset)]
    const start = starts[lastAtOrBelow(starts, offset)]
    if (!segment || (start !== undefined && segment[0] < start)) return null
    return positionOf(trace, segment)
  })
}

function positionOf(trace: TraceMap, segment: Prepared['segments'][number]): Position | null {
  if (segment.length < 4) return null
  const [, sourceIndex, line, column] = segment as [number, number, number, number]
  const source = trace.sources[sourceIndex]
  return source === null || source === undefined ? null : { source, line: line + 1, column: column + 1 }
}

/**
 * The positions of the code that follows an offset in its function, in the code's order. hermesc puts small functions
 * into the ones that call them, so code of several files can stand in one function. None without the function offsets.
 */
export function positionsAfter(map: ComposedMap, offset: number): Position[] {
  const { trace, segments, columns, starts } = prepare(map)
  const own = lastAtOrBelow(starts, offset)
  if (own < 0) return []
  const end = starts[own + 1] ?? Number.POSITIVE_INFINITY
  const after = segments.slice(lastAtOrBelow(columns, offset) + 1).filter(([column]) => column < end)
  return after.map((segment) => positionOf(trace, segment)).filter((position) => position !== null)
}
