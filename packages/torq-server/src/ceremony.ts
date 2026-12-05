// What the sign-in routes and the console's passkey routes share: reading a JSON body, the relying party, the
// single-use challenges, and checking a registration or an assertion.
import { generateRegistrationOptions, verifyAuthenticationResponse } from '@simplewebauthn/server'
import type { AuthenticationResponseJSON, AuthenticatorTransportFuture } from '@simplewebauthn/server'
import { isDevRequest, requestNow } from './clock'
import { cookieNames, readCookies, setCookie } from './cookies'
import { randomToken, toBase64Url } from './encoding'
import type { ConsoleEnv } from './env'
import { HttpError, readJson } from './http'

const CHALLENGE_SECONDS = 5 * 60
export const CEREMONY_TIMEOUT_MS = 60_000
const MAX_NAME_LENGTH = 60
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function readBody(request: Request): Promise<Record<string, unknown>> {
  const body = await readJson(request, { requireJsonType: true })
  if (!isRecord(body)) throw new HttpError('invalid_request', 'body must be an object')
  return body
}

/** The relying party id is the console's host name, and the origin is the console's own. */
export function relyingParty(request: Request): { rpID: string; origin: string } {
  const url = new URL(request.url)
  return { rpID: url.hostname, origin: url.origin }
}

/** `Torq <deployment name>`, where a deployment nobody has named is known by its console's host. */
export async function relyingPartyName(env: ConsoleEnv, request: Request): Promise<string> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'name'").first<{ value: string }>()
  return `Torq ${row?.value ?? new URL(request.url).hostname}`
}

export interface ChallengeRow {
  challenge: string
  token_hash: string | null
  user_id: string | null
}

/** Stores a challenge for 5 minutes, drops expired ones, and returns the cookie that names it. */
export async function storeChallenge(
  env: ConsoleEnv,
  request: Request,
  challenge: {
    kind: 'registration' | 'authentication'
    value: string
    tokenHash: string | null
    userId: string | null
  },
): Promise<string> {
  const now = requestNow(env, request)
  const id = randomToken(16)
  await env.DB.batch([
    // Expired challenges never get used; pruning here keeps the table small until the checks job takes it over.
    env.DB.prepare('DELETE FROM auth_challenges WHERE expires_at < ?').bind(now.toISOString()),
    env.DB.prepare(
      'INSERT INTO auth_challenges (id, kind, challenge, token_hash, user_id, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(
      id,
      challenge.kind,
      challenge.value,
      challenge.tokenHash,
      challenge.userId,
      new Date(now.getTime() + CHALLENGE_SECONDS * 1000).toISOString(),
    ),
  ])
  const dev = isDevRequest(env, request)
  return setCookie(cookieNames(dev).challenge, id, CHALLENGE_SECONDS, dev)
}

/**
 * Takes the challenge the browser's cookie names. A challenge is single use: the row is gone after the first read,
 * whether or not the answer turns out to be valid, and only a challenge of the same ceremony kind is returned.
 */
export async function takeChallenge(
  env: ConsoleEnv,
  request: Request,
  kind: 'registration' | 'authentication',
): Promise<ChallengeRow | null> {
  const id = readCookies(request)[cookieNames(isDevRequest(env, request)).challenge]
  if (!id) return null
  const { results } = await env.DB.prepare(
    'DELETE FROM auth_challenges WHERE id = ? AND kind = ? AND expires_at > ? RETURNING challenge, token_hash, user_id',
  )
    .bind(id, kind, requestNow(env, request).toISOString())
    .all<ChallengeRow>()
  return results[0] ?? null
}

/** A WebAuthn response from the browser: an object with a string id. Its other fields are checked by the library. */
export function credentialOf(body: Record<string, unknown>): { id: string } & Record<string, unknown> {
  const credential = body.credential
  if (!isRecord(credential) || typeof credential.id !== 'string') {
    throw new HttpError('invalid_request', 'credential is missing')
  }
  return credential as { id: string } & Record<string, unknown>
}

/** A name is 1 to 60 characters once trimmed. */
export function memberName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : ''
  if (name === '' || Array.from(name).length > MAX_NAME_LENGTH) {
    throw new HttpError('invalid_request', `name must be 1 to ${MAX_NAME_LENGTH} characters`)
  }
  return name
}

export type KnownPasskey = {
  id: string
  user_id: string
  public_key: ArrayBuffer | number[]
  sign_count: number
  transports: string | null
}

export async function findPasskey(env: ConsoleEnv, credentialId: string): Promise<KnownPasskey | null> {
  return env.DB.prepare('SELECT id, user_id, public_key, sign_count, transports FROM passkeys WHERE id = ?')
    .bind(credentialId)
    .first<KnownPasskey>()
}

export function transportsOf(text: string | null): AuthenticatorTransportFuture[] | undefined {
  return text ? (text.split(',') as AuthenticatorTransportFuture[]) : undefined
}

/** Checks an assertion against a stored passkey. Returns the new signature counter, or null. */
export async function verifyAssertion(
  request: Request,
  credential: Record<string, unknown>,
  passkey: KnownPasskey,
  challenge: string,
): Promise<number | null> {
  const { rpID, origin } = relyingParty(request)
  const handle = (credential.response as { userHandle?: unknown } | undefined)?.userHandle
  // A discoverable credential names its member. If it names another one, the assertion isn't this passkey's.
  if (typeof handle === 'string' && handle !== passkey.user_id) return null
  const verified = await verifyAuthenticationResponse({
    response: credential as unknown as AuthenticationResponseJSON,
    expectedChallenge: challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: true,
    credential: {
      id: passkey.id,
      publicKey: new Uint8Array(passkey.public_key),
      counter: passkey.sign_count,
      transports: transportsOf(passkey.transports),
    },
  }).catch(() => null)
  return verified?.verified ? verified.authenticationInfo.newCounter : null
}

/**
 * WebAuthn registration options for a member. The member id is the user handle: 16 random bytes, in base64url. No email
 * or user name is used. A passkey the member already has is listed in `exclude`, so the authenticator won't register it
 * twice.
 */
export async function registrationOptions(
  env: ConsoleEnv,
  request: Request,
  handle: Uint8Array<ArrayBuffer>,
  exclude: { id: string; transports: string | null }[] = [],
) {
  const userId = toBase64Url(handle)
  return generateRegistrationOptions({
    rpName: await relyingPartyName(env, request),
    rpID: relyingParty(request).rpID,
    userName: `member-${userId.slice(0, 8)}`,
    userID: handle,
    attestationType: 'none',
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    supportedAlgorithmIDs: [-7, -257],
    timeout: CEREMONY_TIMEOUT_MS,
    excludeCredentials: exclude.map((row) => ({ id: row.id, transports: transportsOf(row.transports) })),
  })
}
