// The Hermes bytecode header. A Hermes file starts with an 8-byte magic and a little-endian uint32 version, the same 12
// bytes the native module compares. The device Worker, the CLI and the end-to-end harness all read it from here.

export const HERMES_MAGIC = [0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f] as const
const HEADER = 12

/** The version in the first 12 bytes of a Hermes file, or null for anything shorter or without the magic. */
export function hermesVersion(head: Uint8Array): number | null {
  if (head.byteLength < HEADER || HERMES_MAGIC.some((byte, i) => head[i] !== byte)) return null
  return (head[8]! | (head[9]! << 8) | (head[10]! << 16) | (head[11]! << 24)) >>> 0
}
