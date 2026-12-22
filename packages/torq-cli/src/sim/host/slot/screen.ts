// The one scrcpy stream of a slot (docs/designs/sim-host.md, "Video"): the check's while it runs, then the live one,
// which takes input too. Its pictures go to the gate as they come.
import type { AdbProgram } from '../../adb'
import { ENCODER } from '../../record'
import type { Answer } from '../../scrcpy/control'
import type { StreamItem } from '../../scrcpy/packets'
import type { startVideo, Video } from '../../scrcpy/server'
import { encodePicture, encodeSettings, LIMITS } from '../protocol'
import type { Target } from './input'

/**
 * The size of the check's: Android's own encoder shares the sim's two CPUs with the app, and 1280 is half as much again
 * to encode. A screenshot is always the whole screen.
 */
export const LIVE_ENCODER = { maxFps: 30, maxSize: 1024, bitRate: 4_000_000 }

/** A live stream that ends is started again, this many times in a row without a picture in between. */
const RESTARTS = 3
/** A live stream has sent its first picture by now, or never will: a sim shows something even when nothing moves. */
const FIRST_PICTURE_MS = 30_000

export interface ScreenOptions {
  serial: string
  adb: AdbProgram
  /** scrcpy's server file. */
  jar: string
  startVideo: typeof startVideo
  /** A binary message for the gate. */
  send: (message: Uint8Array) => void
  /** The first picture of the live stream is sent. Once. */
  onOpened: () => void
  /** A live stream has its size: the first one, or one that started again. */
  onStarted: () => void
  /** What scrcpy's server says about the input of the live stream. */
  onAnswer: (answer: Answer) => void
  /** The live stream could not be kept up. */
  onFailed: (message: string) => void
  firstPictureMs?: number
}

/** `what` and `detail` of a step about the check's video, which explains a result and never changes one. */
export type Problem = (what: string, detail: string) => void

/** One start of a stream. */
interface Stream {
  live: boolean
  tell: Problem | null
  video: Video | null
  size: { width: number; height: number } | null
  /** Its settings are sent, so its size is the one of the pictures. */
  configured: boolean
  started: boolean
  /** A picture of it was sent. */
  shown: boolean
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export class Screen {
  private stream: Stream | null = null
  private queue = Promise.resolve()
  private failures = 0
  private opened = false
  private closed = false

  constructor(private readonly options: ScreenOptions) {}

  /** Where input goes now, or null without a live stream that has its size. */
  get target(): Target | null {
    const stream = this.stream
    if (stream === null || !stream.live || !stream.configured) return null
    const { video, size } = stream
    if (video === null || size === null) return null
    return { ...size, write: (message) => video.write(message) }
  }

  /** The check's stream. Resolves when it has started, or could not. */
  check(tell: Problem): Promise<void> {
    return this.start(false, tell)
  }

  /** The live stream, in place of the check's. */
  live(): Promise<void> {
    this.failures = 0
    return this.start(true, null)
  }

  stop(): Promise<void> {
    const old = this.stream
    this.stream = null
    return this.next(async () => old?.video?.stop())
  }

  /** Stops for good: the sim or the slot is gone. */
  close(): Promise<void> {
    this.closed = true
    return this.stop()
  }

  /** One start or stop at a time, so that a stream has stopped before the next one starts. */
  private next(work: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(work).catch(() => undefined)
    return this.queue
  }

  private start(live: boolean, tell: Problem | null): Promise<void> {
    if (this.closed) return Promise.resolve()
    const old = this.stream
    const stream: Stream = { live, tell, video: null, size: null, configured: false, started: false, shown: false }
    this.stream = stream
    return this.next(async () => {
      await old?.video?.stop().catch(() => undefined)
      if (this.stream !== stream) return
      const { serial, adb, jar } = this.options
      try {
        const video = await this.options.startVideo({
          ...{ serial, adb, jar, control: live },
          ...(live ? LIVE_ENCODER : ENCODER),
          onItem: (item) => this.item(stream, item),
          onAnswer: (answer) => {
            if (this.stream === stream) this.options.onAnswer(answer)
          },
          onEnd: (error) => this.ended(stream, 'The video stopped', error?.message ?? 'the sim closed it'),
        })
        // It was stopped or replaced while it started: the work that did that stops it.
        stream.video = video
        this.tellStarted(stream)
        if (!live) return
        setTimeout(() => {
          if (!stream.shown) this.ended(stream, 'The video stopped', 'no picture came')
        }, this.options.firstPictureMs ?? FIRST_PICTURE_MS).unref()
      } catch (error) {
        this.ended(stream, 'No video', reasonOf(error))
      }
    })
  }

  private item(stream: Stream, item: StreamItem): void {
    if (this.stream !== stream) return
    if (item.kind === 'session') {
      stream.size = { width: item.width, height: item.height }
      return
    }
    const { size } = stream
    if (size === null) return
    if (item.config) {
      const message = encodeSettings({ ...size, config: item.data })
      if (message.length > LIMITS.streamSettingsBytes)
        return this.ended(stream, 'The video stopped', 'its settings are too large')
      this.options.send(message)
      stream.configured = true
      this.tellStarted(stream)
      return
    }
    if (!stream.configured || item.ptsUs === null) return
    const message = encodePicture({ key: item.key, ptsUs: item.ptsUs, data: item.data })
    if (message.length > LIMITS.pictureBytes) return this.ended(stream, 'The video stopped', 'a picture is too large')
    this.options.send(message)
    stream.shown = true
    if (!stream.live) return
    this.failures = 0
    if (this.opened) return
    this.opened = true
    this.options.onOpened()
  }

  /** Once per live stream, when it can take input: its size is known and it can be written to. */
  private tellStarted(stream: Stream): void {
    if (stream.started || this.stream !== stream || this.target === null) return
    stream.started = true
    this.options.onStarted()
  }

  private ended(stream: Stream, what: string, reason: string): void {
    if (this.stream !== stream) return
    this.stream = null
    // What is left of it goes: its server, and the forwarded port.
    void this.next(async () => stream.video?.stop())
    if (!stream.live) return stream.tell?.(what, reason)
    if (this.failures >= RESTARTS)
      return this.options.onFailed(`The screen recorder stopped and did not start again: ${reason}`)
    this.failures++
    void this.start(true, null)
  }
}
