// Writes the sim's screen into MP4 files, for a check and for a session of a sim host (docs/designs/simulators.md,
// "Evidence"). The sim encodes; this only packs what arrives. The MP4 is fragmented, so a killed run keeps what it had.
// A file holds one picture size: when the screen turns, the next file starts. So does a full one.
import {
  ALL_FORMATS,
  AppendOnlyStreamTarget,
  BufferTarget,
  EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  FilePathSource,
  Input,
  Mp4OutputFormat,
  Output,
} from 'mediabunny'
import { open, rename, rm, writeFile, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import type { StreamItem } from './scrcpy/packets'
import { startVideo, type VideoOptions } from './scrcpy/server'

export interface VideoFile {
  name: string
  /** When its first picture arrived, on the clock of `now`. */
  startedAt: number
  seconds: number
}

/** What the design allows the encoder: enough to read the screen, little enough not to slow the app. */
export const ENCODER = { maxFps: 15, maxSize: 1024, bitRate: 2_000_000 }

/** A file that has this much is followed by a new one, so that its index can be made in memory. */
const MAX_FILE_BYTES = 100 * 1024 * 1024
/**
 * Pictures are held in memory until the next one that stands alone, which an encoder sends every 10 seconds. One that
 * sends none for this long ends its file.
 */
const MAX_HELD_BYTES = 32 * 1024 * 1024
/** What a picture counts at least where they are kept in memory. Millions of tiny ones would fill it too. */
export const PICTURE_BYTES = 1024
const cost = ({ data }: { data: Uint8Array }): number => Math.max(PICTURE_BYTES, data.length)

/** Shown for the last picture when nothing followed it at once. */
const MIN_SECONDS = 0.1

/** `avc1.` and the profile, compatibility and level bytes of the SPS, as a player wants them. Null without an SPS. */
export function codecOf(config: Uint8Array): string | null {
  for (let at = 0; at + 6 < config.length; at++) {
    if (config[at] !== 0 || config[at + 1] !== 0 || config[at + 2] !== 1 || ((config[at + 3] as number) & 31) !== 7)
      continue
    return `avc1.${Buffer.from(config.subarray(at + 4, at + 7)).toString('hex')}`
  }
  return null
}

/** Mediabunny names a browser type here that Bun does not have. */
type FirstPacket = Parameters<EncodedVideoPacketSource['add']>[1]

const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.compare(a, b) === 0

interface Waiting {
  data: Uint8Array
  key: boolean
  ptsUs: number
  arrivedAt: number
}

/** One MP4 file. */
class Mp4 {
  readonly file: VideoFile
  private readonly output: Output
  private readonly source = new EncodedVideoPacketSource('avc')
  private readonly firstUs: number
  private waiting: Waiting
  private meta: FirstPacket
  private failed: unknown = null
  /** Of the pictures this file has taken, and of those since the last one that stands alone. */
  taken: number
  held: number

  constructor(
    name: string,
    private readonly handle: FileHandle,
    readonly config: Uint8Array,
    size: { width: number; height: number },
    first: Waiting,
    wrote: (bytes: number) => void,
  ) {
    this.output = new Output({
      format: new Mp4OutputFormat({ fastStart: 'fragmented' }),
      // A fragment is on the disk as soon as it is complete, which a target that collects large blocks would not do.
      target: new AppendOnlyStreamTarget(
        new WritableStream({
          // Mediabunny tells a failed write only when the file is finished, so it is kept for the next picture.
          write: (bytes) =>
            handle.appendFile(bytes).then(
              () => wrote(bytes.length),
              (error: unknown) => {
                this.failed = error
                throw error
              },
            ),
        }),
      ),
    })
    this.taken = this.held = cost(first)
    this.output.addVideoTrack(this.source)
    this.file = { name, startedAt: first.arrivedAt, seconds: 0 }
    this.firstUs = first.ptsUs
    this.waiting = first
    this.meta = {
      decoderConfig: { codec: codecOf(config) as string, codedWidth: size.width, codedHeight: size.height },
    }
  }

  start(): Promise<void> {
    return this.output.start()
  }

  /** A picture is written when the next one comes, which tells how long it was shown. */
  async add(next: Waiting): Promise<void> {
    const seconds = (next.ptsUs - this.waiting.ptsUs) / 1e6
    // The sim's clock never goes back while it runs; a picture that says so would make the file invalid.
    if (seconds <= 0) return
    await this.write(seconds)
    if (this.failed !== null) throw this.failed
    this.waiting = next
    this.taken += cost(next)
    this.held = next.key ? cost(next) : this.held + cost(next)
  }

  async close(now: number): Promise<void> {
    try {
      await this.write(Math.max(MIN_SECONDS, (now - this.waiting.arrivedAt) / 1000))
      await this.output.finalize()
    } finally {
      await this.handle.close()
    }
  }

  private async write(seconds: number): Promise<void> {
    const { data, key, ptsUs } = this.waiting
    const at = (ptsUs - this.firstUs) / 1e6
    await this.source.add(new EncodedPacket(data, key ? 'key' : 'delta', at, seconds), this.meta)
    this.meta = undefined
    this.file.seconds = at + seconds
  }
}

export interface Mp4Options {
  /** The name of the file with this number, from 0, in the writer's folder. */
  name?: (index: number) => string
  maxFileBytes?: number
}

/** Turns the items of one stream into files, in order. */
export class Mp4Writer {
  readonly files: VideoFile[] = []
  /** What is on the disk, all files together. */
  bytes = 0
  private size: { width: number; height: number } | null = null
  private config: Uint8Array | null = null
  private mp4: Mp4 | null = null

  constructor(
    private readonly folder: string,
    private readonly now: () => number,
    private readonly options: Mp4Options = {},
  ) {}

  async write(item: StreamItem, arrivedAt: number): Promise<void> {
    if (item.kind === 'session') {
      this.size = item
      return
    }
    if (item.config) {
      this.config = item.data
      return
    }
    if (this.size === null || this.config === null || item.ptsUs === null) return
    const picture = { data: item.data, key: item.key, ptsUs: item.ptsUs, arrivedAt }
    // The encoder starts again when the screen turns, with other settings. They hold the size of the pictures.
    const { name: naming = defaultName, maxFileBytes = MAX_FILE_BYTES } = this.options
    const full = this.mp4 !== null && item.key && this.mp4.taken >= maxFileBytes
    if (this.mp4 !== null && !full && same(this.mp4.config, this.config)) {
      if (item.key || this.mp4.held + cost(item) <= MAX_HELD_BYTES) return this.mp4.add(picture)
      return this.closeFile(arrivedAt)
    }
    if (!item.key) return
    await this.closeFile(arrivedAt)
    if (codecOf(this.config) === null) throw new Error('it has no H.264 settings')
    const name = naming(this.files.length)
    // A player finds the settings in front of the first picture.
    picture.data = new Uint8Array(Buffer.concat([this.config, item.data]))
    const handle = await open(join(this.folder, name), 'w', 0o600)
    const mp4 = new Mp4(name, handle, this.config, this.size, picture, (bytes) => (this.bytes += bytes))
    this.mp4 = mp4
    this.files.push(mp4.file)
    await mp4.start()
  }

  /** `at` is when its last picture stopped being shown. */
  async closeFile(at = this.now()): Promise<void> {
    const { mp4 } = this
    this.mp4 = null
    await mp4?.close(at)
  }
}

const defaultName = (index: number): string => (index === 0 ? 'video.mp4' : `video-${index + 1}.mp4`)

/** The recording is whole, and could not be written again with its index. */
export class NoIndexError extends Error {
  constructor(
    readonly seconds: number,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
  }
}

/**
 * Writes a finished recording again with its index in front. A file made of fragments has no length in it, so some
 * players can't show or seek in it. Returns the length in seconds, or null when the file holds no picture.
 */
export async function withIndex(path: string): Promise<number | null> {
  const input = new Input({ source: new FilePathSource(path), formats: ALL_FORMATS })
  try {
    const track = await input.getPrimaryVideoTrack()
    const config = await track?.getDecoderConfig()
    if (track == null || config == null) return null
    const target = new BufferTarget()
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target })
    const source = new EncodedVideoPacketSource('avc')
    output.addVideoTrack(source)
    await output.start()
    let meta: FirstPacket = { decoderConfig: config }
    let seconds = 0
    for await (const packet of new EncodedPacketSink(track).packets()) {
      await source.add(packet, meta)
      meta = undefined
      seconds = Math.max(seconds, packet.timestamp + packet.duration)
    }
    if (seconds === 0) return null
    await output.finalize()
    try {
      await writeFile(`${path}.part`, new Uint8Array(target.buffer as ArrayBuffer), { mode: 0o600 })
      await rename(`${path}.part`, path)
    } catch (error) {
      // A full disk leaves half a file, which takes room that others need.
      await rm(`${path}.part`, { force: true }).catch(() => undefined)
      throw new NoIndexError(seconds, error)
    }
    return seconds
  } finally {
    input.dispose()
  }
}

