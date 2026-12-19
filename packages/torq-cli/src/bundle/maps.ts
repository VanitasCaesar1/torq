// Source maps for `torq publish` (error-reports.md, E2 and E3). `locateChunks` runs in the split child, which writes
// its answer to `app.map.json`; `composeMap` runs in the CLI, after hermesc.
import { posix, relative, resolve, sep } from 'node:path'
import remapping from '@jridgewell/remapping'
import { AnyMap, type TraceMap } from '@jridgewell/trace-mapping'

/** The most a stored map may be, gzip bytes. The console refuses more (`MAX_MAP_BYTES` in torq-server). */
export const MAX_MAP_BYTES = 25 * 1024 * 1024

/** A Rolldown chunk map, or any version 3 map, without its source text. */
export interface RawMap {
  version: 3
  sources: string[]
  names: string[]
  mappings: string
}

/** An index map over the app string: one section per app chunk, placed at the chunk's first line. */
export interface IndexMap {
  version: 3
  sections: { offset: { line: number; column: number }; map: RawMap }[]
}

/** A chunk of Rolldown's output, as the wrapper in the split child recorded it. */
export interface RecordedChunk {
  fileName: string
  code: string
  map: { version: 3; sources: string[]; names?: string[]; mappings: string; sourcesContent?: unknown } | null
}

/** What NitroUI's own split returns for a map when it is asked for one: the chunk's map and its first line. */
export interface SplitAppMap {
  /** Zero-based line of the app string where the chunk's code starts. */
  line: number
  map: { version: 3; sources: string[]; names?: string[]; mappings: string }
}

/** Why no map was made. `reason` is a sentence for the publish output. */
export class MapError extends Error {
  constructor(readonly reason: string) {
    super(reason)
    this.name = 'MapError'
  }
}

/** Where the build ran, so Rolldown's relative `sources` can be made relative to the app root. */
export interface Layout {
  /** The directory the native build runs in; Rolldown wrote `sources` relative to `<buildCwd>/dist`. */
  buildCwd: string
  appRoot: string
  /** `app.json`'s `entry`, relative to the app root. */
  appEntry: string
}

/** A source as an app-relative path with `/` separators. Names that are not paths (a `\0` virtual module) stay as they are. */
function appRelative(source: string, layout: Layout): string {
  if (source.startsWith('\0')) return source
  return relative(layout.appRoot, resolve(layout.buildCwd, 'dist', source))
    .split(sep)
    .join('/')
}

/** Every start of `needle` in `text`. */
function occurrences(text: string, needle: string): number[] {
  const found: number[] = []
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) found.push(at)
  return found
}

/**
 * E2: finds each recorded chunk in the app string as `{\n<code>\n}` (NitroUI's `chunkFactories` wraps it so). A chunk
 * that is not there is native framework code and is skipped. A chunk found twice, or found without a map, is an error:
 * no map is better than a wrong one. Each section's offset is the line the chunk's code starts on, at column 0, and its
 * sources are made relative to the app root. The entry file must be among them.
 */
export function locateChunks(app: string, chunks: RecordedChunk[], layout: Layout): IndexMap {
  const sections: IndexMap['sections'] = []
  for (const chunk of chunks) {
    const at = occurrences(app, `{\n${chunk.code}\n}`)
    if (at.length === 0) continue
    if (at.length > 1) throw new MapError(`the chunk ${chunk.fileName} appears ${at.length} times in the app string`)
    if (chunk.map === null) throw new MapError(`the chunk ${chunk.fileName} has no source map`)
    // The code starts after `{\n`; the lines before it are the `\n` characters up to there.
    const start = (at[0] as number) + 2
    let line = 0
    for (let i = app.indexOf('\n'); i !== -1 && i < start; i = app.indexOf('\n', i + 1)) line += 1
    const { sources, names, mappings } = chunk.map
    sections.push({
      offset: { line, column: 0 },
      map: { version: 3, sources: sources.map((source) => appRelative(source, layout)), names: names ?? [], mappings },
    })
  }
  return indexMap(sections, layout, 'no app chunk was found in the app string')
}

/** The sections as an index map, once the entry file is among their sources. */
function indexMap(sections: IndexMap['sections'], layout: Layout, empty: string): IndexMap {
  if (sections.length === 0) throw new MapError(empty)
  const entry = posix.normalize(layout.appEntry)
  if (!sections.some((section) => section.map.sources.includes(entry)))
    throw new MapError(`the entry file ${entry} is not among the map's sources`)
  return { version: 3, sections }
}

/**
 * The index map from the maps NitroUI's split returns itself (a release that takes a `sourceMaps` argument): it already
 * lists the app's chunks and where each one starts, so nothing is searched for. The sources are made relative to the
 * app root the same way.
 */
export function indexMapFromSplit(appMaps: SplitAppMap[], layout: Layout): IndexMap {
  const sections = appMaps.map(({ line, map }) => ({
    offset: { line, column: 0 },
    map: {
      version: 3 as const,
      sources: map.sources.map((source) => appRelative(source, layout)),
      names: map.names ?? [],
      mappings: map.mappings,
    },
  }))
  return indexMap(sections, layout, 'the split gave no app chunk map')
}

/** What `composeMap` writes into `x_torq`. */
export interface MapIdentity {
  releaseId: string
  platform: 'ios' | 'android'
  /** The SHA-256 of `main.hbc`, the same as the manifest's `bundle.sha256`. */
  bundleSha256: string
}

/**
 * The app's index map as one map for `main.js`: each section moves down `bannerLines` lines (the lines `main.js` has
 * before the app string), and `AnyMap` flattens them. Columns do not change.
 */
export function flattenAppMap(appMap: IndexMap, bannerLines: number): TraceMap {
  return new AnyMap({
    version: 3,
    sections: appMap.sections.map((section) => ({
      offset: { line: section.offset.line + bannerLines, column: section.offset.column },
      map: section.map,
    })),
  })
}

/**
 * E3: the map from bytecode offsets to original files: the app's map for `main.js` (`flattenAppMap`) composed with
 * hermesc's map. `remapping` drops `x_hermes_function_offsets`, so it is copied back. The result is gzip bytes with no
 * `sourcesContent`.
 */
export function composeMap(
  appMap: IndexMap,
  hermesMap: string,
  options: MapIdentity & { bannerLines: number },
): Uint8Array<ArrayBuffer> {
  const { bannerLines, releaseId, platform, bundleSha256 } = options
  const hermes = JSON.parse(hermesMap) as { x_hermes_function_offsets?: unknown }
  const mainJs = flattenAppMap(appMap, bannerLines)
  const composed = remapping(hermesMap, (file) => (file === 'main.js' ? mainJs : null), { excludeContent: true })
  const { sources, names, mappings } = JSON.parse(composed.toString()) as RawMap
  const map = {
    version: 3,
    sources,
    names,
    mappings,
    x_hermes_function_offsets: hermes.x_hermes_function_offsets,
    x_torq: { v: 1, releaseId, platform, bundleSha256 },
  }
  const gzip = Bun.gzipSync(JSON.stringify(map))
  if (gzip[0] !== 0x1f || gzip[1] !== 0x8b) throw new MapError('the compressed map has no gzip header')
  if (gzip.byteLength > MAX_MAP_BYTES) throw new MapError('the map is over 25 MiB')
  return new Uint8Array(gzip)
}
