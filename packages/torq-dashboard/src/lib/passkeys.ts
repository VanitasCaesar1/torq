import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser'
import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser'
import { copy } from '@/copy'
import { ApiError } from '@/lib/api'

/** What went wrong with a passkey step, in the console's words. */
export class PasskeyError extends Error {
  constructor(
    readonly kind: 'cancelled' | 'unsupported' | 'failed',
    message: string,
  ) {
    super(message)
  }
}

export const passkeysSupported = (): boolean => browserSupportsWebAuthn()

/** Runs the browser's passkey prompt. Closing it, or letting it time out, is "cancelled". */
export async function ask<T>(run: () => Promise<T>): Promise<T> {
  if (!browserSupportsWebAuthn()) throw new PasskeyError('unsupported', copy.quiet.unsupported)
  try {
    return await run()
  } catch (error) {
    if (error instanceof ApiError) throw error
    const name = (error as { name?: string } | null)?.name
    if (name === 'NotAllowedError' || name === 'AbortError') throw new PasskeyError('cancelled', copy.quiet.cancelled)
    throw new PasskeyError('failed', error instanceof Error ? error.message : copy.quiet.cancelled)
  }
}

export const register = (optionsJSON: PublicKeyCredentialCreationOptionsJSON) =>
  ask(() => startRegistration({ optionsJSON }))

export const authenticate = (optionsJSON: PublicKeyCredentialRequestOptionsJSON) =>
  ask(() => startAuthentication({ optionsJSON }))
