import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { namePlaces, PLACES_STEP } from '../src/sim/places'
import type { SimResult } from '../src/sim/types'

const work = mkdtempSync(join(tmpdir(), 'torq-sim-places-'))
afterAll(() => rmSync(work, { recursive: true, force: true }))
const root = join(work, 'apps/shop')

/** Offset 10 is a library's code, 20 the app's. */
const sourceMap = Bun.gzipSync(
  JSON.stringify({
    version: 3,
    sources: ['../node_modules/pay/index.js', 'src/Pay.tsx'],
    names: [],
    mappings: 'UAEI,UCsCI',
  }),
)

const named = (detail: string, change: Partial<SimResult> = {}, map = sourceMap): SimResult => {
  const steps = [{ at: 1, what: PLACES_STEP, detail }]
  const result = { result: 'rolled_back', reason: 'js_error', explanation: 'It threw.', steps, ...change } as SimResult
  namePlaces(result, { sourceMap: map }, root)
  return result
}

test("the sentence names the app's own code before a library's", () => {
  const result = named('10.20')
  expect(result.explanation).toBe('It threw. The error came from src/Pay.tsx:41:9.')
  expect(result.steps[0]?.detail).toBe('../node_modules/pay/index.js:3:5, src/Pay.tsx:41:9')
  expect(named('10').explanation).toBe('It threw. The error came from ../node_modules/pay/index.js:3:5.')
})

test('nothing changes without a place the map knows, for a broken map, or for another result', () => {
  const same = (result: SimResult, detail: string) =>
    expect([result.explanation, result.steps[0]?.detail]).toEqual(['It threw.', detail])
  same(named('3'), '3')
  same(named('App.js:12:3'), 'App.js:12:3')
  same(named('20', {}, new Uint8Array([1, 2, 3])), '20')
  // After a healthy update the safety net runs other code, which this map says nothing about.
  same(named('20', { result: 'healthy', reason: null }), '20')
  same(named('20', { reason: 'not_marked' }), '20')
})

/** Offset 10 is line 1 of the first file, 20 line 1 of the second one. */
const mapOf = (...sources: [string, string]) =>
  Bun.gzipSync(JSON.stringify({ version: 3, sources, names: [], mappings: 'UAAA,UCAA' }))

test("an error of the app's own class came from the line that threw it, not from the class", () => {
  mkdirSync(join(root, 'src'), { recursive: true })
  const map = mapOf('src/errors.ts', 'src/api.ts')
  writeFileSync(join(root, 'src/api.ts'), "throw new NotFound('no url')\n")
  for (const line of ['export class NotFound extends Error {}', '    super(message)']) {
    writeFileSync(join(root, 'src/errors.ts'), `${line}\n`)
    expect(named('10.20', {}, map).explanation).toBe('It threw. The error came from src/api.ts:1:1.')
    // The only place there is.
    expect(named('10', {}, map).explanation).toBe('It threw. The error came from src/errors.ts:1:1.')
  }
  writeFileSync(join(root, 'src/errors.ts'), 'null.x\n')
  expect(named('10.20', {}, map).explanation).toBe('It threw. The error came from src/errors.ts:1:1.')
})

test("an error class's constructor that hermesc put into the code that throws does not hide the throw", () => {
  // 10 is the call of `super` and 20 the line after it, 30 the throw, and 40 another function's throw.
  const mappings = 'UAEI,UACA,UCFA,UACA'
  const inlined = (starts: number[]) =>
    Bun.gzipSync(
      JSON.stringify({
        ...{ version: 3, sources: ['src/errors.ts', 'src/api.ts'], names: [], mappings },
        x_hermes_function_offsets: { 0: starts },
      }),
    )
  const errors = ['export class NotFound extends Error {', '  constructor() {', '    super()', '    this.code = 4']
  writeFileSync(join(root, 'src/errors.ts'), `${errors.join('\n')}\n`)
  writeFileSync(join(root, 'src/api.ts'), '//\n    throw new NotFound()\n    throw new Other()\n')
  expect(named('10', {}, inlined([0, 40])).explanation).toBe('It threw. The error came from src/api.ts:2:5.')
  // The constructor's own function has no throw, so the next place of the stack is the one.
  expect(named('10.40', {}, inlined([0, 30])).explanation).toBe('It threw. The error came from src/api.ts:3:5.')
  expect(named('10', {}, inlined([0, 30])).explanation).toBe('It threw. The error came from src/errors.ts:3:5.')
})

test("a file outside the app's folder has no path of this machine", () => {
  const result = named('10.20', {}, mapOf(join(work, 'node_modules/pay/index.js'), join(work, 'packages/ui/index.ts')))
  expect(result.explanation).toBe('It threw. The error came from ../../packages/ui/index.ts:1:1.')
  expect(result.steps[0]?.detail).toBe('../../node_modules/pay/index.js:1:1, ../../packages/ui/index.ts:1:1')
})
