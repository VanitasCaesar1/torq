import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { eachMapping, originalPositionFor, TraceMap } from '@jridgewell/trace-mapping'
import {
  composeMap,
  flattenAppMap,
  locateChunks,
  MapError,
  type IndexMap,
  type RecordedChunk,
} from '../src/bundle/maps'

const FIXTURES = join(import.meta.dir, 'fixtures/maps')
const appMap = (await Bun.file(join(FIXTURES, 'app.map.json')).json()) as IndexMap
const hermesMap = await Bun.file(join(FIXTURES, 'main.hbc.map')).text()
const expected = (await Bun.file(join(FIXTURES, 'expected.json')).json()) as {
  releaseId: string
  platform: 'android'
  bannerLines: number
  cases: { name: string; source: string; line: number; column: number; offset: number }[]
}
const identity = { releaseId: expected.releaseId, platform: expected.platform, bundleSha256: 'a'.repeat(64) }

const composedMap = (bannerLines = expected.bannerLines): Record<string, unknown> =>
  JSON.parse(new TextDecoder().decode(Bun.gunzipSync(composeMap(appMap, hermesMap, { ...identity, bannerLines }))))

describe('composeMap', () => {
  test('a bytecode offset resolves to its source position', () => {
    const composed = new TraceMap(composedMap() as never)
    const found = expected.cases.find((c) => c.name === 'throw')
    expect(found).toBeDefined()
    const { offset } = found as (typeof expected.cases)[number]
    // The offset is the column Hermes prints in `address at main.hbc:1:<offset>`, and trace-mapping reads it as 0-based.
    const position = originalPositionFor(composed, { line: 1, column: offset })
    expect(position.source).toBe('src/cart.ts')
    expect(position.line).toBe(7)
    // trace-mapping's columns are 0-based: `Error` in `throw new Error('empty cart')` is at 36. Printed 1-based it is 37,
    // the `src/cart.ts:7:37` of the design's CUJs.
    expect(position.column).toBe(36)
    expect(`${position.source}:${position.line}:${(position.column as number) + 1}`).toBe('src/cart.ts:7:37')
    // The other recorded position.
    const crash = expected.cases.find((c) => c.name === 'crash line') as (typeof expected.cases)[number]
    expect(originalPositionFor(composed, { line: 1, column: crash.offset })).toMatchObject({
      source: crash.source,
      line: crash.line,
      column: crash.column,
    })
  })

  test('bannerLines: 1 moves every line down by one and no column', () => {
    const at = (bannerLines: number) => {
      const found: [number, number, string | null, number | null, number | null][] = []
      eachMapping(flattenAppMap(appMap, bannerLines), (m) =>
        found.push([m.generatedLine, m.generatedColumn, m.source, m.originalLine, m.originalColumn]),
      )
      return found
    }
    const plain = at(0)
    const banner = at(1)
    expect(plain.length).toBeGreaterThan(100)
    expect(banner).toEqual(plain.map(([line, column, ...rest]) => [line + 1, column, ...rest]))
  })

  test('the composed map has no sourcesContent and keeps x_hermes_function_offsets', () => {
    const map = composedMap()
    expect(map.sourcesContent).toBeUndefined()
    expect(map.version).toBe(3)
    expect(map.x_hermes_function_offsets).toEqual(
      (JSON.parse(hermesMap) as { x_hermes_function_offsets: unknown }).x_hermes_function_offsets,
    )
    expect(map.x_torq).toEqual({ v: 1, ...identity })
    // Every source is app-relative: no absolute path, no `..`.
    const sources = map.sources as string[]
    expect(sources).toContain('src/cart.ts')
    expect(sources).toContain('src/index.tsx')
    for (const source of sources) expect(source.startsWith('/') || source.startsWith('..')).toBe(false)
  })

  test('the output is gzip', () => {
    const gzip = composeMap(appMap, hermesMap, { ...identity, bannerLines: 1 })
    expect([gzip[0], gzip[1]]).toEqual([0x1f, 0x8b])
  })
})

