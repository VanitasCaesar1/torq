// The parts of a slot that a person's input and pictures go through, with a simulated stream.
import { describe, expect, test } from 'bun:test'
import { Adb, type AdbRunner } from '../src/sim/adb'
import { decodePicture, decodeSettings, LIMITS, type Input, type SettingInput } from '../src/sim/host/protocol'
import { SlotInput, type Target } from '../src/sim/host/slot/input'
import { LIVE_ENCODER, Screen } from '../src/sim/host/slot/screen'
import { settingsQueue } from '../src/sim/host/slot/settings'
import { ENCODER } from '../src/sim/record'
import { askClipboardMessage, clipboardMessage, textMessage } from '../src/sim/scrcpy/control'
import { config, FakeStreams, picture, session } from './host-video-fake'

// ---- Input --------------------------------------------------------------------------------------------------------

function sim() {
  const written: Uint8Array[] = []
  const made = { width: 500, height: 1000, gone: false, written }
  const input = new SlotInput((): Target | null =>
    made.gone ? null : { width: made.width, height: made.height, write: (message) => void written.push(message) },
  )
  /** The touches written since the last look. */
  const touches = () =>
    written.splice(0).map((bytes) => {
      const view = new DataView(bytes.buffer)
      return {
        action: view.getUint8(1),
        id: Number(view.getBigUint64(2)),
        x: view.getInt32(10),
        y: view.getInt32(14),
        width: view.getUint16(18),
        height: view.getUint16(20),
        pressure: view.getUint16(22),
      }
    })
  const touch = (phase: 'down' | 'move' | 'up', id: number, x: number, y: number) =>
    input.apply({ t: 'touch', phase, id, x, y })
  return Object.assign(made, { input, touches, touch })
}

describe('input', () => {
  test('a finger goes down, moves and is lifted where it last was', () => {
    const made = sim()
    made.touch('down', 1, 0.1, 0.2)
    made.touch('move', 1, 1, 1)
    made.input.lift()
    made.input.lift()
    const size = { id: 1, width: 500, height: 1000 }
    expect(made.touches()).toEqual([
      { ...size, action: 0, x: 50, y: 200, pressure: 0xffff },
      // The last picture point is one before the size.
      { ...size, action: 2, x: 499, y: 999, pressure: 0xffff },
      { ...size, action: 1, x: 499, y: 999, pressure: 0 },
    ])
  })

  test('two fingers, and a move or an up without a down', () => {
    const made = sim()
    made.touch('move', 3, 0.5, 0.5)
    made.touch('up', 3, 0.5, 0.5)
    expect(made.touches()).toEqual([])
    made.touch('down', 0, 0.2, 0.2)
    made.touch('down', 1, 0.8, 0.8)
    made.touch('up', 0, 0.2, 0.2)
    made.touch('move', 0, 0.3, 0.3)
    made.input.lift()
    expect(made.touches().map(({ action, id }) => [action, id])).toEqual([
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1],
    ])
  })

  test('uses the size of the pictures now, and keeps the fingers while there is no stream', () => {
    const made = sim()
    made.touch('down', 1, 0.5, 0.5)
    made.gone = true
    made.touch('down', 2, 0.5, 0.5)
    made.input.lift()
    Object.assign(made, { gone: false, width: 1000, height: 500 })
    made.input.lift()
    expect(made.touches().map(({ action, id, x, y, width }) => [action, id, x, y, width])).toEqual([
      [0, 1, 250, 500, 500],
      [1, 1, 500, 250, 1000],
    ])
  })

  test('a scroll down on the page is a negative step on Android', () => {
    const made = sim()
    made.input.apply({ t: 'scroll', x: 0.5, y: 0.5, dx: 1, dy: 1 })
    const view = new DataView(made.written[0]!.buffer)
    expect([view.getInt16(13), view.getInt16(15)]).toEqual([0x800, -0x800])
  })

  test('a key goes down and up', () => {
    const made = sim()
    made.input.apply({ t: 'key', key: 'back' })
    expect(made.written.map((bytes) => [bytes[0], bytes[1], bytes[5]])).toEqual([
      [0, 0, 4],
      [0, 1, 4],
    ])
  })

  test('types plain text and pastes anything else', () => {
    const made = sim()
    const texts = ['hello', 'नमस्ते', 'ok 👍', 'two\nlines']
    for (const text of texts) made.input.apply({ t: 'text', text } satisfies Input)
    expect(made.written).toEqual([
      textMessage('hello'),
      clipboardMessage({ sequence: 1n, paste: true, text: 'नमस्ते' }),
      askClipboardMessage(),
    ])
    // The other two wait for the app to read that one.
    made.input.close()
  })
})

