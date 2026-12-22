// Reads the video stream of scrcpy's server 5.1 (doc/develop.md and Streamer.java at tag v5.1): one empty byte, the
// codec's name, then packets with a header of 12 bytes. A session packet says the size of the pictures that follow; a
// new one comes when the screen turns.

export type StreamItem =
  | { kind: 'session'; width: number; height: number }
  /** `config` holds the decoder's settings (SPS and PPS), not a picture. `ptsUs` is null for it. */
  | { kind: 'packet'; config: boolean; key: boolean; ptsUs: number | null; data: Uint8Array }

const HEADER = 12
const H264 = 0x68323634
/** A picture is far smaller. A larger number means that the stream was read at the wrong place. */
const MAX_PACKET = 16 * 1024 * 1024

const SESSION = 0x80000000
const CONFIG = 0x40000000
const KEY = 0x20000000

export class StreamReader {
  private rest = new Uint8Array(0)
  private started = false

  /** Takes the next bytes and returns what is complete. Throws when the bytes are not this protocol. */
  feed(chunk: Uint8Array): StreamItem[] {
    const bytes = new Uint8Array(this.rest.length + chunk.length)
    bytes.set(this.rest)
    bytes.set(chunk, this.rest.length)
    const view = new DataView(bytes.buffer)
    const items: StreamItem[] = []
    let at = 0
    if (!this.started) {
      if (bytes.length < 5) {
        this.rest = bytes
        return items
      }
      if (view.getUint32(1) !== H264) throw new Error(`scrcpy sent codec ${view.getUint32(1).toString(16)}, not H.264`)
      this.started = true
      at = 5
    }
    while (bytes.length - at >= HEADER) {
      const flags = view.getUint32(at)
      if ((flags & SESSION) !== 0) {
        items.push({ kind: 'session', width: view.getUint32(at + 4), height: view.getUint32(at + 8) })
        at += HEADER
        continue
      }
      const size = view.getUint32(at + 8)
      if (size === 0 || size > MAX_PACKET) throw new Error(`scrcpy sent a packet of ${size} bytes`)
      if (bytes.length - at - HEADER < size) break
      const config = (flags & CONFIG) !== 0
      items.push({
        kind: 'packet',
        config,
        key: (flags & KEY) !== 0,
        ptsUs: config ? null : (flags & 0x1fffffff) * 2 ** 32 + view.getUint32(at + 4),
        data: bytes.slice(at + HEADER, at + HEADER + size),
      })
      at += HEADER + size
    }
    this.rest = bytes.slice(at)
    return items
  }
}
