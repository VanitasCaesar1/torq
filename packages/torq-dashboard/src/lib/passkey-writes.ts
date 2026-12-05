import { useQueryClient } from '@tanstack/react-query'
import type { AddPasskeyResponse, PasskeysResponse } from 'torq-protocol'
import { copy } from '@/copy'
import { ApiError, api, keys } from '@/lib/api'
import { PasskeyError, authenticate, register } from '@/lib/passkeys'

type AuthOptions = Parameters<typeof authenticate>[0]
type RegistrationOptions = Parameters<typeof register>[0]

/** The most passkeys a member can have (`MAX_PASSKEYS` on the server). */
export const MAX_PASSKEYS = 10

/** The passkey check: the member shows a passkey they already have, and the session remembers it for 5 minutes. */
async function passkeyCheck(): Promise<void> {
  const options = await api<AuthOptions>('/v1/auth/reauth/options', { method: 'POST', body: {} })
  const credential = await authenticate(options)
  await api('/v1/auth/reauth/finish', { method: 'POST', body: { credential } })
}

/**
 * Runs a passkey change. The server decides whether the member has had a passkey check in the last 5 minutes: when it
 * hasn't it answers 403 `reauth_required`, and the check runs (`onCheck` tells the screen it is waiting for the
 * passkey) and the change is made again. A check that is cancelled ends the change, with its own words.
 */
async function withCheck<T>(change: () => Promise<T>, onCheck?: () => void): Promise<T> {
  try {
    return await change()
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 'reauth_required') throw error
    onCheck?.()
    await passkeyCheck()
    return change()
  }
}

/**
 * Settings → Passkeys' two writes. Nothing changes on screen until the server answers. Both need the passkey check.
 */
export function usePasskeyWrites() {
  const client = useQueryClient()
  const refresh = () => {
    void client.invalidateQueries({ queryKey: keys.passkeys })
    // The members' passkey counts, and the audit log's `passkey.added` and `passkey.removed`.
    void client.invalidateQueries({ queryKey: keys.members })
    void client.invalidateQueries({ queryKey: ['audit-log'] })
  }
  return {
    /** Registers another passkey: the server's options, the browser's prompt, the server's check. */
    async add(onCheck?: () => void): Promise<void> {
      const { passkey } = await withCheck(async () => {
        const options = await api<RegistrationOptions>('/v1/dash/passkeys/options', { method: 'POST', body: {} })
        let credential
        try {
          credential = await register(options)
        } catch (error) {
          // The prompt here is for a new passkey, not a sign-in: its own words.
          if (error instanceof PasskeyError && error.kind === 'cancelled') {
            throw new PasskeyError('cancelled', copy.passkeys.addCancelled)
          }
          throw error
        }
        return api<AddPasskeyResponse>('/v1/dash/passkeys/finish', { method: 'POST', body: { credential } })
      }, onCheck)
      client.setQueryData<PasskeysResponse>(keys.passkeys, (old) =>
        old ? { passkeys: [...old.passkeys.filter((p) => p.id !== passkey.id), passkey] } : old,
      )
      refresh()
    },
    /** `DELETE /v1/dash/passkeys/:id`, after the check. The last passkey is refused by the server (409). */
    async remove(id: string, onCheck?: () => void): Promise<void> {
      await withCheck(
        () => api<{ ok: true }>(`/v1/dash/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
        onCheck,
      )
      client.setQueryData<PasskeysResponse>(keys.passkeys, (old) =>
        old ? { passkeys: old.passkeys.filter((p) => p.id !== id) } : old,
      )
      refresh()
    },
    /** The passkey isn't there any more (404): fetch the list again. */
    reload: refresh,
  }
}
