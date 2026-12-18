// Message, run and trigger ids: ULIDs, so rows sort by creation time and an id says nothing about its recipient.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

let lastTime = -1
/** The random part of the last id, as 16 values of 5 bits. */
let lastTail: number[] = []

/**
 * A ULID: 48 bits of time then 80 random bits, 26 characters of Crockford base32. Ids made in the same millisecond
 * count up from one another, so the messages one step writes sort in the order they were written.
 */
export function ulid(nowMs: number = Date.now()): string {
  const now = Math.floor(nowMs)
  let time = ''
  let rest = now
  for (let i = 0; i < 10; i++) {
    time = ALPHABET[rest % 32] + time
    rest = Math.floor(rest / 32)
  }
  if (now === lastTime) {
    for (let i = lastTail.length - 1; i >= 0; i--) {
      if ((lastTail[i] as number) < 31) {
        lastTail[i] = (lastTail[i] as number) + 1
        break
      }
      lastTail[i] = 0
    }
  } else {
    lastTime = now
    lastTail = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte % 32)
  }
  return time + lastTail.map((value) => ALPHABET[value]).join('')
}
