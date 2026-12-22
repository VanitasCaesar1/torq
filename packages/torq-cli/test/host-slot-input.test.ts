import { describe, expect, test } from 'bun:test'
import type { Input } from '../src/sim/host/protocol'
import { SlotInput, type Target } from '../src/sim/host/slot/input'
import { FakeAndroid } from './sim-android-fake'

function made() {
  const android = new FakeAndroid()
  const log: string[] = []
  let up = true
  const written: Uint8Array[] = []
  const write = (message: Uint8Array): void => {
    written.push(message)
    android.write(message)
  }
  const input = new SlotInput((): Target | null => (up ? { width: 100, height: 200, write } : null), {
    timers: android.timers,
    log: (line) => log.push(line),
  })
  android.onAck = (sequence) => input.acked(sequence)
  const text = (value: string): void => input.apply({ t: 'text', text: value })
  const key = (value: 'enter' | 'backspace'): void => input.apply({ t: 'key', key: value })
  const touch = (phase: 'down' | 'move' | 'up', x = 0.5): void =>
    input.apply({ t: 'touch', phase, id: 0, x, y: 0.5 } satisfies Input)
  /** A person types, one character every `ms`. */
  const types = (value: string, ms: number): void => {
    for (const letter of value) {
      text(letter)
      android.pass(ms)
    }
  }
  const stream = (is: boolean): void => void (up = is)
  return { android, input, log, written, text, key, touch, types, stream }
}

const SENTENCE = 'The quick brown fox jumps over the lazy dog, 0123456789 times. '
const long = (length: number): string => SENTENCE.repeat(20).slice(0, length)

describe('text that goes by the clipboard', () => {
  test.each([0, 50, 100, 200, 400])('arrives as it was typed, at %d ms a key', (ms) => {
    for (const typed of ['éüñ你好₹😀abçd', 'नमस्ते दुनिया']) {
      const { android, types } = made()
      types(typed, ms)
      android.pass(10_000)
      expect(android.field).toBe(typed)
    }
  })

  test('merges what comes while a paste is pending into the next one', () => {
    const { android, text } = made()
    for (const letter of 'éüñ你') text(letter)
    android.pass(10_000)
    expect(android.pasted).toEqual(['é', 'üñ你'])
  })

  test.each([290, 700])('a paste of %d ASCII characters arrives whole', (length) => {
    const { android, text } = made()
    const whole = long(length)
    // As the page cuts it.
    for (let at = 0; at < whole.length; at += 300) text(whole.slice(at, at + 300))
    android.pass(60_000)
    expect(android.field).toBe(whole)
  })

  test('a paste of many short lines arrives whole', () => {
    const { android, text, key } = made()
    const lines = Array.from({ length: 40 }, (_, n) => `line ${n} of the list`)
    for (const line of lines) {
      text(line)
      key('enter')
    }
    android.pass(200_000)
    expect(android.field).toBe(lines.map((line) => `${line}\n`).join(''))
  })

  test('a slow app still reads the right clipboard after what was typed before it', () => {
    const { android, text } = made()
    text('twenty characters!!!')
    text('é')
    android.pass(50)
    text('ü')
    android.pass(10_000)
    expect(android.field).toBe('twenty characters!!!éü')
  })

  test('goes on without an answer of the server, after a while', () => {
    const { android, text } = made()
    android.answers = false
    text('é')
    text('ü')
    android.pass(1999)
    expect(android.pasted).toEqual(['é'])
    android.pass(1)
    expect(android.pasted).toEqual(['é', 'ü'])
  })

  test('the next paste waits 600 ms after the answer', () => {
    const { android, text } = made()
    text('é')
    text('ü')
    android.pass(604)
    expect(android.pasted).toEqual(['é'])
    android.pass(1)
    expect(android.pasted).toEqual(['é', 'ü'])
  })
})

describe('what comes after text', () => {
  test('a single key is sent at once while nothing waits', () => {
    const { written, text, key, touch } = made()
    text('a')
    key('enter')
    touch('down')
    // The text, the key down and up, the finger.
    expect(written.length).toBe(4)
  })

  test('keys and a tap wait their turn', () => {
    const { android, written, text, key, touch } = made()
    text('é')
    text('ü')
    key('backspace')
    text('ö')
    key('enter')
    touch('down')
    touch('up')
    expect(written.length).toBe(1)
    android.pass(10_000)
    expect(android.field).toBe('éö\n[tap]')
  })

  test('a finger that was down already is not held back', () => {
    const { written, text, touch } = made()
    touch('down')
    text('é')
    touch('move', 0.6)
    touch('up', 0.6)
    expect(written.length).toBe(4)
  })

  test('a finger that went down in its turn keeps the order of what still waits of it', () => {
    const { android, written, text, touch } = made()
    text('é')
    touch('down')
    text('ü')
    touch('up')
    android.pass(700)
    // The finger is down and its end still waits behind the second paste: the next touch waits after it.
    touch('down')
    touch('up')
    android.pass(10_000)
    expect(written.map((message) => [message[0], message[1]])).toEqual([
      [9, 0],
      [2, 0],
      [9, 0],
      [2, 1],
      [2, 0],
      [2, 1],
    ])
  })

  test('a waiting finger keeps its last move only, and is lifted', () => {
    const { android, written, text, touch } = made()
    text('é')
    touch('down')
    for (let x = 1; x <= 500; x++) touch('move', x / 1000)
    touch('up')
    android.pass(10_000)
    expect(written.map((message) => [message[0], message[1]])).toEqual([
      [9, 0],
      [2, 0],
      [2, 2],
      [2, 1],
    ])
  })
})

describe('what waits and is not sent', () => {
  test('is dropped when control changes hands or the stream starts again, and said in the log', () => {
    const { android, input, log, text, key } = made()
    text('é')
    text('secret')
    key('enter')
    input.lift()
    android.pass(10_000)
    expect(android.field).toBe('é')
    expect(log).toEqual(['Input that waited behind a paste was not sent'])
    expect(log.join()).not.toContain('secret')
  })

  test('the next person’s paste still waits for the one that was sent', () => {
    const { android, input, text } = made()
    text('é')
    input.lift()
    text('ü')
    android.pass(10_000)
    expect(android.field).toBe('éü')
  })

  test('is dropped when there is no stream any more', () => {
    const { android, log, text, stream } = made()
    text('é')
    text('ü')
    stream(false)
    android.pass(10_000)
    stream(true)
    text('ö')
    android.pass(10_000)
    expect(android.field).toBe('éö')
    expect(log).toEqual(['Input that waited behind a paste was not sent'])
  })

  test('past 20,000 characters nothing more is taken until the queue is empty, so no Enter sends half a text', () => {
    const { android, log, text, key } = made()
    text('é')
    for (let n = 0; n < 67; n++) text('a'.repeat(300))
    key('enter')
    text('b')
    android.pass(60_000)
    expect(android.field).toBe(`é${'a'.repeat(19_800)}`)
    expect(log).toEqual(['Too much input waits behind a paste: what came after it was not sent'])
  })

  test('nothing is sent once it is closed', () => {
    const { android, input, written, text } = made()
    text('é')
    text('ü')
    input.close()
    android.pass(10_000)
    expect(written.length).toBe(1)
  })
})
