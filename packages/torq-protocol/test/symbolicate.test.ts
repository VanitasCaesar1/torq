import { describe, expect, test } from 'bun:test'
import { parseStack, positionsAfter, symbolicate, type ComposedMap } from '../src/symbolicate'
import composed from './fixtures/symbolicate/composed.map.json'
import expected from './fixtures/symbolicate/expected.json'
import vectors from './vectors/stacks.json'

const map = composed as unknown as ComposedMap
const stack = await Bun.file(new URL('./fixtures/symbolicate/stack-v96.txt', import.meta.url)).text()

describe('the v96 stack from a real Hermes run', () => {
  const frames = parseStack(stack).filter((line) => line.offset !== undefined)

  test('has the frames the fixture lists, in order', () => {
    expect(frames.map((f) => f.offset)).toEqual(expected.frames.map((f) => f.offset))
  })

  test('every frame resolves as in expected.json', () => {
    const offsets = frames.map((f) => f.offset as number)
    expect(symbolicate(map, offsets)).toEqual(expected.frames.map((f) => f.position))
  })

  test('the throw site is src/cart.ts:7:37, the `Error` of `throw new Error`', () => {
    expect(symbolicate(map, [3930])).toEqual([{ source: 'src/cart.ts', line: 7, column: 37 }])
  })

  test('the glue frame gives null, not the line of the function before it', () => {
    // `init_src$1` starts at 4007, after the mapping at src/cart.ts:13:2 (offset 4005). The spike's build had it at 4050.
    const glue = expected.frames.find((f) => f.name === 'init_src$1#1')
    expect(glue?.offset).toBe(4037)
    expect(map.x_hermes_function_offsets?.['0']).toContain(4007)
    expect(glue?.position).toBeNull()
    expect(symbolicate(map, [4037])).toEqual([null])
  })

  test('without the function-start check, the glue frame would show cart.ts line 13', () => {
    const noStarts = { ...map, x_hermes_function_offsets: undefined } as ComposedMap
    expect(symbolicate(noStarts, [4037])).toEqual([{ source: 'src/cart.ts', line: 13, column: 3 }])
  })
})

describe('lookup', () => {
  test('reads the printed column as 0-based and prints it 1-based', () => {
    // The throw site is column 36 for trace-mapping (0-based) and 37 for an editor.
    const [position] = symbolicate(map, [3930])
    expect(position?.column).toBe(37)
    // A tiny map: one segment at column 5 of line 1, pointing at line 3 (0-based 2) column 0 of a.ts.
    const tiny: ComposedMap = {
      version: 3,
      sources: ['a.ts'],
      names: [],
      mappings: 'KAEA',
      x_hermes_function_offsets: { '0': [0] },
    }
    expect(symbolicate(tiny, [5])).toEqual([{ source: 'a.ts', line: 3, column: 1 }])
    expect(symbolicate(tiny, [9])).toEqual([{ source: 'a.ts', line: 3, column: 1 }])
    expect(symbolicate(tiny, [4])).toEqual([null])
  })

  test('a map with no function offsets still resolves, with no glue check', () => {
    const tiny: ComposedMap = { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA' }
    expect(symbolicate(tiny, [0, 7])).toEqual([
      { source: 'a.ts', line: 1, column: 1 },
      { source: 'a.ts', line: 1, column: 1 },
    ])
  })

  test('the positions after an offset end with its function', () => {
    const tiny: ComposedMap = {
      ...{ version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA,KACA,KACA,KACA' },
      x_hermes_function_offsets: { 0: [0, 15] },
    }
    expect(positionsAfter(tiny, 2).map(({ line }) => line)).toEqual([2, 3])
    expect(positionsAfter(tiny, 12)).toEqual([])
    expect(positionsAfter({ ...tiny, x_hermes_function_offsets: undefined }, 2)).toEqual([])
  })

  test('an offset before the first mapping, or with no source, gives null', () => {
    expect(symbolicate(map, [0])).toEqual([null])
    expect(symbolicate(map, [1_000_000]).length).toBe(1)
  })
})

describe('parseStack', () => {
  for (const vector of vectors) {
    test(vector.name, () => {
      expect(parseStack(vector.stack)).toEqual(vector.lines)
    })
  }

  test('lines that are not frames, and InternalBytecode.js frames, come back unchanged', () => {
    const text = 'Error: x\n    at apply (address at InternalBytecode.js:1:12)\n    at f (/app/main.js:3:4)'
    const lines = parseStack(text)
    expect(lines.map((l) => l.text)).toEqual(text.split('\n'))
    expect(lines.every((l) => l.offset === undefined)).toBe(true)
  })
})
