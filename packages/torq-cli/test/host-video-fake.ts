// A simulated scrcpy stream for the tests of a slot: it says what it was asked for and what was written to it, and
// sends what a test tells it to.
import type { StreamItem } from '../src/sim/scrcpy/packets'
import type { startVideo, VideoOptions } from '../src/sim/scrcpy/server'

export const session = (width: number, height: number): StreamItem => ({ kind: 'session', width, height })
export const config: StreamItem = {
  kind: 'packet',
  config: true,
  key: false,
  ptsUs: null,
  data: new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x29]),
}
export const picture = (ptsUs = 1, size = 4): StreamItem => ({
  kind: 'packet',
  config: false,
  key: true,
  ptsUs,
  data: new Uint8Array(size),
})

export interface FakeStream {
  options: VideoOptions
  written: Uint8Array[]
  stopped: boolean
  send(...items: StreamItem[]): void
  end(error?: Error): void
}

export class FakeStreams {
  readonly made: FakeStream[] = []
  /** `start live`, `stop check` and so on, in the order they happened. */
  readonly events: string[] = []
  /** Makes a start fail with these words. */
  fails: (options: VideoOptions) => string | null = () => null
  /** What a new stream sends by itself, a moment after it has started. */
  first: (options: VideoOptions) => StreamItem[] = (options) => [
    options.control ? session(576, 1280) : session(460, 1024),
    config,
    picture(),
  ]

  readonly start: typeof startVideo = async (options) => {
    const kind = options.control ? 'live' : 'check'
    const why = this.fails(options)
    this.events.push(`start ${kind}`)
    if (why !== null) throw new Error(why)
    const stream: FakeStream = {
      options,
      written: [],
      stopped: false,
      send: (...items) => {
        if (!stream.stopped) for (const item of items) options.onItem(item)
      },
      end: (error) => {
        if (!stream.stopped) options.onEnd(error ?? null)
      },
    }
    this.made.push(stream)
    setTimeout(() => stream.send(...this.first(options)), 0)
    return {
      write: (message) => void stream.written.push(message),
      stop: async () => {
        if (!stream.stopped) this.events.push(`stop ${kind}`)
        stream.stopped = true
      },
    }
  }
}
