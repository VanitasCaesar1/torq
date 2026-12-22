// The gate's recorder, with the pictures of a real stream (test/fixtures/sim/turned.scrcpy).
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { ALL_FORMATS, FilePathSource, Input } from 'mediabunny'
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { chmod, mkdtemp, open as openFile, rm, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readVideos } from '../src/sim/host/gate/evidence'
import { finishLeftover, openRecorder, type Recorder, type RecorderOptions } from '../src/sim/host/gate/recorder'
import type { Picture, StreamSettings } from '../src/sim/host/protocol'
import { StreamReader } from '../src/sim/scrcpy/packets'
import { settle, until } from './host-gate-fake'

/** The two sizes of the fixture: 24 pictures upright, then 6 turned. */
function streams(): { settings: StreamSettings; pictures: Picture[] }[] {
  const found: { settings: StreamSettings; pictures: Picture[] }[] = []
  let size = { width: 0, height: 0 }
  for (const item of new StreamReader().feed(readFileSync(join(import.meta.dir, 'fixtures/sim/turned.scrcpy')))) {
    if (item.kind === 'session') size = item
    else if (item.config) found.push({ settings: { ...size, config: item.data }, pictures: [] })
    else found.at(-1)!.pictures.push({ key: item.key, ptsUs: item.ptsUs as number, data: item.data })
  }
  return found
}

const [upright, turned] = streams() as [ReturnType<typeof streams>[number], ReturnType<typeof streams>[number]]

let folder: string
let now: number
let problems: string[]

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'torq-recorder-'))
  now = 1000
  problems = []
})
afterEach(async () => {
  await chmod(folder, 0o700)
  await rm(folder, { recursive: true, force: true })
})

const open = (more: Partial<RecorderOptions> = {}): Recorder =>
  openRecorder({
    folder,
    now: () => now,
    first: 'check',
    offset: (part, startedAt) => startedAt - (part === 'check' ? 500 : 100),
    log: () => undefined,
    problem: (message) => void problems.push(message),
    ...more,
  })

function play(recorder: Recorder, pictures: Picture[]): void {
  for (const picture of pictures) {
    now += 100
    recorder.picture(picture)
  }
}

async function read(name: string) {
  const input = new Input({ source: new FilePathSource(join(folder, name)), formats: ALL_FORMATS })
  try {
    const track = (await input.getPrimaryVideoTrack())!
    return {
      size: `${await track.getCodedWidth()}x${await track.getCodedHeight()}`,
      packets: (await track.computePacketStats()).packetCount,
    }
  } finally {
    input.dispose()
  }
}

test('a new size begins a new file, each finished with its index, times and offset', async () => {
  const recorder = open()
  recorder.settings(upright.settings)
  play(recorder, upright.pictures)
  recorder.settings(turned.settings)
  play(recorder, turned.pictures)
  const videos = await recorder.end()
  expect(await recorder.end()).toEqual(videos)
  expect(videos.map(({ name, startedAt, offsetMs }) => [name, startedAt, offsetMs])).toEqual([
    ['check/video.mp4', 1100, 600],
    ['check/video-2.mp4', 3500, 3000],
  ])
  expect(videos[0]!.seconds).toBeGreaterThan(0)
  expect(await read('check/video.mp4')).toEqual({ size: '484x1024', packets: 24 })
  expect(await read('check/video-2.mp4')).toEqual({ size: '1024x484', packets: 6 })
  for (const { name } of videos) {
    // The index is in front, so every player can seek.
    expect(readFileSync(join(folder, name)).includes('moof')).toBe(false)
    expect(statSync(join(folder, name)).mode & 0o777).toBe(0o600)
  }
  expect(statSync(join(folder, 'check')).mode & 0o777).toBe(0o700)
  expect(recorder.bytes()).toBeGreaterThan(1000)
  expect(readVideos(folder)).toEqual(videos)
  expect(problems).toEqual([])
})

