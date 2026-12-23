import { afterEach, describe, expect, test } from 'bun:test'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import type { AdbRunner } from '../src/sim/adb'
import {
  AnswerReader,
  askClipboardMessage,
  type Answer,
  clipboardMessage,
  keyMessage,
  scrollMessage,
  textMessage,
  touchMessage,
} from '../src/sim/scrcpy/control'
import { serverCommand, startVideo } from '../src/sim/scrcpy/server'

// The expected bytes are those of app/tests/test_control_msg_serialize.c of github.com/Genymobile/scrcpy at tag v5.1.
describe("the control messages are scrcpy's own", () => {
  const bytes = (...parts: (number[] | string)[]): Uint8Array =>
    new Uint8Array(parts.flatMap((part) => (typeof part === 'string' ? [...Buffer.from(part)] : part)))

  test('a key', () => {
    expect(keyMessage({ action: 1, keycode: 66, repeat: 5, metaState: 0x41 })).toEqual(
      bytes([0, 1, 0, 0, 0, 0x42, 0, 0, 0, 5, 0, 0, 0, 0x41]),
    )
  })

  test('text, also of the longest length', () => {
    expect(textMessage('hello, world!')).toEqual(bytes([1, 0, 0, 0, 0x0d], 'hello, world!'))
    expect(textMessage('a'.repeat(300))).toEqual(bytes([1, 0, 0, 1, 0x2c], 'a'.repeat(300)))
  })

  test('a touch', () => {
    const message = touchMessage({
      action: 0,
      pointerId: 0x1234567887654321n,
      ...{ x: 100, y: 200, width: 1080, height: 1920 },
      pressure: 1,
      actionButton: 1,
      buttons: 1,
    })
    expect(message).toEqual(
      bytes(
        [2, 0, 0x12, 0x34, 0x56, 0x78, 0x87, 0x65, 0x43, 0x21],
        [0, 0, 0, 0x64, 0, 0, 0, 0xc8, 0x04, 0x38, 0x07, 0x80],
        [0xff, 0xff, 0, 0, 0, 1, 0, 0, 0, 1],
      ),
    )
  })

  test('a scroll, in fixed point over 16 steps', () => {
    const at = { x: 260, y: 1026, width: 1080, height: 1920 }
    expect(scrollMessage({ ...at, hscroll: 16, vscroll: -16, buttons: 1 })).toEqual(
      bytes([3, 0, 0, 0x01, 0x04, 0, 0, 0x04, 0x02, 0x04, 0x38, 0x07, 0x80, 0x7f, 0xff, 0x80, 0, 0, 0, 0, 1]),
    )
    const half = scrollMessage({ ...at, hscroll: 8, vscroll: -99, buttons: 0 })
    expect([...half.subarray(13, 17)]).toEqual([0x40, 0, 0x80, 0])
  })

  test('a clipboard to paste', () => {
    expect(clipboardMessage({ sequence: 0x0102030405060708n, paste: true, text: 'hello, world!' })).toEqual(
      bytes([9, 1, 2, 3, 4, 5, 6, 7, 8, 1, 0, 0, 0, 0x0d], 'hello, world!'),
    )
  })

  test('a question for the clipboard, with the copy key', () => {
    expect(askClipboardMessage()).toEqual(bytes([8, 1]))
  })
})

/** An answer of the server: its type and a u64 (DeviceMessageWriter.java). */
const ack = (sequence: number): number[] => [1, 0, 0, 0, 0, 0, 0, 0, sequence]

describe("the server's answers", () => {
  test('are read however they are cut, and the text of a clipboard is passed over', () => {
    const reader = new AnswerReader()
    const all = [...ack(1), 0, 0, 0, 0, 3, 1, 1, 1, ...ack(2)]
    const read: Answer[] = [{ t: 'set', sequence: 1n }, { t: 'clipboard' }, { t: 'set', sequence: 2n }]
    expect(all.flatMap((byte) => reader.feed(new Uint8Array([byte])))).toEqual(read)
    expect(new AnswerReader().feed(new Uint8Array(all))).toEqual(read)
  })

  test('are read no more after a message that is not known, whose length nothing says', () => {
    const reader = new AnswerReader()
    expect(reader.feed(new Uint8Array([...ack(1), 7, ...ack(2)]))).toEqual([{ t: 'set', sequence: 1n }])
    expect(reader.feed(new Uint8Array(ack(3)))).toEqual([])
  })
})

describe('the stream with input', () => {
  let server: Server
  const sockets: Socket[] = []
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.destroy()
    server.close()
  })

  async function start() {
    const got: Uint8Array[] = []
    const ended: (Error | null)[] = []
    const answers: Answer[] = []
    let background = ''
    server = createServer((socket) => {
      sockets.push(socket)
      socket.on('error', () => undefined)
      // The first connection is the picture's: it gets the first byte. The second takes input.
      if (sockets.length === 1) socket.write(new Uint8Array([0]))
      else {
        socket.on('data', (chunk) => got.push(new Uint8Array(chunk as Buffer)))
        socket.write(new Uint8Array(ack(5)))
      }
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const run: AdbRunner = async (args) => {
      const port = (server.address() as { port: number }).port
      return { code: 0, stdout: new TextEncoder().encode(args[2] === 'forward' ? `${port}\n` : ''), stderr: '' }
    }
    const video = await startVideo({
      serial: 'emulator-5554',
      adb: {
        run,
        background: (args) => {
          background = args.join(' ')
          return { kill: () => undefined, exited: new Promise(() => undefined) }
        },
      },
      jar: join(import.meta.dir, '../vendor/scrcpy-server-v5.1'),
      ...{ maxFps: 30, maxSize: 1280, bitRate: 4_000_000, control: true, answerMs: 500 },
      onItem: () => undefined,
      onAnswer: (answer) => void answers.push(answer),
      onEnd: (error) => void ended.push(error),
    })
    return { video, got, ended, answers, background }
  }

  const until = async (done: () => boolean): Promise<void> => {
    while (!done()) await Bun.sleep(2)
  }

  test('asks for input, writes on a second connection and stops', async () => {
    const { video, got, ended, answers, background } = await start()
    for (const option of ['control=true', 'clipboard_autosync=false', 'power_on=false'])
      expect(background).toContain(option)
    video.write(textMessage('hi'))
    await until(() => got.length > 0 && answers.length > 0)
    expect(answers).toEqual([{ t: 'set', sequence: 5n }])
    expect(sockets).toHaveLength(2)
    expect([...Buffer.concat(got)]).toEqual([...textMessage('hi')])
    await video.stop()
    expect(ended).toEqual([])
  })

  test('ends the video when the socket for input breaks', async () => {
    const { video, ended } = await start()
    await until(() => sockets.length === 2)
    sockets[1]?.destroy()
    await until(() => ended.length > 0)
    expect(ended).toHaveLength(1)
    await video.stop()
  })

  test('without control the arguments are as before', () => {
    const command = serverCommand('0000abcd', { maxFps: 15, maxSize: 1024, bitRate: 2_000_000 })
    expect(command).toContain('control=false')
    expect(command).not.toContain('power_on')
    expect(command).not.toContain('clipboard_autosync')
  })
})