export interface Recording {
  /** Ends it. `problem` says why the video is short, or that there is none. */
  stop(): Promise<{ files: VideoFile[]; problem: string | null }>
}

export interface RecordOptions extends Pick<VideoOptions, 'serial' | 'adb' | 'jar' | 'answerMs'> {
  folder: string
  now: () => number
}

/** Starts recording. A recording explains a result and never changes one, so its problems are only told. */
export async function startRecording(options: RecordOptions): Promise<Recording> {
  const { folder, now, ...video } = options
  const writer = new Mp4Writer(folder, now)
  let problem: string | null = null
  let queue = Promise.resolve()
  const add = (work: () => Promise<void>): void => {
    queue = queue.then(async () => {
      if (problem !== null) return
      await work()
    })
    queue = queue.catch((error: unknown) => {
      problem = `the video stopped: ${error instanceof Error ? error.message : String(error)}`
    })
  }
  const stream = await startVideo({
    ...video,
    ...ENCODER,
    onItem: (item) => {
      const arrivedAt = now()
      add(() => writer.write(item, arrivedAt))
    },
    onEnd: (error) => {
      const why = error === null ? 'the sim closed it' : error.message
      // After what already arrived is written.
      queue = queue.then(() => void (problem ??= `the video stopped: ${why}`))
    },
  })
  return {
    async stop() {
      await stream.stop()
      await queue
      await writer.closeFile().catch((error: unknown) => {
        problem ??= `the video could not be finished: ${error instanceof Error ? error.message : String(error)}`
      })
      // The file as it is plays too, so a failure here costs nothing.
      for (const { name } of writer.files) await withIndex(join(folder, name)).catch(() => undefined)
      if (writer.files.length === 0) problem ??= 'the sim sent no picture'
      return { files: writer.files, problem }
    },
  }
}
