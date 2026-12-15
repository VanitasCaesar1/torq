// Reads a request body whose length the client declared (error-reports.md, "Console routes"). The console Worker imports
// this file, so it must not import `node:*`; the device Worker does not import it at all.
import { sha256Hex } from 'torq-protocol'
import { HttpError, badRequest } from './http'

/** Thrown by the folder adapter's `put` when the bytes it wrote do not have the SHA-256 it was given. */
export class HashMismatchError extends Error {
  constructor(message = 'the body does not have the SHA-256 sent with it') {
    super(message)
    this.name = 'HashMismatchError'
  }
}

/** R2 refuses a body whose SHA-256 differs with error 10037 ("BadDigest"); the folder adapter throws its own class. */
export function isHashMismatch(error: unknown): boolean {
  return error instanceof HashMismatchError || (error instanceof Error && /\(10037\)/.test(error.message))
}

const tooLarge = (message: string): HttpError => new HttpError('payload_too_large', message)

/** The declared length. `ERROR_CODES` has no 411 code, so a missing one is a 400. */
function declaredLength(request: Request, maxBytes: number): number {
  const header = request.headers.get('content-length')
  if (header === null || !/^\d{1,15}$/.test(header.trim())) throw badRequest('content-length required')
  const length = Number(header)
  if (length > maxBytes) throw tooLarge(`the body is over ${maxBytes} bytes`)
  return length
}

/**
 * Passes the body's chunks on and fails the stream with a 413 once they add up to more than `length` bytes. A body that
 * ends short is left to the reader: R2 and the folder adapter hash what they received. Behind a `FixedLengthStream` the
 * error reaches the reader as a copy, so a caller tells it by its `code`, not with `instanceof`.
 */
function limited(source: ReadableStream<Uint8Array>, length: number): ReadableStream<Uint8Array> {
  let seen = 0
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength
      if (seen > length) throw tooLarge('the body is longer than its content-length')
      controller.enqueue(chunk)
    },
  })
  return source.pipeThrough(counter)
}

/** Reads the whole body and checks its SHA-256. For small bodies that must be parsed. */
export async function readUploadBody(
  request: Request,
  options: { sha256: string; maxBytes: number },
): Promise<Uint8Array> {
  const length = declaredLength(request, options.maxBytes)
  const bytes = new Uint8Array(length)
  let offset = 0
  if (request.body) {
    const reader = limited(request.body, length).getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes.set(value, offset)
      offset += value.byteLength
    }
  }
  const body = bytes.subarray(0, offset)
  if ((await sha256Hex(body)) !== options.sha256.toLowerCase()) {
    throw new HttpError('hash_mismatch', 'the body does not have the SHA-256 sent with it')
  }
  return body
}

/**
 * Checks the length and returns the body unread, for R2 to store and hash. On Cloudflare the stream is the fixed-length
 * kind, which R2 requires; a body that runs past its length fails with a 413 as it is read.
 */
export function streamUploadBody(
  request: Request,
  options: { maxBytes: number },
): { body: ReadableStream<Uint8Array>; length: number } {
  const length = declaredLength(request, options.maxBytes)
  let body = limited(request.body ?? new Blob([]).stream(), length)
  if (typeof FixedLengthStream !== 'undefined') body = body.pipeThrough(new FixedLengthStream(length))
  return { body, length }
}
