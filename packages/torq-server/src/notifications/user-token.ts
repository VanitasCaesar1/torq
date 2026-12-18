// User tokens (notifications.md, section 2, item 4): a compact ES256 JWT the team's backend signs for one user of one
// app. Torq holds only the public keys. The signature is checked with the same P-256 verifier that checks manifests.
import type { Database } from 'bun:sqlite'
import { verifyManifest } from 'torq-protocol'
import { fromBase64Url } from '../encoding'
import { NotifyHttpError } from './errors'

/** A token's `exp` may be this far in the past, for a backend whose clock runs behind. */
export const CLOCK_SKEW_SECONDS = 30
/** A token may live at most 24 hours (`exp - iat`). */
export const MAX_LIFETIME_SECONDS = 86_400
const MAX_USER_ID = 255

const decoder = new TextDecoder()

const invalid = (why: string) => new NotifyHttpError('user_token_invalid', `the user token is not valid: ${why}`)

function parsePart(text: string, what: string): Record<string, unknown> {
  const bytes = fromBase64Url(text)
  if (!bytes) throw invalid(`${what} is not base64url`)
  try {
    const value: unknown = JSON.parse(decoder.decode(bytes))
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {
    // Falls through to the same answer as a value that is not an object.
  }
  throw invalid(`${what} is not a JSON object`)
}

/**
 * The user id (`sub`) of a valid token for `appId`. Throws `user_token_invalid` for a token that is malformed, for
 * another app, signed with an unknown or retired key, with a bad signature or a lifetime over 24 hours, and
 * `user_token_expired` for one past its `exp` by more than 30 seconds, so the SDK asks the app for a new one.
 */
export async function verifyUserToken(db: Database, appId: string, token: string, now: Date): Promise<string> {
  const parts = token.split('.')
  const [header, payload, signature] = parts
  if (parts.length !== 3 || !header || !payload || !signature) throw invalid('it is not a compact JWT')
  const head = parsePart(header, 'the header')
  const claims = parsePart(payload, 'the payload')
  if (head.alg !== 'ES256') throw invalid('alg must be ES256')
  if (typeof head.kid !== 'string' || head.kid === '') throw invalid('the header has no kid')
  if (claims.aud !== appId) throw invalid('aud is not this app')
  const { sub, iat, exp } = claims
  if (typeof sub !== 'string' || sub === '' || sub.length > MAX_USER_ID || /[\u0000-\u001f\u007f]/.test(sub)) {
    throw invalid('sub must be a user id of 1 to 255 characters')
  }
  if (typeof iat !== 'number' || typeof exp !== 'number' || !Number.isFinite(iat) || !Number.isFinite(exp)) {
    throw invalid('iat and exp must be numbers')
  }

  const key = db
    .query('SELECT public_key, retired_at FROM notify_user_keys WHERE app_id = ? AND kid = ?')
    .get(appId, head.kid) as { public_key: string; retired_at: string | null } | null
  if (!key || key.retired_at !== null) throw invalid('the key is unknown or retired')
  if (!(await verifyManifest(`${header}.${payload}`, signature, key.public_key)))
    throw invalid('the signature is wrong')
  if (exp - iat > MAX_LIFETIME_SECONDS) throw invalid('the token lives longer than 24 hours')

  // Only a token that passed every check above is called expired, so an expired answer proves the signature was good.
  if (exp + CLOCK_SKEW_SECONDS < now.getTime() / 1000) {
    throw new NotifyHttpError('user_token_expired', 'the user token has expired; get a new one from your backend')
  }
  return sub
}
