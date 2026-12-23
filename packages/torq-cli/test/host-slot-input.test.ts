import { describe, expect, test } from 'bun:test'
import type { Input } from '../src/sim/host/protocol'
import { SlotInput, type Target } from '../src/sim/host/slot/input'
import { PastePreview } from '../src/sim/host/slot/preview'
import { FakeAndroid } from './sim-android-fake'

function made() {
  const android = new FakeAndroid()
  const log: string[] = []
  const told: string[] = []
  let up = true
  /** All but the paste key and the question for the clipboard, which follow each clipboard that is set. */
  const written: Uint8Array[] = []
  const write = (message: Uint8Array): void => {
    if (message[0] !== 8 && !(message[0] === 0 && message[4] === 1 && message[5] === 23)) written.push(message)
    android.write(message)
  }
  const input = new SlotInput((): Target | null => (up ? { width: 100, height: 200, write } : null), {
    timers: android.timers,
    log: (line) => log.push(line),
    dropped: (why) => told.push(why),
  })
  android.onAnswer = (answer) => input.answered(answer)
  const text = (value: string): void => input.apply({ t: 'text', text: value })
  const key = (value: 'enter' | 'backspace'): void => input.apply({ t: 'key', key: value })
  const touch = (phase: 'down' | 'move' | 'up', x = 0.5): void =>
    input.apply({ t: 'touch', phase, id: 0, x, y: 0.5 } satisfies Input)
  const wheel = (dy: number): void => input.apply({ t: 'scroll', x: 0.5, y: 0.5, dx: 0, dy })
  /** A person types, one character every `ms`. */
  const types = (value: string, ms: number): void => {
    for (const letter of value) {
      text(letter)
      android.pass(ms)
    }
  }
  const stream = (is: boolean): void => void (up = is)
  return { android, input, log, told, written, text, key, touch, wheel, types, stream }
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

  test.each([19, 20, 21, 100])('%d ASCII characters that were typed at once arrive whole', (length) => {
    const { android, types } = made()
    types(long(length), 0)
    android.pass(60_000)
    expect(android.field).toBe(long(length))
  })

  test('an app that takes much longer than the slot thinks reads each text', () => {
    const { android, text, key } = made()
    android.pasteMs = 5000
    for (const line of ['é', 'ü', 'ö']) {
      text(line)
      key('enter')
    }
    android.pass(60_000)
    expect(android.field).toBe('é\nü\nö\n')
  })

  test('an app that reads the clipboard only after the paste key reads the right one', () => {
    const { android, text } = made()
    android.lateMs = 500
    text('é')
    text('ü')
    android.pass(10_000)
    expect(android.field).toBe('éü')
  })

  test('a web view that hears late of a new clipboard does not paste the one before again', () => {
    const { android, text, key } = made()
    android.pasteMs = 5
    android.toldMs = 90
    for (const line of ['é', 'ü', 'ö']) {
      text(line)
      key('enter')
    }
    android.pass(60_000)
    expect(android.field).toBe('é\nü\nö\n')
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

  test('a paste behind many keys is not replaced before the app gets to it', () => {
    const { android, text, key } = made()
    text('a'.repeat(20))
    android.pass(3600)
    for (let n = 0; n < 20; n++) key('backspace')
    text('é')
    text('ü')
    android.pass(10_000)
    expect(android.field).toBe('éü')
  })

  test('a paste with new lines goes as one', () => {
    const { android, text } = made()
    text('one\ntwo')
    android.pass(10_000)
    expect(android.pasted).toEqual(['one\ntwo'])
  })

  test('goes on without an answer of the server, after a while', () => {
    const { android, text } = made()
    android.answers = false
    text('é')
    text('ü')
    // The key of the first goes after 12 seconds, and the second text 12 seconds after that.
    android.pass(23_999)
    expect(android.pasted).toEqual(['é'])
    expect(android.field).toBe('é')
    android.pass(1)
    expect(android.pasted).toEqual(['é', 'ü'])
  })

  test.each([20, 400, 3000])('the next paste waits for an app that takes %d ms, and then 600 ms', (pasteMs) => {
    const { android, text } = made()
    android.pasteMs = pasteMs
    text('é')
    text('ü')
    // The server takes 5 ms to say that the clipboard is set, and as long to say that the app is done.
    android.pass(5 + 100 + pasteMs + 5 + 599)
    expect(android.pasted).toEqual(['é'])
    android.pass(1)
    expect(android.pasted).toEqual(['é', 'ü'])
  })

  test('a late answer to the paste before does not let the next one follow', () => {
    const { android, input, text } = made()
    android.answers = false
    text('é')
    text('ü')
    android.pass(24_000)
    text('ö')
    input.answered({ t: 'clipboard' })
    input.answered({ t: 'set', sequence: 1n })
    input.answered({ t: 'clipboard' })
    android.pass(1000)
    expect(android.pasted).toEqual(['é', 'ü'])
    input.answered({ t: 'set', sequence: 2n })
    // Its key is not pressed yet, so this one is late too.
    input.answered({ t: 'clipboard' })
    android.pass(1000)
    expect(android.pasted).toEqual(['é', 'ü'])
    input.answered({ t: 'clipboard' })
    android.pass(1000)
    expect(android.pasted).toEqual(['é', 'ü', 'ö'])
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

describe('the wheel while a paste is pending', () => {
  test('is one step of the queue, and leaves room for what is typed after it', () => {
    const { android, written, told, text, wheel } = made()
    text('é')
    for (let n = 0; n < 400; n++) wheel(1)
    text('ü')
    android.pass(10_000)
    expect(android.field).toBe('éü')
    expect(told).toEqual([])
    // The two pastes, and one scroll as far as one goes: 16 steps down.
    expect(written.map((message) => message[0])).toEqual([9, 3, 9])
    const scroll = written[1] as Uint8Array
    expect(new DataView(scroll.buffer).getInt16(15)).toBe(-0x8000)
  })

  test('keeps its place between texts', () => {
    const { android, written, text, wheel } = made()
    text('é')
    wheel(1)
    text('ü')
    wheel(-2)
    android.pass(10_000)
    expect(written.map((message) => message[0])).toEqual([9, 3, 9, 3])
  })
})

describe('what waits and is not sent', () => {
  test('is dropped when control changes hands, and said in the log and to nobody else', () => {
    const { android, input, log, told, text, key } = made()
    text('é')
    android.pass(200)
    text('secret')
    key('enter')
    input.lift()
    android.pass(10_000)
    expect(android.field).toBe('é')
    expect(log).toEqual(['Input that waited behind a paste was not sent'])
    expect(log.join()).not.toContain('secret')
    expect(told).toEqual([])
  })

  test('a paste whose key is not pressed yet is dropped too, and holds nobody up', () => {
    const { android, input, log, told, text } = made()
    text('sécret')
    android.pass(50)
    input.lift()
    expect(log).toEqual(['Input that waited behind a paste was not sent'])
    text('ü')
    android.pass(10_000)
    expect(android.field).toBe('ü')
    expect(told).toEqual([])
    // The same person is told when the stream starts again in that moment, or is gone.
    text('ö')
    input.restarted()
    expect(told).toEqual(['lost'])
    android.pass(10_000)
    expect(android.field).toBe('ü')
  })

  test('is dropped when the stream starts again, and the person who drives is told', () => {
    const { android, input, told, written, text } = made()
    text('é')
    android.pass(200)
    input.restarted()
    expect(told).toEqual([])
    // The answer to that one went with the stream. The new one is asked, and the next paste waits for its answer.
    text('ü')
    expect(written.map((message) => message[0])).toEqual([9])
    android.pass(2000)
    expect(written.map((message) => message[0])).toEqual([9, 9])
    text('ö')
    input.restarted()
    android.pass(20_000)
    expect(android.pasted).toEqual(['é', 'ü'])
    expect(told).toEqual(['lost'])
  })

  test('a paste whose key still waits in Android as the stream starts again is not replaced', () => {
    const { android, input, text } = made()
    android.pasteMs = 3000
    text('é')
    android.pass(200)
    android.newServer()
    input.restarted()
    text('ü')
    android.pass(20_000)
    expect(android.field).toBe('éü')
  })

  test('the next person’s paste still waits for the one that was sent', () => {
    const { android, input, text } = made()
    text('é')
    android.pass(200)
    input.lift()
    text('ü')
    android.pass(10_000)
    expect(android.field).toBe('éü')
  })

  test('is dropped when there is no stream any more', () => {
    const { android, log, told, text, touch, stream } = made()
    text('é')
    android.pass(200)
    text('ü')
    stream(false)
    android.pass(10_000)
    stream(true)
    text('ö')
    android.pass(10_000)
    expect(android.field).toBe('éö')
    expect(log).toEqual(['Input that waited behind a paste was not sent'])
    expect(told).toEqual(['lost'])
    // Text that comes without a stream is told too, and a finger is not.
    stream(false)
    text('ä')
    touch('down')
    expect(told).toEqual(['lost', 'lost'])
  })

  test('past 20,000 characters nothing more is taken until the queue is empty, so no Enter sends half a text', () => {
    const { android, log, told, text, key } = made()
    text('é')
    for (let n = 0; n < 167; n++) text('a'.repeat(300))
    key('enter')
    text('b')
    // At once, while the person still knows what they pasted, and once.
    expect(told).toEqual(['too_much'])
    android.pass(60_000)
    expect(android.field).toBe(`é${'a'.repeat(19_800)}`)
    expect(log).toEqual(['Too much input waits behind a paste: what came after it was not sent'])
    text('c')
    android.pass(10_000)
    expect(android.field.at(-1)).toBe('c')
    expect(told.length).toBe(1)
  })

  /** 60,000 characters as the page cuts them, no two of them alike within 20,000, and Enter. */
  const huge = Array.from({ length: 60_000 }, (_, n) => String.fromCharCode(0x4e00 + (n % 20_000))).join('')
  const sendsHuge = ({ android, text, key }: ReturnType<typeof made>, ms: number): void => {
    for (let at = 0; at < huge.length; at += 300) {
      text(huge.slice(at, at + 300))
      android.pass(ms)
    }
    key('enter')
    android.pass(60_000)
  }

  test.each([0, 1, 7.5, 8, 8.8])('of a paste that is too long only the start arrives, %d ms between pieces', (ms) => {
    const sim = made()
    sendsHuge(sim, ms)
    const held = sim.android.field
    expect(held.length).toBeGreaterThan(10_000)
    expect(held).toBe(huge.slice(0, held.length))
    expect(held.length).toBeLessThan(huge.length)
    expect(sim.told).toEqual(['too_much'])
    sim.text('ok')
    sim.key('enter')
    sim.android.pass(10_000)
    expect(sim.android.field).toBe(`${held}ok\n`)
  })

  test('over a link so slow that the sim keeps up, all of it arrives', () => {
    const sim = made()
    sendsHuge(sim, 40)
    expect(sim.android.field).toBe(`${huge}\n`)
    expect(sim.told).toEqual([])
  })

  test('after a paste that was too long a tap passes at once, and typing after a second however fast it is', () => {
    const { android, text, key, touch } = made()
    text('é')
    for (let n = 0; n < 100; n++) text('a'.repeat(300))
    // The last piece of it was refused now. An app that is quick is done with the rest within the second.
    android.pasteMs = 1
    let last = 0
    while (android.field.length < 1000 && android.now < 20_000) {
      text('b'.repeat(300))
      last = android.now
      android.pass(50)
    }
    android.pass(750)
    const held = android.field
    expect(held).toMatch(/^éa+$/)
    touch('down')
    touch('up')
    key('enter')
    for (let at = android.now; at < last + 1500; at += 50) {
      text('c')
      android.pass(50)
    }
    android.pass(5000)
    expect(android.field).toMatch(new RegExp(`^${held}\\[tap\\]c+$`))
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

describe('what Android shows of a paste', () => {
  /** A slot whose commands on the sim take `ms`, with what was shown and hidden, and pasted, in its order. */
  function shown(ms: number, works = true) {
    const android = new FakeAndroid()
    const did: string[] = []
    const log: string[] = []
    const run = (command: string): Promise<boolean> => {
      did.push(command.includes('ignore') ? 'hide' : command.includes('allow') ? 'show' : command)
      return new Promise((done) => android.timers.after(ms, () => done(works)))
    }
    const write = (message: Uint8Array): void => {
      if (message[0] === 1 || message[0] === 9) did.push(message[0] === 9 ? 'paste' : 'type')
      android.write(message)
    }
    const input = new SlotInput((): Target => ({ width: 100, height: 200, write }), {
      timers: android.timers,
      preview: new PastePreview(run, android.timers, (line) => log.push(line)),
    })
    android.onAnswer = (answer) => input.answered(answer)
    /** In small steps, because what a command is waited for with runs between two timers. */
    const pass = async (all: number): Promise<void> => {
      for (let at = 0; at < all; at += 50) {
        android.pass(50)
        for (let turn = 0; turn < 10; turn++) await Promise.resolve()
      }
    }
    return { android, input, did, log, pass, text: (text: string) => input.apply({ t: 'text', text }) }
  }

  test('is hidden before a paste goes, stays so for the next ones, and comes back 3 seconds after', async () => {
    const { android, did, pass, text } = shown(200)
    text('é')
    text('ü')
    await pass(100)
    expect(did).toEqual(['hide'])
    await pass(3000)
    text('ö')
    await pass(2000)
    expect(did).toEqual(['hide', 'paste', 'paste'])
    await pass(4000)
    expect(did).toEqual(['hide', 'paste', 'paste', 'show'])
    expect(android.field).toBe('éüö')
    text('ä')
    await pass(8000)
    expect(did.slice(4)).toEqual(['hide', 'paste', 'show'])
  })

  test('is left alone by text that is typed', async () => {
    const { did, pass, text } = shown(200)
    text('abc')
    await pass(5000)
    expect(did).toEqual(['type'])
  })

  test('a paste that waits for it is dropped with the rest when control changes hands', async () => {
    const { android, input, did, pass, text } = shown(200)
    text('secré')
    input.lift()
    text('ü')
    await pass(8000)
    expect(android.pasted).toEqual(['ü'])
    expect(did).toEqual(['hide', 'paste', 'show'])
  })

  test('a stream that starts again while it is being hidden lets nobody pass', async () => {
    const { android, input, did, pass, text } = shown(200)
    text('é')
    input.restarted()
    text('ü')
    text('ö')
    await pass(8000)
    expect(android.field).toBe('üö')
    expect(did).toEqual(['hide', 'paste', 'show'])
  })

  test('comes back when the stream starts again while it is being hidden, and nothing more is pasted', async () => {
    const { input, did, pass, text } = shown(200)
    text('é')
    await pass(50)
    input.restarted()
    await pass(8000)
    expect(did).toEqual(['hide', 'show'])
  })

  test('that can not be hidden holds no paste up, and is said in the log', async () => {
    const { android, log, pass, text } = shown(200, false)
    text('é')
    await pass(2000)
    expect(android.field).toBe('é')
    expect(log).toEqual(['Android may show what is pasted: the sim did not take the command'])
  })

  test('nothing is pasted once it is closed', async () => {
    const { input, did, pass, text } = shown(200)
    text('é')
    input.close()
    await pass(8000)
    expect(did).toEqual(['hide'])
  })
})
