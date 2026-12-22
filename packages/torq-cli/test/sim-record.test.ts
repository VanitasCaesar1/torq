import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { ALL_FORMATS, FilePathSource, Input } from 'mediabunny'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256Hex } from 'torq-protocol'
import type { AdbRunner } from '../src/sim/adb'
import { codecOf, Mp4Writer, startRecording } from '../src/sim/record'
import { StreamReader, type StreamItem } from '../src/sim/scrcpy/packets'
import { SCRCPY_SHA256, serverCommand } from '../src/sim/scrcpy/server'

const stream = readFileSync(join(import.meta.dir, 'fixtures/sim/turned.scrcpy'))
const jar = join(import.meta.dir, '../vendor/scrcpy-server-v5.1')
let folder: string

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'torq-record-'))
})
afterEach(() => rm(folder, { recursive: true, force: true }))

async function read(name: string) {
  const input = new Input({ source: new FilePathSource(join(folder, name)), formats: ALL_FORMATS })
  try {
    const track = (await input.getPrimaryVideoTrack())!
    const { packetCount } = await track.computePacketStats()
    return {
      codec: await track.getCodecParameterString(),
      size: `${await track.getCodedWidth()}x${await track.getCodedHeight()}`,
      packets: packetCount,
      seconds: await track.computeDuration(),
    }
  } finally {
    input.dispose()
  }
}

test('the vendored server is the pinned release', async () => {
  expect(await sha256Hex(new Uint8Array(readFileSync(jar)))).toBe(SCRCPY_SHA256)
})

test('the server is asked for pictures only', () => {
  const command = serverCommand('0000abcd', { maxFps: 15, maxSize: 1024, bitRate: 2_000_000 })
  expect(command).toContain('com.genymobile.scrcpy.Server 5.1 scid=0000abcd ')
  for (const option of ['audio=false', 'control=false', 'tunnel_forward=true', 'max_fps=15'])
    expect(command).toContain(option)
})

test('codecOf reads the SPS', () => {
  expect(codecOf(new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x29, 0x8d]))).toBe('avc1.42c029')
  expect(codecOf(new Uint8Array([0, 0, 0, 1, 0x68, 1, 2, 3, 4]))).toBeNull()
})

describe('Mp4Writer', () => {
  test('writes one file per picture size, with the times of the sim', async () => {
    let now = 1000
    const writer = new Mp4Writer(folder, () => now)
    for (const item of new StreamReader().feed(stream)) await writer.write(item, (now += 10))
    now += 1000
    await writer.closeFile()
    expect(writer.files.map((file) => file.name)).toEqual(['video.mp4', 'video-2.mp4'])
    const first = await read('video.mp4')
    expect(first).toMatchObject({ size: '484x1024', packets: 24 })
    expect(first.seconds).toBeCloseTo(writer.files[0]!.seconds, 2)
    // The last picture stays until the end.
    expect(await read('video-2.mp4')).toMatchObject({ size: '1024x484', packets: 6 })
    expect(writer.files[1]!.seconds).toBeGreaterThan(1)
  })

  test('takes its names from its caller, and begins a new file at a picture that stands alone once one is full', async () => {
    const writer = new Mp4Writer(folder, () => 0, { name: (index) => `part-${index}.mp4`, maxFileBytes: 1 })
    const [size, config, key, ...others] = new StreamReader().feed(stream)
    const pictures = [key!, ...others.slice(0, 11), key!, ...others.slice(12, 23)]
    let at = 0
    for (const item of [size!, config!, ...pictures])
      await writer.write(item.kind === 'packet' && !item.config ? { ...item, ptsUs: (at += 200_000) } : item, 0)
    await writer.closeFile()
    expect(writer.files.map((file) => file.name)).toEqual(['part-0.mp4', 'part-1.mp4'])
    expect(await read('part-0.mp4')).toMatchObject({ packets: 12 })
    expect(await read('part-1.mp4')).toMatchObject({ packets: 12 })
    expect(writer.bytes).toBeGreaterThan(1000)
  })

  test('holds no more than 32 MB of pictures that need the one before', async () => {
    const writer = new Mp4Writer(folder, () => 0)
    const [size, config, key, delta] = new StreamReader().feed(stream)
    let at = 0
    const write = (item: StreamItem) =>
      writer.write(item.kind === 'packet' && !item.config ? { ...item, ptsUs: (at += 200_000) } : item, 0)
    for (const item of [size!, config!, key!]) await write(item)
    const data = new Uint8Array(4 * 1024 * 1024).fill(255)
    data.set([0, 0, 0, 1, 0x41])
    const large = { ...delta!, data } as StreamItem
    for (let count = 0; count < 12; count++) await write(large)
    // The file ended at the eighth, and nothing is recorded until a picture stands alone again.
    expect(writer.files).toHaveLength(1)
    expect(await read('video.mp4')).toMatchObject({ packets: 8 })
    await write(key!)
    await writer.closeFile()
    expect(writer.files.map((file) => file.name)).toEqual(['video.mp4', 'video-2.mp4'])
  })

  test('and counts tiny ones too', async () => {
    const writer = new Mp4Writer(folder, () => 0)
    const [size, config, key, delta] = new StreamReader().feed(stream)
    for (const item of [size!, config!]) await writer.write(item, 0)
    await writer.write({ ...key!, ptsUs: 0 } as StreamItem, 0)
    const tiny = { ...delta!, data: Uint8Array.of(0, 0, 0, 1, 0x41) } as StreamItem
    for (let ptsUs = 1; ptsUs <= 33_000; ptsUs++) await writer.write({ ...tiny, ptsUs } as StreamItem, 0)
    await writer.write({ ...key!, ptsUs: 40_000 } as StreamItem, 0)
    await writer.closeFile()
    expect(writer.files).toHaveLength(2)
  })

  test('a killed run keeps everything up to the last whole picture', async () => {
    const writer = new Mp4Writer(folder, () => 0)
    const [size, config, key, ...others] = new StreamReader().feed(stream)
    const pictures = [key!, ...others.slice(0, 11), key!, ...others.slice(12, 23)]
    let at = 0
    for (const item of [size!, config!, ...pictures]) {
      const timed = item.kind === 'packet' && !item.config ? { ...item, ptsUs: (at += 200_000) } : item
      await writer.write(timed, 0)
    }
    // Not closed yet: the file as it is on the disk must play.
    expect(await read('video.mp4')).toMatchObject({ size: '484x1024', packets: 12 })
    await writer.closeFile()
    expect(await read('video.mp4')).toMatchObject({ packets: 24 })
  })
})

