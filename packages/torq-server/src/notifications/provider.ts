import { toBase64Url } from '../encoding'

// What a provider sender tells the delivery code about one send. APNs and FCM each map their own answers (section 5's
// table) to one of these, so `senders.ts` writes delivery rows without knowing which provider answered.
export type Outcome =
  /** The provider accepted the push. `providerId` is the `apns-id` or the FCM message name. */
  | { kind: 'sent'; providerId: string | null }
  /** The device token is dead. `answeredAtMs` is APNs's `timestamp` for a 410. */
  | { kind: 'bounced'; reason: string; answeredAtMs?: number }
  /** Try again after `delayMs`. `pauseMs` also holds back every delivery of the sender (an FCM project quota). */
  | { kind: 'retry'; reason: string; delayMs: number; pauseMs?: number }
  /** A permanent refusal of this push. The token is kept. */
  | { kind: 'undelivered'; reason: string }
  /** The credential is refused: the delivery stays queued and the sender's breaker opens. */
  | { kind: 'breaker'; reason: string }

/** One try at a delivery as the sender sees it. `tries` counts the tries made before this one. */
export interface SendContext {
  tries: number
}

/** A retry delay with up to 20 percent of jitter added, so a burst of failures does not come back together. */
export function jittered(ms: number, random: () => number = Math.random): number {
  return Math.round(ms * (1 + random() * 0.2))
}

export const SECOND = 1000
export const MINUTE = 60 * SECOND

/**
 * The delay after the `tries`-th failed try (1 is the first), or null when the ladder is spent and the delivery ends
 * `undelivered`.
 */
export function ladder(steps: readonly number[], tries: number): number | null {
  const step = steps[tries - 1]
  return step === undefined ? null : jittered(step)
}

/** Signs a JWT with a CryptoKey: `header.payload.signature`, the signature in base64url. */
export async function signJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  key: CryptoKey,
  algorithm: Parameters<SubtleCrypto['sign']>[0],
): Promise<string> {
  const encoder = new TextEncoder()
  const head = toBase64Url(encoder.encode(JSON.stringify(header)))
  const body = toBase64Url(encoder.encode(JSON.stringify(payload)))
  const signature = await crypto.subtle.sign(algorithm, key, encoder.encode(`${head}.${body}`))
  return `${head}.${body}.${toBase64Url(new Uint8Array(signature))}`
}