test('after `to` the running stream is recorded on, in the other folder, from a picture that stands alone', async () => {
  const recorder = open()
  recorder.settings(upright.settings)
  play(recorder, upright.pictures.slice(0, 5))
  const check = recorder.to('session')
  // Pictures that do not stand alone are of no use without what came before.
  play(recorder, upright.pictures.slice(5, 8))
  play(recorder, upright.pictures)
  expect((await check).map((video) => video.name)).toEqual(['check/video.mp4'])
  const videos = await recorder.end()
  expect(videos.map((video) => video.name)).toEqual(['check/video.mp4', 'session/video-1.mp4'])
  expect(videos[1]).toMatchObject({ startedAt: 1900, offsetMs: 1800 })
  expect(await read('check/video.mp4')).toMatchObject({ packets: 5 })
  expect(await read('session/video-1.mp4')).toMatchObject({ packets: 24 })
})

test('records nothing until `to` when asked to, with the settings it was given before', async () => {
  const recorder = open({ first: null })
  recorder.settings(upright.settings)
  play(recorder, upright.pictures)
  expect(await recorder.to('session')).toEqual([])
  play(recorder, upright.pictures)
  expect((await recorder.end()).map((video) => video.name)).toEqual(['session/video-1.mp4'])
})

test('a stream that starts again, with its time from 0, gets its own file', async () => {
  const recorder = open({ first: 'session' })
  for (let start = 0; start < 2; start++) {
    recorder.settings(upright.settings)
    play(recorder, upright.pictures)
  }
  const videos = await recorder.end()
  expect(videos.map((video) => video.name)).toEqual(['session/video-1.mp4', 'session/video-2.mp4'])
  for (const { name } of videos) expect(await read(name)).toMatchObject({ packets: 24 })
})

test('a file that is full is followed by another at the next picture that stands alone', async () => {
  const recorder = open({ maxFileBytes: 1 })
  recorder.settings(upright.settings)
  play(recorder, upright.pictures)
  play(
    recorder,
    upright.pictures.map((picture) => ({ ...picture, ptsUs: picture.ptsUs + 1e9 })),
  )
  const videos = await recorder.end()
  expect(videos.map((video) => video.name)).toEqual(['check/video.mp4', 'check/video-2.mp4'])
  for (const { name } of videos) expect(await read(name)).toMatchObject({ packets: 24 })
})