describe('startRecording', () => {
  let server: Server
  let sockets: Socket[]
  let calls: string[]
  /** What the fake sim does with each connection. The first ones find no server, as while it starts. */
  let onConnection: (socket: Socket, count: number) => void

  beforeEach(async () => {
    sockets = []
    calls = []
    let count = 0
    server = createServer((socket) => {
      sockets.push(socket)
      socket.on('error', () => undefined)
      onConnection(socket, ++count)
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  })
  afterEach(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })

  const run: AdbRunner = async (args) => {
    calls.push(args.slice(2, 4).join(' '))
    const port = (server.address() as { port: number }).port
    return { code: 0, stdout: new TextEncoder().encode(args[2] === 'forward' ? `${port}\n` : ''), stderr: '' }
  }
  const start = (exited: Promise<unknown> = new Promise(() => undefined), killed: () => void = () => undefined) =>
    startRecording({
      answerMs: 50,
      serial: 'emulator-5554',
      adb: { run, background: () => ({ kill: killed, exited }) },
      jar,
      folder,
      now: Date.now,
    })

  test('waits for the server, records, stops it and removes the forward', async () => {
    onConnection = (socket, count) => {
      if (count < 3) socket.destroy()
      else socket.write(stream)
    }
    let killed = false
    const recording = await start(undefined, () => (killed = true))
    await Bun.sleep(300)
    const { files, problem } = await recording.stop()
    expect(problem).toBeNull()
    expect(files).toHaveLength(2)
    // Written again with the index in front, so every player can seek.
    expect(readFileSync(join(folder, 'video.mp4')).includes('moof')).toBe(false)
    expect(await read('video.mp4')).toMatchObject({ size: '484x1024', packets: 24 })
    expect(killed).toBe(true)
    expect(calls.at(-1)).toBe('forward --remove')
  })

  test('a connection that nobody answers is tried again', async () => {
    onConnection = (socket, count) => {
      if (count > 1) socket.write(stream)
    }
    const recording = await start()
    await Bun.sleep(100)
    expect((await recording.stop()).files).toHaveLength(2)
  })

  test('says why a video is short, and keeps it', async () => {
    onConnection = (socket) => socket.end(stream)
    const recording = await start()
    await Bun.sleep(300)
    const { files, problem } = await recording.stop()
    expect(files).toHaveLength(2)
    expect(problem).toBe('the video stopped: the sim closed it')
  })

  test('says so when no picture came', async () => {
    onConnection = (socket) => socket.write(stream.subarray(0, 5))
    const recording = await start()
    expect(await recording.stop()).toEqual({ files: [], problem: 'the sim sent no picture' })
  })

  test('fails at once when the server ends, and leaves no forward', async () => {
    onConnection = (socket) => socket.destroy()
    await expect(start(Promise.resolve())).rejects.toThrow('its process ended')
    expect(calls.at(-1)).toBe('forward --remove')
  })
})
