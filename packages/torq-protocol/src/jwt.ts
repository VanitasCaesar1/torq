// JWT signing for the store APIs, with WebCrypto only, so it runs in Workers, Bun and Node. Adapted from the APNs and FCM
// senders in torq-server (`notifications/apns.ts`, `fcm.ts`, `provider.ts`); those are switched over in a later change.
import { base64UrlEncode, pemToDer } from './signing'

const encoder = new TextEncoder()
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'

const encodePart = (value: unknown): string => base64UrlEncode(encoder.encode(JSON.stringify(value)))

/**
 * Signs `header.claims` with an ES256 key (P-256, PKCS #8 PEM) and returns the compact JWT. WebCrypto gives the raw
 * `r || s` signature that JWS needs. The error never repeats the key.
 */
export async function signEs256Jwt(
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
  pkcs8Pem: string,
): Promise<string> {
  let key: CryptoKey
  try {
    key = await crypto.subtle.importKey(
      'pkcs8',
      pemToDer(pkcs8Pem, 'PRIVATE KEY'),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign'],
    )
  } catch {
    throw new Error('could not read the private key: expected an unencrypted PKCS #8 P-256 key')
  }
  const unsigned = `${encodePart({ ...header, alg: 'ES256' })}.${encodePart(claims)}`
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, encoder.encode(unsigned))
  return `${unsigned}.${base64UrlEncode(new Uint8Array(signature))}`
}

/** Signs a JWT with RS256, which Google's service accounts use. */
async function signRs256Jwt(claims: Record<string, unknown>, pkcs8Pem: string): Promise<string> {
  let key: CryptoKey
  try {
    key = await crypto.subtle.importKey(
      'pkcs8',
      pemToDer(pkcs8Pem, 'PRIVATE KEY'),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign'],
    )
  } catch {
    throw new Error('could not read the service account private key: expected an unencrypted PKCS #8 RSA key')
  }
  const unsigned = `${encodePart({ alg: 'RS256', typ: 'JWT' })}.${encodePart(claims)}`
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(unsigned))
  return `${unsigned}.${base64UrlEncode(new Uint8Array(signature))}`
}

/**
 * Trades a Google service account key (its JSON text) for an access token with `scope`. `fetch` is passed in so tests
 * and the CLI choose the network. Errors name the status and Google's error code, never the key or the answer's text.
 */
export async function googleServiceAccountToken(
  serviceAccountJson: string,
  scope: string,
  fetchFn: typeof fetch,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  let account: { client_email?: unknown; private_key?: unknown }
  try {
    account = JSON.parse(serviceAccountJson) as typeof account
  } catch {
    throw new Error('the service account key is not valid JSON')
  }
  if (typeof account.client_email !== 'string' || typeof account.private_key !== 'string')
    throw new Error('the service account key has no client_email or private_key')
  const assertion = await signRs256Jwt(
    { iss: account.client_email, scope, aud: GOOGLE_TOKEN_URL, iat: nowSeconds, exp: nowSeconds + 3600 },
    account.private_key,
  )
  const response = await fetchFn(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
  })
  let answer: { access_token?: unknown; error?: unknown } = {}
  try {
    answer = (await response.json()) as typeof answer
  } catch {}
  if (!response.ok) {
    const code = typeof answer.error === 'string' && /^[a-z_]{1,40}$/.test(answer.error) ? `: ${answer.error}` : ''
    throw new Error(`Google refused the service account (${response.status}${code})`)
  }
  if (typeof answer.access_token !== 'string' || answer.access_token === '')
    throw new Error('Google answered without an access token')
  return answer.access_token
}
