// The sim's screen: H.264 as Annex B from the live connection, decoded and drawn on a canvas as each picture comes.
// Nothing here goes through React.
import type { Picture, StreamSettings } from '../../../torq-cli/src/sim/host/protocol'
import type { BINARY } from '../../../torq-cli/src/sim/host/protocol'

const KIND = { settings: 0x01, picture: 0x02 } as const satisfies Pick<typeof BINARY, 'settings' | 'picture'>

export type Frame = ({ kind: 'settings' } & StreamSettings) | ({ kind: 'picture' } & Picture)

/** One binary message, as `encodeSettings` and `encodePicture` of the gate make it. Null for anything else. */
export function readFrame(data: ArrayBuffer): Frame | null {
  const bytes = new Uint8Array(data)
  const view = new DataView(data)
  if (bytes[0] === KIND.settings && bytes.length > 5)
    return { kind: 'settings', width: view.getUint16(1), height: view.getUint16(3), config: bytes.subarray(5) }
  if (bytes[0] === KIND.picture && bytes.length > 10)
    return { kind: 'picture', key: bytes[1] === 1, ptsUs: Number(view.getBigUint64(2)), data: bytes.subarray(10) }
  return null
}

/** `avc1.` and the profile, compatibility and level bytes of the SPS. Null without an SPS. */
export function codecOf(config: Uint8Array): string | null {
  for (let at = 0; at + 6 < config.length; at++) {
    if (config[at] !== 0 || config[at + 1] !== 0 || config[at + 2] !== 1 || ((config[at + 3] as number) & 0x1f) !== 7)
      continue
    const bytes = [...config.subarray(at + 4, at + 7)]
    return `avc1.${bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('')}`
  }
  return null
}

/** A second failure this soon after one is a browser that cannot. */
const AGAIN_MS = 60_000

/** A queue this long is behind, and a picture that stands alone lets it start again. */
const BEHIND = 2

export interface Screen {
  feed: (data: ArrayBuffer) => void
  close: () => void
}

export function openScreen(options: {
  Decoder: typeof VideoDecoder
  Chunk: typeof EncodedVideoChunk
  size: (width: number, height: number) => void
  draw: (frame: VideoFrame) => void
  /** This browser cannot show the stream. */
  cannot: () => void
  /** Connects again. The gate then sends its kept pictures, the only ones a new decoder can start from. */
  again: () => void
  now?: () => number
}): Screen {
  const now = options.now ?? (() => performance.now())
  let decoder: VideoDecoder | null = null
  let settings: (StreamSettings & { codec: string }) | null = null
  let needsKey = true
  let failedAt = -Infinity
  let dead = false
  /** Pictures wait here while the browser is asked whether it takes the codec. */
  let asking: Picture[] | null = null

  function fail(): void {
    if (dead) return
    dead = true
    shut()
    options.cannot()
  }

  function shut(): void {
    if (decoder !== null && decoder.state !== 'closed') decoder.close()
    decoder = null
  }

  function start(): void {
    if (settings === null || dead) return
    shut()
    needsKey = true
    decoder = new options.Decoder({
      output(frame) {
        options.draw(frame)
        frame.close()
      },
      // One failure may be one bad picture. No picture that stands alone comes while the screen is still, so a new
      // decoder would wait for ever: the connection is opened again instead.
      error() {
        if (now() - failedAt < AGAIN_MS) return fail()
        failedAt = now()
        shut()
        settings = null
        options.again()
      },
    })
    decoder.configure({
      codec: settings.codec,
      codedWidth: settings.width,
      codedHeight: settings.height,
      optimizeForLatency: true,
    })
  }

  function decode(picture: Picture): void {
    if (dead || settings === null) return
    if (picture.key && decoder !== null && decoder.decodeQueueSize > BEHIND) start()
    if (decoder === null || decoder.state !== 'configured' || (needsKey && !picture.key)) return
    needsKey = false
    // Annex B without a description: a picture that stands alone carries the settings in front.
    let data = picture.data
    if (picture.key) {
      data = new Uint8Array(settings.config.length + picture.data.length)
      data.set(settings.config)
      data.set(picture.data, settings.config.length)
    }
    try {
      decoder.decode(new options.Chunk({ type: picture.key ? 'key' : 'delta', timestamp: picture.ptsUs, data }))
    } catch {
      fail()
    }
  }

  async function take(next: StreamSettings): Promise<void> {
    const codec = codecOf(next.config)
    if (codec === null) return fail()
    const waiting: Picture[] = []
    asking = waiting
    settings = null
    shut()
    const supported = await options.Decoder.isConfigSupported({
      codec,
      codedWidth: next.width,
      codedHeight: next.height,
    }).then(
      (answer) => answer.supported === true,
      () => false,
    )
    // Newer settings arrived while this was asked.
    if (asking !== waiting || dead) return
    asking = null
    if (!supported) return fail()
    settings = { ...next, config: next.config.slice(), codec }
    options.size(next.width, next.height)
    start()
    for (const picture of waiting) decode(picture)
  }

  return {
    feed(data) {
      const frame = readFrame(data)
      if (frame === null || dead) return
      if (frame.kind === 'settings') void take(frame)
      else if (asking !== null) asking.push(frame)
      else decode(frame)
    },
    close() {
      dead = true
      asking = null
      shut()
    },
  }
}
