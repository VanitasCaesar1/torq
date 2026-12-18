// Message, run and trigger ids: ULIDs, so rows sort by creation time and an id says nothing about its recipient.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** A ULID: 48 bits of time then 80 random bits, 26 characters of Crockford base32. */
export function ulid(nowMs: number = Date.now()): string {
  let time = ''
  let rest = Math.floor(nowMs)
  for (let i = 0; i < 10; i++) {
    time = ALPHABET[rest % 32] + time
    rest = Math.floor(rest / 32)
  }
  const random = crypto.getRandomValues(new Uint8Array(16))
  let tail = ''
  for (const byte of random) tail += ALPHABET[byte % 32]
  return time + tail
}
