import { expect, test } from 'bun:test'
import { firstDifference } from '../src/bundle/compare'

test('firstDifference names the first differing offset', () => {
  expect(firstDifference(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(-1)
  expect(firstDifference(new Uint8Array([1, 2, 3]), new Uint8Array([1, 9, 3]))).toBe(1)
  expect(firstDifference(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(2)
})