describe('a problem ends the recording and is told once', () => {
  test('and what was recorded is finished, also when telling it fails', async () => {
    const recorder = open({
      problem() {
        throw new Error('the tape can not be written')
      },
    })
    recorder.settings(upright.settings)
    play(recorder, upright.pictures)
    recorder.settings({ width: 10, height: 10, config: new Uint8Array([1, 2, 3]) })
    play(recorder, [turned.pictures[0]!])
    expect(await recorder.end()).toMatchObject([{ name: 'check/video.mp4', offsetMs: 600 }])
    expect(await read('check/video.mp4')).toMatchObject({ packets: 24 })
    expect(readVideos(folder)).toMatchObject([{ name: 'check/video.mp4', seconds: expect.any(Number) }])
  })

  test('settings that are not H.264', async () => {
    const recorder = open()
    recorder.settings({ ...upright.settings, config: new Uint8Array([0, 0, 0, 1, 0x68, 1, 2]) })
    play(recorder, upright.pictures)
    play(recorder, upright.pictures)
    expect(await recorder.end()).toEqual([])
    expect(problems).toEqual(['the recording stopped: it has no H.264 settings'])
  })

  test('a disk that takes no file', async () => {
    await chmod(folder, 0o500)
    const recorder = open()
    recorder.settings(upright.settings)
    play(recorder, upright.pictures)
    expect(await recorder.end()).toEqual([])
    expect(problems).toHaveLength(1)
  })

  test('a disk that is full in the middle of a video, whose first minutes stay', async () => {
    const handle = await openFile(join(folder, 'any'), 'w')
    const proto = Object.getPrototypeOf(handle) as FileHandle
    await handle.close()
    const append = proto.appendFile
    let full = false
    const spy = spyOn(proto, 'appendFile').mockImplementation(function (this: FileHandle, ...given) {
      return full ? Promise.reject(new Error('no space left')) : append.apply(this, given)
    })
    try {
      const recorder = open()
      recorder.settings(upright.settings)
      const later = (round: number) =>
        upright.pictures.map((picture) => ({ ...picture, ptsUs: picture.ptsUs + round * 1e9 }))
      for (const round of [0, 1, 2]) play(recorder, later(round))
      await until(() => recorder.bytes() > 1000)
      await settle()
      full = true
      // It is told while the session goes on, not when it ends.
      play(recorder, later(3).slice(0, 1))
      await settle()
      play(recorder, later(3).slice(1, 3))
      await until(() => problems.length > 0)
      // And what there is can be played from then on, should the gate be killed.
      expect(readVideos(folder)).toMatchObject([{ name: 'check/video.mp4', seconds: expect.any(Number) }])
      full = false
      const videos = await recorder.end()
      expect(videos).toMatchObject([{ name: 'check/video.mp4' }])
      expect((await read('check/video.mp4')).packets).toBeGreaterThan(40)
      expect(problems).toEqual(['the recording stopped: no space left'])
    } finally {
      spy.mockRestore()
    }
  })

  test('tiny pictures count too, so that they fill no memory', async () => {
    const recorder = open()
    recorder.settings(upright.settings)
    const tiny = { key: false, data: new Uint8Array(1) }
    for (let ptsUs = 1; ptsUs <= 65_537; ptsUs++) recorder.picture({ ...tiny, ptsUs })
    expect(problems).toEqual(['the recording stopped: more than 64 MB waits to be written'])
    await recorder.end()
  })

  test('more waiting than it can write, and what was written stays', async () => {
    const recorder = open()
    recorder.settings(upright.settings)
    play(recorder, upright.pictures.slice(0, 1))
    await recorder.to('check')
    play(recorder, upright.pictures.slice(0, 1))
    const huge = { key: false, ptsUs: 1e9, data: new Uint8Array(33 * 1024 * 1024) }
    play(recorder, [huge, huge])
    expect(problems).toEqual(['the recording stopped: more than 64 MB waits to be written'])
    expect((await recorder.end()).map((video) => video.name)).toEqual(['check/video.mp4'])
  })
})

test('a video that a killed gate left stays when it can not be written again', async () => {
  const recorder = open()
  recorder.settings(upright.settings)
  play(recorder, upright.pictures)
  play(
    recorder,
    upright.pictures.map((picture) => ({ ...picture, ptsUs: picture.ptsUs + 1e9 })),
  )
  await Bun.sleep(100)
  // A folder where the new file should go stands in for a full disk.
  mkdirSync(join(folder, 'check/video.mp4.part/x'), { recursive: true })
  const [video] = await finishLeftover(folder, () => 7)
  expect(video).toMatchObject({ name: 'check/video.mp4', offsetMs: 7, seconds: expect.any(Number) })
  expect((await read('check/video.mp4')).packets).toBeGreaterThan(20)
  await recorder.end()
})

test('a video that is being written is not listed, and a gate that was killed finishes it', async () => {
  const recorder = open()
  recorder.settings(upright.settings)
  play(recorder, upright.pictures)
  play(
    recorder,
    upright.pictures.map((picture) => ({ ...picture, ptsUs: picture.ptsUs + 1e9 })),
  )
  // Until the queue is done. The recorder is never ended, as when the gate is killed.
  await Bun.sleep(100)
  expect(readVideos(folder)).toEqual([{ name: 'check/video.mp4', startedAt: 1100 }])
  const videos = await finishLeftover(folder, (_, startedAt) => startedAt - 100)
  expect(videos).toMatchObject([{ name: 'check/video.mp4', startedAt: 1100, offsetMs: 1000 }])
  expect(videos[0]!.seconds).toBeGreaterThan(0)
  expect((await read('check/video.mp4')).packets).toBeGreaterThan(20)
  expect(await finishLeftover(folder, () => 0)).toEqual(videos)
  // Only so that the test leaves no file open.
  await recorder.end()
})
