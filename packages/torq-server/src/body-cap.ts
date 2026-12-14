import { HttpError } from './http'

/**
 * Reads a request body of at most `max` bytes. A `content-length` over the cap is refused before anything is read, and
 * a body with no length (chunked) or a false one is cut off as soon as it passes the cap, so a Worker never buffers
 * more than `max` plus one chunk.
 */
export async function readCapped(request: Request, max: number, what: string): Promise<Uint8Array> {
  const tooLarge = () => new HttpError('payload_too_large', `${what} over ${max} bytes`)
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > max) throw tooLarge()
  if (!request.body) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let seen = 0
  const reader = request.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    seen += value.byteLength
    if (seen > max) {
      await reader.cancel().catch(() => undefined)
      throw tooLarge()
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(seen)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}
