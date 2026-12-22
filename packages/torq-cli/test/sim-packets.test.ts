// The stream reader of the recorder. `turned.scrcpy` holds 24 pictures an Android 15 emulator encoded in a spike run and
// 6 of a turned screen, in scrcpy 5.1's packets.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { StreamReader, type StreamItem } from '../src/sim/scrcpy/packets'

const stream = new Uint8Array(readFileSync(join(import.meta.dir, 'fixtures/sim/turned.scrcpy')))
const kinds = (items: StreamItem[]): string[] =>
  items.map((item) =>
    item.kind === 'session' ? `${item.width}x${item.height}` : item.config ? 'config' : item.key ? 'key' : 'picture',
  )

describe('StreamReader', () => {
  test('reads sizes, settings and pictures', () => {
    const items = new StreamReader().feed(stream)
    const all = kinds(items)
    expect(all.slice(0, 4)).toEqual(['484x1024', 'config', 'key', 'picture'])
    expect(all.filter((kind) => kind === 'key' || kind === 'picture')).toHaveLength(30)
    expect(all.indexOf('1024x484')).toBe(26)
    const pictures = items.flatMap((item) => (item.kind === 'packet' && item.ptsUs !== null ? [item.ptsUs] : []))
    expect(pictures[0]).toBe(5_000_000)
    expect(pictures).toEqual([...pictures].sort((a, b) => a - b))
  })

  test.each([1, 7, 1000])('gives the same whatever the chunks: %i bytes', (size) => {
    const reader = new StreamReader()
    const items: StreamItem[] = []
    // One byte at a time needs only the first packets to prove it.
    const bytes = size === 1 ? stream.subarray(0, 4000) : stream
    for (let at = 0; at < bytes.length; at += size) items.push(...reader.feed(bytes.subarray(at, at + size)))
    expect(items).toEqual(new StreamReader().feed(bytes))
  })

  test('keeps a time longer than 32 bits', () => {
    const bytes = new Uint8Array(5 + 12 + 1)
    const view = new DataView(bytes.buffer)
    view.setUint32(1, 0x68323634)
    view.setBigUint64(5, (1n << 61n) | 5_000_000_000_123n)
    view.setUint32(13, 1)
    expect(new StreamReader().feed(bytes)).toEqual([
      { kind: 'packet', config: false, key: true, ptsUs: 5_000_000_000_123, data: new Uint8Array(1) },
    ])
  })

  test('refuses another codec, and a packet of an impossible size', () => {
    expect(() => new StreamReader().feed(new TextEncoder().encode('\0h265'))).toThrow('not H.264')
    const wrong = new Uint8Array(17)
    new DataView(wrong.buffer).setUint32(1, 0x68323634)
    new DataView(wrong.buffer).setUint32(13, 0x7fffffff)
    expect(() => new StreamReader().feed(wrong)).toThrow('a packet of 2147483647 bytes')
  })
})
