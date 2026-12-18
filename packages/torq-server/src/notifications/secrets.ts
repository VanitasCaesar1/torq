// Provider credentials are sealed with AES-256-GCM under `TORQ_SECRETS_KEY` (notifications.md, N5 and section 1). Each
// seal gets a fresh random 12-byte IV, and the AAD `app_id:provider` ties the ciphertext to its row, so a row copied to
// another app or provider does not open. Nothing here logs or returns a key or a plaintext.
import type { Database } from 'bun:sqlite'
import { fromBase64Url, toBase64Url } from '../encoding'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const KEY_BYTES = 32
const IV_BYTES = 12
/** What the check row seals. A key that opens it to this text is the key that sealed the credentials. */
const CHECK_TEXT = 'torq-notifications-secrets-check-v1'
const CHECK_AAD = 'check'

/** The master key from `TORQ_SECRETS_KEY`: 32 bytes in base64url. Null for anything else, so notifications stay off. */
export function parseSecretsKey(text: string | undefined): Uint8Array<ArrayBuffer> | null {
  const bytes = fromBase64Url(text?.trim() ?? '')
  return bytes && bytes.length === KEY_BYTES ? bytes : null
}

export interface Sealed {
  /** base64url of the ciphertext with its 16-byte tag. */
  ciphertext: string
  /** base64url of the 12 random bytes. */
  iv: string
}

export interface Secrets {
  seal(aad: string, plaintext: string): Promise<Sealed>
  /** The plaintext, or null when the key, the IV, the AAD or the ciphertext is not the one that sealed it. */
  open(aad: string, sealed: Sealed): Promise<string | null>
}

export async function createSecrets(keyBytes: Uint8Array<ArrayBuffer>): Promise<Secrets> {
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
  return {
    async seal(aad, plaintext) {
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
      const sealed = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(aad) },
        key,
        encoder.encode(plaintext),
      )
      return { ciphertext: toBase64Url(sealed), iv: toBase64Url(iv) }
    },
    async open(aad, sealed) {
      const iv = fromBase64Url(sealed.iv)
      const ciphertext = fromBase64Url(sealed.ciphertext)
      if (!iv || iv.length !== IV_BYTES || !ciphertext) return null
      try {
        const plain = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv, additionalData: encoder.encode(aad) },
          key,
          ciphertext,
        )
        return decoder.decode(plain)
      } catch {
        return null
      }
    },
  }
}

/** The AAD of a credential row. */
export const credentialAad = (appId: string, provider: string): string => `${appId}:${provider}`

/** The first 8 bytes of the plaintext's SHA-256 in hex: enough to tell two keys apart, and no use to anyone else. */
export async function fingerprintOf(plaintext: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(plaintext)))
  return [...digest.slice(0, 8)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export type CheckState = 'written' | 'ok' | 'mismatch'

/**
 * Compares the check row with the current key at start. The first start writes the row. A row the key can not open
 * means `TORQ_SECRETS_KEY` changed: notifications stay on, and the credentials sealed under the old key are listed as
 * unreadable until they are uploaded again.
 */
export async function checkSecrets(db: Database, secrets: Secrets, now: Date): Promise<CheckState> {
  const row = db.query('SELECT ciphertext, iv FROM notify_secrets_check WHERE id = 1').get() as Sealed | null
  if (!row) {
    await writeCheck(db, secrets, now)
    return 'written'
  }
  return (await secrets.open(CHECK_AAD, row)) === CHECK_TEXT ? 'ok' : 'mismatch'
}

/** The check text sealed under the current key. Sealing is async, so a caller seals first and stores inside its own transaction. */
export const sealCheck = (secrets: Secrets): Promise<Sealed> => secrets.seal(CHECK_AAD, CHECK_TEXT)

/** Stores a sealed check text. A credential upload does this, so the row follows the key in use. */
export function storeCheck(db: Database, sealed: Sealed, now: Date): void {
  db.query('INSERT OR REPLACE INTO notify_secrets_check (id, ciphertext, iv, created_at) VALUES (1, ?, ?, ?)').run(
    sealed.ciphertext,
    sealed.iv,
    now.toISOString(),
  )
}

async function writeCheck(db: Database, secrets: Secrets, now: Date): Promise<void> {
  storeCheck(db, await sealCheck(secrets), now)
}