describe('locateChunks', () => {
  const rawMap = (source: string) => ({ version: 3 as const, sources: [source], names: [], mappings: 'AAAA' })
  const chunk = (fileName: string, code: string, source: string | null): RecordedChunk => ({
    fileName,
    code,
    map: source === null ? null : rawMap(source),
  })
  const wrap = (code: string) => `{\n${code}\n}`
  const app = (...codes: string[]) =>
    `(function () {\n  start({\n"./x.js": function(r, m, e) ${codes.map(wrap).join(',\n')})\n`

  test('the iOS and Android build folders give the same app-relative sources', () => {
    const code = 'console.log(1)'
    const root = '/work/app'
    const android = locateChunks(app(code), [chunk('app.js', code, '../src/cart.ts')], {
      buildCwd: root,
      appRoot: root,
      appEntry: 'src/cart.ts',
    })
    const ios = locateChunks(app(code), [chunk('app.js', code, '../../src/cart.ts')], {
      buildCwd: `${root}/ios`,
      appRoot: root,
      appEntry: 'src/cart.ts',
    })
    expect(android.sections[0]?.map.sources).toEqual(['src/cart.ts'])
    expect(ios).toEqual(android)
    // A package under node_modules keeps its path from the app root.
    const nested = locateChunks(app(code), [chunk('app.js', code, '../../node_modules/pkg/src/a.ts')], {
      buildCwd: `${root}/ios`,
      appRoot: root,
      appEntry: 'node_modules/pkg/src/a.ts',
    })
    expect(nested.sections[0]?.map.sources).toEqual(['node_modules/pkg/src/a.ts'])
  })

  test('a section starts at the line its chunk starts on', () => {
    const code = 'a()\nb()'
    const text = app('first()', code)
    const layout = { buildCwd: '/r', appRoot: '/r', appEntry: 'src/e.ts' }
    const index = locateChunks(
      text,
      [chunk('a.js', 'first()', '../src/e.ts'), chunk('b.js', code, '../src/e.ts')],
      layout,
    )
    const lines = text.split('\n')
    expect(index.sections.map((s) => lines[s.offset.line])).toEqual(['first()', 'a()'])
    expect(index.sections.every((s) => s.offset.column === 0)).toBe(true)
  })

  test('a chunk that is not in the app string is native framework code and is skipped', () => {
    const layout = { buildCwd: '/r', appRoot: '/r', appEntry: 'src/e.ts' }
    const index = locateChunks(
      app('real()'),
      [chunk('framework-1.js', 'native()', '../src/f.ts'), chunk('app.js', 'real()', '../src/e.ts')],
      layout,
    )
    expect(index.sections).toHaveLength(1)
  })

  test('a chunk found twice gives a mapError', () => {
    const layout = { buildCwd: '/r', appRoot: '/r', appEntry: 'src/e.ts' }
    expect(() => locateChunks(app('same()', 'same()'), [chunk('app.js', 'same()', '../src/e.ts')], layout)).toThrow(
      MapError,
    )
    expect(() => locateChunks(app('same()', 'same()'), [chunk('app.js', 'same()', '../src/e.ts')], layout)).toThrow(
      /appears 2 times/,
    )
  })

  test('a chunk without a map, no app chunk, and a missing entry file are refused', () => {
    const layout = { buildCwd: '/r', appRoot: '/r', appEntry: 'src/e.ts' }
    expect(() => locateChunks(app('x()'), [chunk('app.js', 'x()', null)], layout)).toThrow(/no source map/)
    expect(() => locateChunks(app('x()'), [chunk('other.js', 'y()', '../src/e.ts')], layout)).toThrow(/no app chunk/)
    expect(() => locateChunks(app('x()'), [chunk('app.js', 'x()', '../src/other.ts')], layout)).toThrow(
      /entry file src\/e\.ts/,
    )
  })

  test("the fixture's own map has the entry file among its sources", () => {
    const sources = appMap.sections.flatMap((s) => s.map.sources)
    expect(sources).toContain('src/index.tsx')
    expect(appMap.sections[0]?.offset).toEqual({ line: 4, column: 0 })
  })
})
