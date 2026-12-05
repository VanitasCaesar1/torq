/**
 * Stand-ins for the parts of a feedback report the fixture can't hold, and a way to make one write fail or wait.
 *
 *  - The screenshot is an object in R2, which the SQL fixture can't fill. `mockScreenshot` answers its route with a
 *    generated PNG: a made-up phone screen, portrait, with no real content.
 *  - `interceptWrite` stands in front of one write (a reply, an erase) and lets it through to the real server, unless
 *    the test has asked it to fail or to wait.
 */
import { deflateSync } from 'node:zlib'
import type { Page } from '@playwright/test'

const CRC = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

const crc32 = (bytes: Uint8Array): number => {
  let c = 0xffffffff
  for (const byte of bytes) c = CRC[(c ^ byte) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const out = Buffer.alloc(8 + data.length + 4)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(crc32(body), 8 + data.length)
  return out
}

/** The colour of a pixel of the made-up screen: a header band, rows of cards, and a tab bar. Plain tints, no text. */
function pixel(x: number, y: number, width: number, height: number): [number, number, number] {
  if (y < height * 0.1) return [30, 41, 80]
  if (y > height * 0.92) return [238, 241, 247]
  const row = Math.floor((y - height * 0.12) / (height * 0.11))
  const inCard = (y - height * 0.12) % (height * 0.11) < height * 0.085 && x > width * 0.06 && x < width * 0.94
  if (inCard && row >= 0 && row < 7) return row === 2 ? [255, 236, 214] : [255, 255, 255]
  return [243, 245, 250]
}

/** A `width` × `height` RGB PNG of the made-up screen. */
export function screenPng(width = 390, height = 844): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) {
    const start = y * (width * 3 + 1)
    raw[start] = 0
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y, width, height)
      raw[start + 1 + x * 3] = r
      raw[start + 2 + x * 3] = g
      raw[start + 3 + x * 3] = b
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bit depth
  header[9] = 2 // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** Answers a report's screenshot route with the generated screen. */
export async function mockScreenshot(page: Page, appId = 'my-app', number = 9): Promise<void> {
  const body = screenPng()
  await page.route(`**/v1/dash/items/${appId}/${number}/screenshot`, (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body }),
  )
}

export interface Call {
  method: string
  path: string
  body: unknown
}

export interface Intercept {
  calls: Call[]
  /** The next request answers this status instead of reaching the server, once. */
  fail: (status?: number) => void
  /** Holds the next request until the returned function is called. */
  hold: () => () => void
}

/** Stands in front of one write. A request passes to the real server unless the test asked for it to fail or wait. */
export async function interceptWrite(page: Page, pattern: RegExp | string, method: string): Promise<Intercept> {
  const calls: Call[] = []
  let failing: number | null = null
  let gate: Promise<void> | null = null
  await page.route(pattern, async (route) => {
    const request = route.request()
    if (request.method() !== method) return route.fallback()
    const text = request.postData()
    calls.push({
      method,
      path: new URL(request.url()).pathname + new URL(request.url()).search,
      body: text ? (JSON.parse(text) as unknown) : null,
    })
    const held = gate
    gate = null
    if (held) await held
    const status = failing
    failing = null
    if (status !== null) {
      return route.fulfill({
        status,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'unavailable', message: 'the database is busy' }),
      })
    }
    return route.fallback()
  })
  return {
    calls,
    fail: (status = 503) => {
      failing = status
    },
    hold: () => {
      let release = () => {}
      gate = new Promise<void>((resolve) => (release = resolve))
      return release
    },
  }
}
