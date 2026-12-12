// Reads the Hermes bytecode version of a stored bundle, for the console's release page (dashboard.md, "Release").

import { hermesVersion } from 'torq-protocol'

const HEADER = 12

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
