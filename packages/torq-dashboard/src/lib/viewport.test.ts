import { describe, expect, test } from 'bun:test'
import { keyboardInset } from './viewport'

describe('keyboardInset', () => {
  test('is 0 with no keyboard', () => {
    expect(keyboardInset({ layoutHeight: 812, height: 812, offsetTop: 0, scale: 1 })).toBe(0)
  })

  test('is the part of the layout viewport the visual viewport no longer covers', () => {
    expect(keyboardInset({ layoutHeight: 812, height: 508, offsetTop: 0, scale: 1 })).toBe(304)
  })

  test('takes the visual viewport’s scroll into account', () => {
    // The page scrolled the focused input into view: the visual viewport moved down 120 px.
    expect(keyboardInset({ layoutHeight: 812, height: 508, offsetTop: 120, scale: 1 })).toBe(184)
  })

  test('a pinch zoom is not a keyboard', () => {
    expect(keyboardInset({ layoutHeight: 812, height: 406, offsetTop: 0, scale: 2 })).toBe(0)
  })

  test('sub-pixel differences are not a keyboard', () => {
    expect(keyboardInset({ layoutHeight: 812, height: 811.5, offsetTop: 0, scale: 1 })).toBe(0)
  })
})
