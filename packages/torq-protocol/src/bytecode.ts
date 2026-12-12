// The Hermes bytecode header. A Hermes file starts with an 8-byte magic and a little-endian uint32 version, the same 12
// bytes the native module compares. The device Worker, the CLI and the end-to-end harness all read it from here.

export const HERMES_MAGIC = [0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f] as const
const HEADER = 12

/** The version in the first 12 bytes of a Hermes file, or null for anything shorter or without the magic. */
export function hermesVersion(head: Uint8Array): number | null {
  if (head.byteLength < HEADER || HERMES_MAGIC.some((byte, i) => head[i] !== byte)) return null
  return (head[8]! | (head[9]! << 8) | (head[10]! << 16) | (head[11]! << 24)) >>> 0
}

const SOURCE_HASH_START = 12
const SOURCE_HASH_END = 32

/**
 * The 20-byte source hash of a Hermes file as lowercase hex, or null for a file that is too short or has no magic. The
 * header is `magic` (8 bytes), `version` (uint32), `sourceHash` (20 bytes: the SHA-1 of the JavaScript that was
 * compiled), then `fileLength` (uint32), as in Hermes' `BytecodeFileFormat.h`. That header is not in this repository's
 * dependencies, so the layout was checked against real files: two compiles of one source at different input paths share
 * bytes 12 to 32 and differ from byte 32, and a source with one more line differs from byte 12.
 *
 * It is how two builds of one JavaScript are told apart from the bytes: hermesc also records the absolute path of its
 * input file in the bytecode, so the whole files differ between build folders.
 */
export function hermesSourceHash(bytes: Uint8Array): string | null {
  if (hermesVersion(bytes) === null || bytes.byteLength < SOURCE_HASH_END) return null
  return Array.from(bytes.subarray(SOURCE_HASH_START, SOURCE_HASH_END), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
}
