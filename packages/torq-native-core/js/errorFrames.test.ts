import { describe, expect, test } from 'bun:test'
import stacks from '../../torq-protocol/test/vectors/stacks.json'
import { MAX_FRAMES, bundleFileOf, encodeFrames, framesOf } from './errorFrames'

const frame = (offset: number, file = 'main.hbc') => `    at f (address at ${file}:1:${offset})`
const errorWith = (stack: unknown) => Object.assign(new Error('x'), { stack })

describe('the shared stack vectors', () => {
  for (const vector of stacks) {
    test(vector.name, () => {
      const file = bundleFileOf(vector.stack)
      // The vector lists each line's offset, as the protocol's `parseStack` reads it; ours are those in the update's file.
      // A vector with `device` lists what the device reads where it differs: it reads only a frame that ends its
      // line, as Hermes prints it, and takes a bogus file name from a flattened line, so it drops those frames.
      const expected =
        'device' in vector
          ? (vector.device as number[])
          : vector.lines.flatMap((line) =>
              'offset' in line && line.text.includes(`(address at ${file}:1:`) ? [line.offset as number] : [],
            )
      expect(file === null ? [] : framesOf(errorWith(vector.stack), file)).toEqual(expected)
    })
  }

  test('a Hermes error with bytecode frames gives its three offsets', () => {
    const [vector] = stacks
    expect(framesOf(errorWith(vector?.stack), 'main.hbc')).toEqual([3930, 3978, 146])
  })
})

describe('bundleFileOf', () => {
  test('finds its own file, whatever the loader called it', () => {
    expect(bundleFileOf(`Error\n${frame(10, 'main.hbc')}`)).toBe('main.hbc')
    expect(bundleFileOf(`Error\n${frame(10, '/data/updates/0193/main.hbc')}`)).toBe('/data/updates/0193/main.hbc')
    expect(bundleFileOf(`Error\n${frame(10, 'app:///main.js')}`)).toBe('app:///main.js')
  })

  test('takes the first bytecode frame and skips InternalBytecode.js', () => {
    expect(bundleFileOf(`${frame(1, 'InternalBytecode.js')}\n${frame(2, 'a.hbc')}\n${frame(3, 'b.hbc')}`)).toBe('a.hbc')
  })

  test('is null without a bytecode frame, and for a value that is not text', () => {
    expect(bundleFileOf('Error: x\n    at f (/app/main.js:12:5)\n    at native (native)')).toBeNull()
    expect(bundleFileOf('')).toBeNull()
    expect(bundleFileOf(undefined)).toBeNull()
    expect(bundleFileOf(7)).toBeNull()
  })

  test('returns null instead of throwing', () => {
    const hostile = { split: () => Promise.reject(new Error('no')) }
    expect(bundleFileOf(hostile)).toBeNull()
  })
})

describe('framesOf', () => {
  test('skips frames from other files, InternalBytecode.js, real positions and native frames', () => {
    const stack = [
      'Error: x',
      frame(5, 'InternalBytecode.js'),
      frame(6, 'other.hbc'),
      '    at g (/app/main.js:12:5)',
      '    at native (native)',
      frame(7),
      frame(8),
    ].join('\n')
    expect(framesOf(errorWith(stack), 'main.hbc')).toEqual([7, 8])
  })

  test('keeps at most 8 frames, the first 8', () => {
    const stack = ['Error: x', ...Array.from({ length: 12 }, (_, i) => frame(100 + i))].join('\n')
    const frames = framesOf(errorWith(stack), 'main.hbc')
    expect(frames).toEqual([100, 101, 102, 103, 104, 105, 106, 107])
    expect(frames).toHaveLength(MAX_FRAMES)
  })

  test('a thrown string, number, null and undefined have no frames', () => {
    for (const thrown of ['x', 7, null, undefined, true]) expect(framesOf(thrown, 'main.hbc')).toEqual([])
  })

  test('an error whose stack is not a string has no frames', () => {
    expect(framesOf(errorWith(undefined), 'main.hbc')).toEqual([])
    expect(framesOf(errorWith(12), 'main.hbc')).toEqual([])
  })

  test('an error whose stack getter throws gives no frames and no throw', () => {
    const error = new Error('x')
    Object.defineProperty(error, 'stack', {
      get() {
        throw new Error('no stack for you')
      },
    })
    expect(() => framesOf(error, 'main.hbc')).not.toThrow()
    expect(framesOf(error, 'main.hbc')).toEqual([])
  })

  test('a frame with an offset the server would not read is not sent', () => {
    const stack = [frame(5), frame(2 ** 31), frame(99999999999), frame(2 ** 31 - 1)].join('\n')
    expect(framesOf(errorWith(stack), 'main.hbc')).toEqual([5, 2 ** 31 - 1])
  })

  test('reads frames of a stack with Windows line endings', () => {
    expect(framesOf(errorWith(`Error: x\r\n${frame(171)}\r\n`), 'main.hbc')).toEqual([171])
  })
})

/** The strings the server's tests record too (`packages/torq-server/test/error-groups.test.ts`, "the device's reasons"). */
const WORST_CASE = 'js_error@2147483647.2147483646.2147483645.2147483644.2147483643.2147483642.2147483641.2147483640'

describe('encodeFrames', () => {
  test('joins the offsets with dots', () => {
    expect(encodeFrames([3217, 3301])).toBe('js_error@3217.3301')
    expect(encodeFrames([9])).toBe('js_error@9')
  })

  test('the worst case is 8 ten-digit frames, 96 characters', () => {
    const frames = Array.from({ length: 8 }, (_, i) => 2147483647 - i)
    expect(encodeFrames(frames)).toBe(WORST_CASE)
    expect(WORST_CASE).toHaveLength(96)
  })

  test('never writes more than 8 frames', () => {
    expect(encodeFrames(Array.from({ length: 20 }, (_, i) => i)).split('.')).toHaveLength(8)
  })
})

describe('the server reads what the device writes', () => {
  /** The pattern the device Worker uses, taken from its source so a change there breaks this test. */
  async function serverPattern(): Promise<RegExp> {
    const source = await Bun.file(new URL('../../torq-server/src/error-groups.ts', import.meta.url)).text()
    const found = /^const REASON = \/(.+)\/$/m.exec(source)
    if (!found) throw new Error('the server no longer has `const REASON = /…/` in error-groups.ts')
    return new RegExp(found[1] as string)
  }

  test('every reason built from the shared stacks, and the worst case, matches', async () => {
    const pattern = await serverPattern()
    const reasons = [WORST_CASE]
    for (const vector of stacks) {
      const file = bundleFileOf(vector.stack)
      const frames = file === null ? [] : framesOf(errorWith(vector.stack), file)
      if (frames.length > 0) reasons.push(encodeFrames(frames))
    }
    expect(reasons).toContain('js_error@3930.3978.146')
    for (const reason of reasons) {
      const read = pattern.exec(reason)
      expect(read, reason).not.toBeNull()
      expect((read?.[1] as string).split('.').map(Number)).toEqual(
        reason.slice('js_error@'.length).split('.').map(Number),
      )
    }
  })

  test('a frame count or offset the server would refuse is never written', async () => {
    const pattern = await serverPattern()
    const stack = ['Error: x', ...Array.from({ length: 12 }, (_, i) => frame(2 ** 31 - 1 - i)), frame(2 ** 32)].join(
      '\n',
    )
    const reason = encodeFrames(framesOf(errorWith(stack), 'main.hbc'))
    expect(pattern.test(reason)).toBe(true)
  })
})
