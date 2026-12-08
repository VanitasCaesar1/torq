// The Hermes bytecode version of a stored bundle, for the console's release page. A Hermes file starts with an 8-byte
// magic and a little-endian uint32 version, the same 12 bytes the native module compares (dashboard.md, "Release").

const HERMES_MAGIC = [0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f]
const HEADER = 12

/** The version in the first 12 bytes of a Hermes file, or null for anything shorter or without the magic. */
export function hermesVersion(head: Uint8Array): number | null {
  if (head.byteLength < HEADER || HERMES_MAGIC.some((byte, i) => head[i] !== byte)) return null
  return (head[8]! | (head[9]! << 8) | (head[10]! << 16) | (head[11]! << 24)) >>> 0
}

/**
 * Reads only the header of the bundle stored under `sha256`. Null when the bundle is not there, is not Hermes bytecode,
 * or cannot be read: the release page then shows a dash, and one unreadable bundle never fails the page.
 */
export async function bundleBytecodeVersion(bucket: R2Bucket, sha256: string): Promise<number | null> {
  try {
    const object = await bucket.get(sha256, { range: { offset: 0, length: HEADER } })
    if (!object) return null
    const head = new Uint8Array(HEADER)
    let have = 0
    const reader = object.body.getReader()
    try {
      // A range read is 12 bytes. The folder adapter has no range, so it stops reading once it has the header.
      while (have < HEADER) {
        const { done, value } = await reader.read()
        if (done) break
        const take = Math.min(value.byteLength, HEADER - have)
        head.set(value.subarray(0, take), have)
        have += take
      }
    } finally {
      await reader.cancel().catch(() => undefined)
    }
    return hermesVersion(head.subarray(0, have))
  } catch {
    return null
  }
}