// ---- Settings -----------------------------------------------------------------------------------------------------

test('settings reach the sim one at a time, in their order, and one that fails stops nothing', async () => {
  const commands: string[] = []
  const lines: string[] = []
  let running = 0
  let most = 0
  const run: AdbRunner = async (args) => {
    most = Math.max(most, ++running)
    await Bun.sleep(1)
    running--
    const command = args.at(-1) as string
    commands.push(command)
    return { code: command.includes('uimode night yes') ? 1 : 0, stdout: new Uint8Array(), stderr: 'no' }
  }
  const set = settingsQueue(new Adb('emulator-5554', run), (line) => lines.push(line))
  const changes: SettingInput[] = [
    { t: 'setting', name: 'night', value: 'on' },
    { t: 'setting', name: 'night', value: 'off' },
    { t: 'setting', name: 'text', value: 'default' },
    { t: 'setting', name: 'text', value: 'large' },
    { t: 'setting', name: 'text', value: 'largest' },
    { t: 'setting', name: 'rotate', value: 'landscape' },
    { t: 'setting', name: 'rotate', value: 'portrait' },
    { t: 'setting', name: 'network', value: 'offline' },
    { t: 'setting', name: 'network', value: 'normal' },
  ]
  await Promise.all(changes.map(set))
  expect(most).toBe(1)
  expect(commands).toEqual([
    'cmd uimode night yes',
    'cmd uimode night no',
    'settings put system font_scale 1.0',
    'settings put system font_scale 1.5',
    'settings put system font_scale 2.0',
    'settings put system accelerometer_rotation 0',
    'settings put system user_rotation 1',
    'settings put system accelerometer_rotation 0',
    'settings put system user_rotation 0',
    'cmd connectivity airplane-mode enable',
    'cmd connectivity airplane-mode disable',
  ])
  expect(lines).toHaveLength(1)
  expect(lines[0]).toStartWith('Could not set night to on: ')
})

// ---- The screen ---------------------------------------------------------------------------------------------------

function screen(firstPictureMs?: number) {
  const streams = new FakeStreams()
  streams.first = () => []
  const sent: Uint8Array[] = []
  const told: string[] = []
  const made = new Screen({
    serial: 'emulator-5554',
    adb: { run: async () => ({ code: 0, stdout: new Uint8Array(), stderr: '' }), background: () => undefined as never },
    jar: 'unused',
    startVideo: streams.start,
    send: (message) => sent.push(message),
    onOpened: () => told.push('opened'),
    onStarted: () => told.push('started'),
    onAnswer: (answer) => told.push(answer.t === 'set' ? `set ${answer.sequence}` : answer.t),
    onFailed: (message) => told.push(message),
    ...(firstPictureMs === undefined ? {} : { firstPictureMs }),
  })
  const tell = (what: string, detail: string) => void told.push(`${what}: ${detail}`)
  return { screen: made, streams, sent, told, tell, last: () => streams.made.at(-1)! }
}

/** What the screen does after a stream ends takes some turns of the queue. */
const settled = () => Bun.sleep(1)

