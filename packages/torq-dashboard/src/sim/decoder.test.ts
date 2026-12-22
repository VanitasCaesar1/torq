import { describe, expect, test } from 'bun:test'
import { encodePicture, encodeSettings } from '../../../torq-cli/src/sim/host/protocol'
import { codecOf, openScreen, readFrame } from './decoder'

const config = new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x29, 0xaa, 0, 0, 0, 1, 0x68, 0xce])
const settings = { width: 720, height: 1520, config }
const picture = (key: boolean, ptsUs: number) => encodePicture({ key, ptsUs, data: new Uint8Array([1, 2]) }).buffer

function harness(supported = true) {
  const chunks: { type: string; timestamp: number; length: number }[] = []
  const events: string[] = []
  let queue = 0
  let error: () => void = () => undefined
  let output: (frame: { close: () => void }) => void = () => undefined
  let time = 0
  class Decoder {
    static isConfigSupported = async () => ({ supported })
    state = 'unconfigured'
    get decodeQueueSize() {
      return queue
    }
    constructor(init: { error: () => void; output: typeof output }) {
      error = init.error
      output = init.output
    }
    configure(given: { codec: string; optimizeForLatency: boolean }) {
      this.state = 'configured'
      events.push(`configure ${given.codec} ${given.optimizeForLatency}`)
    }
    decode(chunk: (typeof chunks)[number]) {
      chunks.push(chunk)
    }
    close() {
      this.state = 'closed'
    }
  }
  class Chunk {
    type: string
    timestamp: number
    length: number
    constructor(init: { type: string; timestamp: number; data: Uint8Array }) {
      this.type = init.type
      this.timestamp = init.timestamp
      this.length = init.data.length
    }
  }
  const screen = openScreen({
    Decoder: Decoder as unknown as typeof VideoDecoder,
    Chunk: Chunk as unknown as typeof EncodedVideoChunk,
    size: (w, h) => events.push(`size ${w}x${h}`),
    draw: () => undefined,
    cannot: () => events.push('cannot'),
    again: () => events.push('again'),
    now: () => time,
  })
  return {
    screen,
    chunks,
    events,
    behind: (n: number) => (queue = n),
    fail: () => error(),
    out: (frame: { close: () => void }) => output(frame),
    wait: (ms: number) => (time += ms),
  }
}

describe('the binary messages', () => {
  test('are read as the gate writes them', () => {
    const read = readFrame(encodeSettings(settings).buffer)
    expect(read).toEqual({ kind: 'settings', ...settings })
    expect(readFrame(picture(true, 12_345_678_901))).toMatchObject({
      kind: 'picture',
      key: true,
      ptsUs: 12_345_678_901,
    })
    expect(readFrame(new Uint8Array([3, 1]).buffer)).toBeNull()
  })

  test('name their codec in the SPS', () => {
    expect(codecOf(config)).toBe('avc1.42c029')
    expect(codecOf(new Uint8Array([0, 0, 1, 0x68]))).toBeNull()
  })
})

describe('the screen', () => {
  test('starts at a picture that stands alone, with the settings in front of it', async () => {
    const { screen, chunks, events } = harness()
    screen.feed(encodeSettings(settings).buffer)
    // It waits while the browser is asked about the codec.
    screen.feed(picture(false, 1))
    screen.feed(picture(true, 2))
    screen.feed(picture(false, 3))
    await Bun.sleep(0)
    expect(events).toEqual(['size 720x1520', 'configure avc1.42c029 true'])
    expect(chunks.map(({ type, timestamp, length }) => [type, timestamp, length])).toEqual([
      ['key', 2, config.length + 2],
      ['delta', 3, 2],
    ])
  })

  test('skips what waits only when a newer picture that stands alone has come', async () => {
    const { screen, events, behind } = harness()
    screen.feed(encodeSettings(settings).buffer)
    await Bun.sleep(0)
    screen.feed(picture(true, 1))
    behind(5)
    screen.feed(picture(false, 2))
    expect(events.length).toBe(2)
    screen.feed(picture(true, 3))
    expect(events.length).toBe(3)
  })

  test('says when the browser cannot show the stream', async () => {
    const refused = harness(false)
    refused.screen.feed(encodeSettings(settings).buffer)
    await Bun.sleep(0)
    expect(refused.events).toEqual(['cannot'])
  })

  test('connects again after a failure, and gives up at a second one within a minute', async () => {
    const { screen, events, fail, wait } = harness()
    const start = async (): Promise<void> => {
      screen.feed(encodeSettings(settings).buffer)
      await Bun.sleep(0)
    }
    await start()
    fail()
    expect(events.at(-1)).toBe('again')
    // A minute later a failure is a first one again.
    await start()
    wait(60_000)
    fail()
    expect(events.filter((event) => event === 'again').length).toBe(2)
    await start()
    wait(59_999)
    fail()
    expect(events.at(-1)).toBe('cannot')
  })

  test('closes every picture once it is drawn', async () => {
    const { screen, out } = harness()
    screen.feed(encodeSettings(settings).buffer)
    await Bun.sleep(0)
    let closed = 0
    out({ close: () => closed++ })
    expect(closed).toBe(1)
  })

  test('takes only the newest settings when more come while it asks', async () => {
    const { screen, events } = harness()
    screen.feed(encodeSettings(settings).buffer)
    screen.feed(encodeSettings({ ...settings, width: 1520, height: 720 }).buffer)
    await Bun.sleep(0)
    expect(events).toEqual(['size 1520x720', 'configure avc1.42c029 true'])
  })
})
