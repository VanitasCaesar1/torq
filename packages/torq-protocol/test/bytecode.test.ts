import { describe, expect, test } from 'bun:test'
import { HERMES_MAGIC, hermesSourceHash } from '../src/bytecode'

const file = (hash: number, tail: number[]) =>
  new Uint8Array([...HERMES_MAGIC, 96, 0, 0, 0, ...new Array<number>(20).fill(hash), 9, 0, 0, 0, ...tail])

describe('hermesSourceHash', () => {
  test('reads bytes 12 to 32 as hex, whatever follows', () => {
    expect(hermesSourceHash(file(0xab, [1, 2]))).toBe('ab'.repeat(20))
    expect(hermesSourceHash(file(0xab, [7, 7, 7, 7, 7]))).toBe('ab'.repeat(20))
    expect(hermesSourceHash(file(0xcd, [1, 2]))).toBe('cd'.repeat(20))
  })

  test('is null for a file that is too short or has no magic', () => {
    expect(hermesSourceHash(file(1, []).subarray(0, 31))).toBeNull()
    expect(hermesSourceHash(new Uint8Array(40))).toBeNull()
    expect(hermesSourceHash(new TextEncoder().encode('var a = 1; '.repeat(10)))).toBeNull()
  })
})