describe('the screen', () => {
  test('passes on the answers of the live stream only', async () => {
    const made = screen()
    await made.screen.live()
    const first = made.last()
    first.options.onAnswer?.({ t: 'set', sequence: 1n })
    await made.screen.live()
    first.options.onAnswer?.({ t: 'set', sequence: 2n })
    made.last().options.onAnswer?.({ t: 'clipboard' })
    expect(made.told).toEqual(['set 1', 'clipboard'])
  })

  test('sends one settings message for each config, with its size, and then the pictures', async () => {
    const made = screen()
    await made.screen.live()
    expect(made.last().options).toMatchObject({ ...LIVE_ENCODER, control: true })
    made.last().send(session(576, 1280), config, picture(7))
    made.last().send(session(1280, 576), config, picture(8))
    expect(made.sent.map((message) => message[0])).toEqual([1, 2, 1, 2])
    expect(decodeSettings(made.sent[0]!)).toMatchObject({ width: 576, height: 1280 })
    expect(decodeSettings(made.sent[2]!)).toMatchObject({ width: 1280, height: 576 })
    expect(decodePicture(made.sent[3]!)).toMatchObject({ key: true, ptsUs: 8 })
    // A turned screen is the same stream: nothing is lifted, and the session opens once.
    expect(made.told).toEqual(['started', 'opened'])
    expect(made.screen.target).toMatchObject({ width: 1280, height: 576 })
  })

  test("stops the check's stream before it starts the live one, and takes no input during a check", async () => {
    const made = screen()
    await made.screen.check(made.tell)
    expect(made.last().options).toMatchObject({ ...ENCODER, control: false })
    made.last().send(session(460, 1024), config, picture())
    expect(made.screen.target).toBeNull()
    expect(made.told).toEqual([])
    await made.screen.live()
    expect(made.streams.events).toEqual(['start check', 'stop check', 'start live'])
    await made.screen.close()
    await made.screen.live()
    expect(made.streams.events.at(-1)).toBe('stop live')
    expect(made.screen.target).toBeNull()
  })

  test('starts a live stream again three times in a row, then gives up', async () => {
    const made = screen()
    await made.screen.live()
    for (let round = 0; round < 3; round++) {
      made.last().send(session(576, 1280), config)
      made.last().end()
      await settled()
    }
    // A picture starts the count again.
    made.last().send(session(576, 1280), config, picture())
    expect(made.streams.made).toHaveLength(4)
    for (let round = 0; round < 4; round++) {
      made.last().end(new Error('broke'))
      await settled()
    }
    expect(made.streams.made).toHaveLength(7)
    expect(made.streams.made.every((stream) => stream.stopped)).toBe(true)
    expect(made.told.at(-1)).toBe('The screen recorder stopped and did not start again: broke')
    expect(made.told.filter((what) => what === 'started')).toHaveLength(4)
  })

  test('counts a start that fails, and a picture too large to send', async () => {
    const made = screen()
    await made.screen.live()
    made.streams.fails = () => 'no recorder'
    made.last().send(session(576, 1280), config, picture(1, LIMITS.pictureBytes))
    await settled()
    expect(made.streams.events.filter((event) => event === 'start live')).toHaveLength(4)
    expect(made.told.at(-1)).toBe('The screen recorder stopped and did not start again: no recorder')
    expect(made.sent).toHaveLength(1)
  })

  test('a live stream that never sends a picture counts as one that stopped', async () => {
    const made = screen(20)
    await made.screen.live()
    made.last().send(session(576, 1280), config, picture())
    await Bun.sleep(40)
    expect(made.streams.made).toHaveLength(1)
    const silent = screen(5)
    await silent.screen.live()
    await Bun.sleep(100)
    expect(silent.streams.made).toHaveLength(4)
    expect(silent.told).toEqual(['The screen recorder stopped and did not start again: no picture came'])
  })

  test("only tells what happened to a check's stream", async () => {
    const made = screen()
    await made.screen.check(made.tell)
    made.last().end()
    await settled()
    made.streams.fails = () => 'no recorder'
    await made.screen.check(made.tell)
    expect(made.told).toEqual(['The video stopped: the sim closed it', 'No video: no recorder'])
    expect(made.streams.events).toEqual(['start check', 'stop check', 'start check'])
  })
})
