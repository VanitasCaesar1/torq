import { describe, expect, test } from 'bun:test'
import { LIMITS, parsePageMessage, type PageMessage } from '../../../torq-cli/src/sim/host/protocol'
import { KEPT, keyInput, openFingers, spotOf, typed, TYPED_LENGTH, wheelSteps } from './input'

const key = (value: string, held: Partial<Record<'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey', boolean>> = {}) =>
  keyInput({ key: value, ctrlKey: false, metaKey: false, altKey: false, ...held })

describe('what a person does', () => {
  test('is measured from 0 to 1 on the screen', () => {
    const box = { left: 10, top: 20, width: 100, height: 200 }
    expect(spotOf(box, 60, 70)).toEqual({ x: 0.5, y: 0.25 })
    expect(spotOf(box, 0, 999)).toEqual({ x: 0, y: 1 })
  })

  test('counts 100 pixels of the wheel as one step, up to 16', () => {
    expect(wheelSteps(0, 250, 0)).toEqual({ dx: 0, dy: 2.5 })
    expect(wheelSteps(-9999, 3, 1)).toEqual({ dx: -16, dy: 0.99 })
  })

  test('sends keys to the sim, and leaves Escape and the shortcuts to the browser', () => {
    expect(key('Enter')).toEqual({ t: 'key', key: 'enter' })
    expect(key('ArrowUp')).toEqual({ t: 'key', key: 'up' })
    expect(key('é')).toEqual({ t: 'text', text: 'é' })
    expect(key('@', { ctrlKey: true, altKey: true })).toEqual({ t: 'text', text: '@' })
    for (const left of [
      key('Escape'),
      key('Shift'),
      key('F5'),
      key('r', { metaKey: true }),
      key('l', { ctrlKey: true }),
    ])
      expect(left).toBeNull()
    expect(TYPED_LENGTH).toBe(LIMITS.typedLength)
  })

  test('leaves Shift and Tab, and Alt with a letter, to the browser', () => {
    expect([key('Tab', { shiftKey: true }), key('d', { altKey: true })]).toEqual([null, null])
    expect(key('Tab')).toEqual({ t: 'key', key: 'tab' })
    // A Mac's Option types characters of its own.
    expect(key('∂', { altKey: true })).toEqual({ t: 'text', text: '∂' })
  })

  test('turns what the typing field holds into messages the gate takes', () => {
    expect(typed('')).toEqual([{ t: 'key', key: 'backspace' }])
    expect(typed(`${KEPT}नमस्ते`)).toEqual([{ t: 'text', text: 'नमस्ते' }])
    // Typed over the whole field, the kept character is gone.
    expect(typed('x')).toEqual([{ t: 'text', text: 'x' }])
    expect(typed(`${KEPT}a\r\nb`)).toEqual([
      { t: 'text', text: 'a' },
      { t: 'key', key: 'enter' },
      { t: 'text', text: 'b' },
    ])
    // On a phone a paste is one text, whose new lines press nothing: an Enter for each would send a message for each.
    expect(typed(`${KEPT}a\r\nb\n`, true)).toEqual([{ t: 'text', text: 'a\nb\n' }])
    const long = typed(`${KEPT}${'a'.repeat(299)}😀${'b'.repeat(100)}`)
    expect(long.map((message) => (message.t === 'text' ? message.text.length : 0))).toEqual([299, 102])
    for (const message of long) expect(parsePageMessage(JSON.stringify(message))).toEqual(message)
  })

  test('follows two fingers, with one move for each drawn frame, in messages the gate takes', () => {
    const sent: PageMessage[] = []
    let drawn: () => void = () => undefined
    const fingers = openFingers(
      (message) => sent.push(message),
      (run) => (drawn = run),
    )
    fingers.down(7, { x: 0.1, y: 0.1 })
    fingers.down(9, { x: 0.9, y: 0.9 })
    fingers.down(11, { x: 0.5, y: 0.5 })
    fingers.move(7, { x: 0.2, y: 0.2 })
    fingers.move(7, { x: 0.3, y: 0.3 })
    fingers.scroll({ x: 0.5, y: 0.5 }, { dx: 0, dy: 9 })
    fingers.scroll({ x: 0.5, y: 0.5 }, { dx: 0, dy: 9 })
    drawn()
    fingers.move(9, { x: 0.8, y: 0.8 })
    // The last move goes before the finger lifts.
    fingers.up(9)
    expect(sent).toEqual([
      { t: 'touch', phase: 'down', id: 0, x: 0.1, y: 0.1 },
      { t: 'touch', phase: 'down', id: 1, x: 0.9, y: 0.9 },
      { t: 'touch', phase: 'move', id: 0, x: 0.3, y: 0.3 },
      { t: 'scroll', x: 0.5, y: 0.5, dx: 0, dy: 16 },
      { t: 'touch', phase: 'move', id: 1, x: 0.8, y: 0.8 },
      { t: 'touch', phase: 'up', id: 1, x: 0.8, y: 0.8 },
    ])
    for (const message of sent) expect(parsePageMessage(JSON.stringify(message))).toEqual(message)
    fingers.forget()
    fingers.up(7)
    expect(sent.length).toBe(6)
  })
})
