// Server keys and statements for the protocol v2 tests. Every key is generated here; none is stored anywhere.
import {
  base64UrlEncode,
  generateKeyPair,
  pemToDer,
  signStatement,
  statementText,
  verifyLaunchEnvelope,
  type LaunchRequest,
} from 'torq-protocol'
import { admin, launchBody, type Target } from './helpers'
import { env } from './target'

export const SERVER = 'https://torq.test'

/** A server key as the secret holds it (the base64 of the PKCS #8 DER) and as health and statements name it. */
export interface TestServerKey {
  secret: string
  keyId: string
  spki: string
}

export async function newServerKey(): Promise<TestServerKey> {
  const pair = await generateKeyPair()
  const der = pemToDer(pair.privatePem, 'PRIVATE KEY')
  return { secret: btoa(String.fromCharCode(...der)), keyId: pair.keyId, spki: pair.publicSpkiBase64 }
}

export interface ReleaseKey {
  privatePem: string
  /** `<keyId>:<base64 SPKI>`, as the native config's `PublicKeys` lists it. */
  line: string
}

export async function newReleaseKey(): Promise<ReleaseKey> {
  const pair = await generateKeyPair()
  return { privatePem: pair.privatePem, line: `${pair.keyId}:${pair.publicSpkiBase64}` }
}

type KeyVars = Pick<typeof env, 'TORQ_SERVER_KEY_A' | 'TORQ_SERVER_KEY_B' | 'TORQ_SERVER_KEY_CURRENT'>
const NAMES = ['TORQ_SERVER_KEY_A', 'TORQ_SERVER_KEY_B', 'TORQ_SERVER_KEY_CURRENT'] as const

/** Sets the key secrets in `env` for `fn`, and puts back what was there. The server keys its cache by their values. */
export async function withKeys<T>(vars: Partial<KeyVars>, fn: () => Promise<T>): Promise<T> {
  const before = Object.fromEntries(NAMES.map((name) => [name, env[name]])) as Partial<KeyVars>
  for (const name of NAMES) env[name] = vars[name]
  try {
    return await fn()
  } finally {
    for (const name of NAMES) env[name] = before[name]
  }
}

export interface Certified {
  text: string
  signature: string
  seq: number
}

/** A statement for `key` that the release key signed. `seq` defaults to now, in seconds. */
export async function certify(
  appId: string,
  key: TestServerKey,
  release: ReleaseKey,
  options: { seq?: number; server?: string } = {},
): Promise<Certified> {
  const seq = options.seq ?? Math.floor(Date.now() / 1000)
  const text = statementText({ appId, key: key.spki, seq, server: options.server ?? SERVER, v: 1 })
  return { text, signature: await signStatement(text, release.privatePem), seq }
}

export function putStatement(appId: string, statement: string, signature: string, init: RequestInit = {}) {
  return admin(`/v1/admin/server-statements/${appId}`, {
    method: 'PUT',
    body: JSON.stringify({ statement, signature }),
    ...init,
  })
}

/** A v2 launch request body, as the exact string a device would send, with a fresh nonce. */
export function v2Body(target: Target, overrides: Partial<LaunchRequest> = {}): string {
  const nonce = base64UrlEncode(crypto.getRandomValues(new Uint8Array(16)))
  return JSON.stringify(launchBody(target, { nonce, framework: 'nitro-ui', ...overrides }))
}

/** Checks a response body as a binary with signed answers would. */
export function check(
  release: ReleaseKey,
  appId: string,
  status: number,
  requestBody: string,
  envelope: string,
  statementSeq = 0,
) {
  return verifyLaunchEnvelope(
    { releasePublicKeys: [release.line], appId, server: SERVER, statementSeq },
    status,
    new TextEncoder().encode(requestBody),
    envelope,
  )
}
