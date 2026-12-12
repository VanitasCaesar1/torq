// A composed source map for a synthetic release, the shape `torq publish` stores (error-reports.md, "Composed map"):
// version 3, every segment on line 1 with the bytecode offset as its column, and `x_torq.bundleSha256`.

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** One VLQ number, as a source map writes its fields. */
function vlq(value: number): string {
  let rest = value < 0 ? (-value << 1) | 1 : value << 1
  let out = ''
  do {
    let digit = rest & 31
    rest >>>= 5
    if (rest > 0) digit |= 32
    out += BASE64[digit]
  } while (rest > 0)
  return out
}

/** Where a bytecode offset came from: `line` and `column` are 1-based, as an editor shows them. */
export interface MapPoint {
  offset: number
  source: number
  line: number
  column: number
}

/**
 * Builds the map text. `points` are ascending by offset. `functionStarts` are the offsets at which hermesc's functions
 * begin, which the lookup uses to refuse glue that starts before a frame's own function.
 */
export function syntheticMapText(
  bundleSha256: string,
  sources: string[],
  points: MapPoint[],
  functionStarts: number[],
): string {
  let [column, source, line, sourceColumn] = [0, 0, 0, 0]
  const segments = points.map((point) => {
    const out =
      vlq(point.offset - column) +
      vlq(point.source - source) +
      vlq(point.line - 1 - line) +
      vlq(point.column - 1 - sourceColumn)
    ;[column, source, line, sourceColumn] = [point.offset, point.source, point.line - 1, point.column - 1]
    return out
  })
  return JSON.stringify({
    version: 3,
    sources,
    names: [],
    mappings: segments.join(','),
    x_hermes_function_offsets: { '0': functionStarts },
    x_torq: { bundleSha256 },
  })
}
