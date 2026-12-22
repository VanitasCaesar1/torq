// Records a session's screen in the gate, from the packets the slot sends (docs/designs/sim-host.md, "Video"). The
// check's files go into `check/`, what comes after into `session/`, and `videos.json` lists both, so that a gate that
// was killed knows them. A recording explains a session and never changes one, so it never slows or fails its caller.
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Mp4Writer, NoIndexError, PICTURE_BYTES, withIndex } from '../../record'
import type { Picture, StreamSettings } from '../protocol'
import { finishedVideos, readVideos, writeVideos, type StoredVideo } from './evidence'

/** More than this waiting means that the disk does not keep up. */
const WAITING_BYTES = 64 * 1024 * 1024
/** The most videos a folder can have, as their names go. */
const FILES = 999

type Part = 'check' | 'session'
type Offset = (part: Part, startedAt: number) => number

export interface VideoRecord {
  /** `check/video.mp4`, `check/video-2.mp4`, `session/video-1.mp4`. */
  name: string
  /** `now()` at its first picture. */
  startedAt: number
  /** For a check's video on the clock of the check, for a session's since the claim. */
  offsetMs: number
  seconds: number
}

export interface Recorder {
  /** The files from here on go into this folder. Resolves with every finished file when those of before are. */
  to: (part: Part) => Promise<VideoRecord[]>
  settings: (settings: StreamSettings) => void
  picture: (picture: Picture) => void
  /** What it has written so far, all files together. */
  bytes: () => number
  /** Finishes the last file. Safe to call twice. */
  end: () => Promise<VideoRecord[]>
}

export interface RecorderOptions {
  /** The session's evidence folder. */
  folder: string
  now: () => number
  /** Null: record nothing until `to`. */
  first: Part | null
  /** Asked when a file is finished. */
  offset: Offset
  log: (line: string) => void
  /** Told once, when it stops recording. */
  problem: (message: string) => void
  maxFileBytes?: number
}

const partOf = (name: string): Part => (name.startsWith('check/') ? 'check' : 'session')

const said = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export function openRecorder(options: RecorderOptions): Recorder {
  const { folder, now, offset, log } = options
  /** What the caller asked for last, and what the queue has come to. */
  let asked = options.first
  let writing: Part = options.first ?? 'check'
  const videos: StoredVideo[] = []
  let finished = 0
  let waiting = 0
  let broken = false
  let told = false
  let ending: Promise<VideoRecord[]> | null = null
  let queue = Promise.resolve()

  const writer: Mp4Writer = new Mp4Writer(folder, now, {
    maxFileBytes: options.maxFileBytes,
    name() {
      const number = writer.files.filter((file) => partOf(file.name) === writing).length + 1
      if (number > FILES) throw new Error('there are too many videos')
      const name = writing === 'check' && number === 1 ? 'check/video.mp4' : `${writing}/video-${number}.mp4`
      mkdirSync(dirname(join(folder, name)), { recursive: true, mode: 0o700 })
      return name
    },
  })

  /** Lists the files that have begun, and finishes all but the `open` last ones. */
  async function keep(open: 0 | 1): Promise<void> {
    const begun = writer.files.slice(videos.length)
    videos.push(...begun.map(({ name, startedAt }) => ({ name, startedAt })))
    if (begun.length > 0) writeVideos(folder, videos)
    while (finished < videos.length - open) {
      const video = videos[finished] as StoredVideo
      const { seconds } = writer.files[finished++] as { seconds: number }
      // The file as it is plays too, so it is listed even when this fails.
      await withIndex(join(folder, video.name)).catch((error: unknown) =>
        log(`No index for ${video.name}: ${said(error)}`),
      )
      Object.assign(video, { offsetMs: offset(partOf(video.name), video.startedAt), seconds })
      writeVideos(folder, videos)
    }
  }

  const close = async (at: number): Promise<void> => {
    await writer.closeFile(at)
    await keep(0)
  }

  /** Tells it once. What is written so far is finished by `salvage`. */
  function fail(error: unknown): void {
    broken = true
    if (told) return
    told = true
    const message = `the recording stopped: ${said(error)}`
    log(message)
    options.problem(message)
  }

  /** Keeps what a recording that failed has written. A full disk may refuse even that. */
  const salvage = (): Promise<void> => close(now()).catch(() => keep(0).catch(() => undefined))

  /** Work is done in the order it came, and none after a failure. */
  function add(work: () => Promise<void>): void {
    queue = queue
      .then(async () => {
        if (!broken) await work()
      })
      .catch(async (error: unknown) => {
        // What stops a write may stop `problem` too, and the video is worth more.
        broken = true
        await salvage()
        fail(error)
      })
      .catch((error: unknown) => log(`The recording did not end cleanly: ${said(error)}`))
  }

  const done = (): Promise<VideoRecord[]> => queue.then(() => finishedVideos(videos))

  return {
    to(part) {
      if (ending !== null) return ending
      asked = part
      const at = now()
      add(async () => {
        await close(at)
        writing = part
      })
      return done()
    },
    settings({ width, height, config }) {
      if (broken || ending !== null) return
      const at = now()
      add(async () => {
        await close(at)
        await writer.write({ kind: 'session', width, height }, at)
        await writer.write({ kind: 'packet', config: true, key: false, ptsUs: null, data: config }, at)
      })
    },
    picture({ key, ptsUs, data }) {
      if (broken || ending !== null || asked === null) return
      const at = now()
      const cost = Math.max(PICTURE_BYTES, data.length)
      waiting += cost
      if (waiting > WAITING_BYTES) {
        fail(new Error('more than 64 MB waits to be written'))
        queue = queue.then(salvage)
        return
      }
      add(async () => {
        await writer.write({ kind: 'packet', config: false, key, ptsUs, data }, at)
        waiting -= cost
        await keep(1)
      })
    },
    bytes: () => writer.bytes,
    end() {
      if (ending !== null) return ending
      const at = now()
      add(() => close(at))
      // A disk that was full may have room again.
      queue = queue
        .then(async () => {
          if (!broken) return
          await salvage()
          if (videos.length > 0) writeVideos(folder, videos)
        })
        .catch((error: unknown) => log(`The recording did not end cleanly: ${said(error)}`))
      return (ending = done())
    },
  }
}

/** Finishes what a gate that was stopped left of a session's videos, and returns those that can be played. */
export async function finishLeftover(folder: string, offset: Offset): Promise<VideoRecord[]> {
  const videos: StoredVideo[] = []
  for (const video of readVideos(folder)) {
    if (video.seconds !== undefined) {
      videos.push(video)
      continue
    }
    // One that could only not be written again plays as it is.
    const seconds = await withIndex(join(folder, video.name)).catch((error: unknown) =>
      error instanceof NoIndexError ? error.seconds : null,
    )
    if (seconds !== null) videos.push({ ...video, offsetMs: offset(partOf(video.name), video.startedAt), seconds })
  }
  if (videos.length > 0) writeVideos(folder, videos)
  return finishedVideos(videos)
}
