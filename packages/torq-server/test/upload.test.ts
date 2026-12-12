import { sha256Hex } from 'torq-protocol'
import { describe, expect, it } from 'vitest'
import type { HttpError } from '../src/http'
import { readUploadBody, streamUploadBody } from '../src/upload'

const BYTES = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])

/** A PUT whose `content-length` is whatever the test says, because a client can send a header that lies. */
function put(body: Uint8Array, contentLength: string | null = String(body.byteLength)): Request {
  const headers = new Headers()
  if (contentLength !== null) headers.set('content-length', contentLength)
  return new Request('https://console.test/upload', { method: 'PUT', body, headers })
}

/** What a function throws, or null. */
async function thrown(run: () => unknown): Promise<unknown> {
  try {
    await run()
    return null
  } catch (error) {
    return error
  }
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<number> {
  let total = 0
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return total
    total += value.byteLength
  }
}

function expectHttp(error: unknown, code: string): void {
  expect(error).toBeInstanceOf(Error)
  expect((error as HttpError).code).toBe(code)
}

describe('upload helpers', () => {
  it('a missing or malformed content-length gives 400 invalid_request', async () => {
    for (const length of [null, '', 'abc', '-1', '1.5']) {
      expectHttp(await thrown(() => streamUploadBody(put(BYTES, length), { maxBytes: 100 })), 'invalid_request')
      const hash = await sha256Hex(BYTES)
      expectHttp(
        await thrown(() => readUploadBody(put(BYTES, length), { sha256: hash, maxBytes: 100 })),
        'invalid_request',
      )
    }
  })

  it('a content-length over maxBytes gives 413 payload_too_large, before the body is read', async () => {
    expectHttp(await thrown(() => streamUploadBody(put(BYTES), { maxBytes: 9 })), 'payload_too_large')
    expectHttp(
      await thrown(() => readUploadBody(put(BYTES), { sha256: 'a'.repeat(64), maxBytes: 9 })),
      'payload_too_large',
    )
  })

  it('a body longer than its content-length gives 413 payload_too_large', async () => {
    const stream = streamUploadBody(put(BYTES, '4'), { maxBytes: 100 })
    expect(stream.length).toBe(4)
    expectHttp(await thrown(() => drain(stream.body)), 'payload_too_large')
    expectHttp(
      await thrown(async () => readUploadBody(put(BYTES, '4'), { sha256: await sha256Hex(BYTES), maxBytes: 100 })),
      'payload_too_large',
    )
  })

  it('streamUploadBody returns the whole body and its length', async () => {
    const { body, length } = streamUploadBody(put(BYTES), { maxBytes: 100 })
    expect(length).toBe(10)
    expect(await drain(body)).toBe(10)
  })

  it('readUploadBody returns the bytes when the hash matches, in either case', async () => {
    const hash = await sha256Hex(BYTES)
    expect(Array.from(await readUploadBody(put(BYTES), { sha256: hash, maxBytes: 100 }))).toEqual(Array.from(BYTES))
    expect(await readUploadBody(put(BYTES), { sha256: hash.toUpperCase(), maxBytes: 100 })).toHaveLength(10)
  })

  it('readUploadBody with a wrong hash gives 400 hash_mismatch', async () => {
    expectHttp(
      await thrown(() => readUploadBody(put(BYTES), { sha256: 'a'.repeat(64), maxBytes: 100 })),
      'hash_mismatch',
    )
  })
})
