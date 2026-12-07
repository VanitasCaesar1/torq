// The body of `GET /v1/health` (protocol-v2.md, "Server"). The device Worker, and the Docker process, add the server
// key fields; the console Worker on Cloudflare holds no keys and leaves them out.
import type { HealthResponse } from 'torq-protocol'
import { serverKeys, type KeyEnv } from './server-key'

/** The launch protocol version this server speaks. A later protocol raises it. */
export const PROTOCOL = 2

export async function healthBody(env: KeyEnv, { keys }: { keys: boolean }): Promise<HealthResponse> {
  const base: HealthResponse = { ok: true, version: __TORQ_VERSION__, schema: __TORQ_SCHEMA__, protocol: PROTOCOL }
  if (!keys) return base
  const { current, previous, errors } = await serverKeys(env)
  return {
    ...base,
    serverKey: current ? `${current.keyId}:${current.spki}` : null,
    serverKeySlot: current?.slot ?? null,
    previousServerKeyId: previous?.keyId ?? null,
    previousServerKeySlot: previous?.slot ?? null,
    ...(errors.length > 0 ? { serverKeyError: errors.join('; ') } : {}),
  }
}
